# Booking Service

A small, durable booking service built with TypeScript, Fastify, and Temporal. It exposes two endpoints:

- `POST /bookings` — starts or joins a durable booking workflow, idempotent on a client-supplied `Idempotency-Key` header
- `GET /bookings/:id/timeline` — returns a structured chronological audit trace of every event in a booking's lifecycle

---

## Getting started

### 1. Install the Temporal CLI

```bash
# macOS
brew install temporal

# or download from https://temporal.io/downloads
```

Verify:

```bash
temporal --version
```

### 2. Start the Temporal dev server

```bash
temporal server start-dev
```

Leave this running. The dev server listens on `localhost:7233` and exposes a UI at `http://localhost:8233`.

### 3. Install dependencies and start the service

```bash
npm install
npm run dev
```

`npm run dev` starts both the HTTP server (port 3000) and the Temporal worker side by side using `concurrently`.

### 4. Try it

**Create a booking:**

```bash
IDEMPOTENCY_KEY=$(uuidgen | tr '[:upper:]' '[:lower:]')

curl -s -X POST http://localhost:3000/bookings \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $IDEMPOTENCY_KEY" \
  -d '{"offerId": "offer-abc", "amountCents": 4999, "currency": "USD"}' | jq
```

Expected response (201):

```json
{
  "bookingId": "<your-idempotency-key>",
  "status": "confirmed",
  "holdId": "...",
  "chargeId": "..."
}
```

**Replay the same request — you get the identical result, no second charge:**

```bash
curl -s -X POST http://localhost:3000/bookings \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $IDEMPOTENCY_KEY" \
  -d '{"offerId": "offer-abc", "amountCents": 4999, "currency": "USD"}' | jq
```

**Inspect the audit timeline:**

```bash
curl -s http://localhost:3000/bookings/$IDEMPOTENCY_KEY/timeline | jq
```

The timeline lists every `booking.created`, `step.started`, `provider.call.*`, and `workflow.completed` event in chronological order.

---

## Running tests

```bash
npm test
```

Tests run fully in-process using `@temporalio/testing`'s `TestWorkflowEnvironment.createTimeSkipping()`. No external Temporal server is needed.

---

## Design decisions

### Why Temporal for workflow orchestration

The booking saga has three steps that must happen in order — hold inventory, charge the card, consume the hold — with explicit compensation if any step fails after another has committed. That is a saga with durable state. Temporal gives this for free: it persists the workflow's execution history, so a worker crash between any two steps is automatically recovered on restart. The alternative (rolling our own retry/compensation loop in memory) would require a separate durable store, a polling mechanism, and careful handling of partial state on restart — everything Temporal already provides.

### Idempotency design: one key, three layers

The `Idempotency-Key` header doubles as the Temporal workflow ID and as the `bookingId` that flows through every layer:

| Layer     | Mechanism                                                                                                                                                                              |
|-----------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| HTTP      | `Idempotency-Key` header validated as a UUID; used as both the `bookingId` and the Temporal `workflowId`                                                                               |
| Temporal  | `workflowIdReusePolicy: 'REJECT_DUPLICATE'` — if a workflow with this ID exists (running or completed), the new start is rejected; the handler joins the existing workflow via `getHandle` |
| Providers | Each provider call uses a deterministic idempotency key derived from `bookingId` (see below); repeated calls with the same key return the committed result without side effects         |

A concurrent pair of requests with the same key: one wins the workflow start, the other catches `WorkflowExecutionAlreadyStartedError` and joins. Both await `handle.result()`. Both receive the same response. Exactly one `booking.created` event is written (only by the request that won the start race).

The terminal event guard (`workflow.completed` / `workflow.failed`) uses a synchronous SQLite read-before-write. Because Node.js is single-threaded and `better-sqlite3` is synchronous, this check-then-write is race-free: the second concurrent responder always sees the event the first one wrote.

### Provider idempotency key derivation

Activity-level keys are derived deterministically from `bookingId` so that Temporal's retry mechanism never generates a second provider-side commitment:

| Activity           | Idempotency key                       |
|--------------------|---------------------------------------|
| `holdInventory`    | `${bookingId}-hold`                   |
| `chargePayment`    | `${bookingId}-charge`                 |
| `consumeInventory` | `holdId` (returned by the hold step)  |
| `releaseInventory` | `holdId`                              |
| `refundPayment`    | `chargeId` (returned by the charge step) |

The `successLost` failure mode illustrates why this matters: the provider commits the side effect (e.g. creates the charge) and then throws `CONNECTION_RESET` to simulate a lost response. On Temporal's retry, the same idempotency key is used. The provider finds the committed record in its Map and returns it immediately. The booking completes successfully — no double-charge.

### Four-quadrant failure matrix

Each step can fail in four ways. The table shows what Temporal does and what the timeline shows:

| Failure mode                            | Behaviour                                                                                             | Timeline events                                                                                           |
|-----------------------------------------|-------------------------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------|
| `transient5xx` (attempt ≤ MAX_ATTEMPTS) | Temporal retries with exponential backoff (`1s × 2^n`)                                                | `provider.call.failed` + `retry.scheduled` per failed attempt, then `provider.call.succeeded`             |
| `transient5xx` (exhausted)              | Workflow enters compensation path                                                                     | `step.failed`, then `compensation.started`, rollback steps, `compensation.completed`, `workflow.failed`    |
| `timeout`                               | Same as `transient5xx`; `TIMEOUT` error code in event                                                 | Same as above                                                                                             |
| `successLost`                           | Provider committed but threw `CONNECTION_RESET`; next retry hits idempotency guard and succeeds       | `provider.call.failed` + `retry.scheduled` on attempt 1, then `provider.call.succeeded` on attempt 2     |

Compensation scope depends on which step failed:

| Failed step | Compensation                           |
|-------------|----------------------------------------|
| `hold`      | None (nothing was committed)           |
| `charge`    | `release(holdId)`                      |
| `consume`   | `refund(chargeId)` → `release(holdId)` |

`finalState` in the terminal event distinguishes:
- `'confirmed'` — all three steps completed
- `'compensated'` — booking failed, rollback completed
- `'failed'` — booking failed before any compensatable state was reached
