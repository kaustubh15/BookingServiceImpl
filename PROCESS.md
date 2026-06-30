# Booking Service — Process & Design Notes

This document covers how the service was designed, the tradeoffs involved in each decision, and the failure modes the implementation deliberately handles. It is not a user guide (see `README.md`) — it is the reasoning behind the code.

---

## Architecture overview

```
HTTP client
    │
    ▼
Fastify (server.ts)          ← validates input, starts/joins workflow, writes audit events
    │
    ├── Temporal client       ← workflow.start / workflow.getHandle / handle.result()
    │       │
    │       ▼
    │   Temporal server (in-process during tests; temporal server start-dev in dev)
    │       │
    │       ▼
    │   bookingWorkflow.ts    ← saga orchestration (hold → charge → consume, with compensation)
    │       │
    │       ▼
    │   activities/index.ts   ← calls MockInventoryProvider / MockPaymentProvider
    │
    └── TimelineStore (store.ts)   ← SQLite (better-sqlite3, WAL mode, synchronous)
```

The worker (`worker.ts`) runs separately from the HTTP server in production — `npm run dev` starts both side by side with `concurrently`. In tests, a `Worker` is created per-test and torn down when the test-scoped promise resolves.

---

## Decision 1 — Temporal for saga orchestration

**What we needed:** Hold inventory, charge the card, consume the hold — three steps in order, each with its own idempotency requirements, all of which can fail independently and need compensation if a later step fails after an earlier one committed.

**Why Temporal:** Temporal persists the full execution history of a workflow. A worker crash between any two steps is recovered automatically on restart: the workflow replays from history and continues from where it left off. The alternative — a custom saga loop backed by a durable queue or a "saga state" table — requires building exactly what Temporal already provides: durable execution, retry scheduling, and compensation routing. Temporal also makes the saga compensation topology explicit in code rather than scattered across a state machine.

**Tradeoff:** Temporal is a large dependency with a specific runtime model (workflow sandbox, determinism requirements, bundling). It adds operational complexity: a Temporal server must be running, and the worker process is separate from the HTTP server. For a small service this is heavy. The justification is that the specific combination of durable retries + compensation + idempotent restarts is hard to do correctly without it.

---

## Decision 2 — Three-layer idempotency

The `Idempotency-Key` header is the same value at all three layers:

| Layer | Mechanism | What it prevents |
|-------|-----------|-----------------|
| HTTP | UUID validation; `bookingId = Idempotency-Key` | Non-UUID keys are rejected at the boundary |
| Temporal | `workflowIdReusePolicy: 'REJECT_DUPLICATE'` | A second workflow start for the same key throws `WorkflowExecutionAlreadyStartedError`; server joins the existing workflow instead |
| Provider | `${bookingId}-hold` / `${bookingId}-charge` etc. | Provider-level idempotency keys prevent double commitment even if Temporal retries the same activity |

**Why not just check the database first?** A database pre-check before workflow start creates a TOCTOU window: two concurrent requests both read "not found", both start a workflow, both commit. Temporal's `REJECT_DUPLICATE` is an atomic compare-and-start at the workflow engine level — exactly one start wins.

**Tradeoff:** The booking is permanently un-retriable with the same key once a workflow completes (or fails). If the client needs to re-try a failed booking, they must generate a new idempotency key. This is a deliberate choice: `REJECT_DUPLICATE` means "this exact operation, run exactly once."

---

## Decision 3 — `bookingId = workflowId = Idempotency-Key`

Using the client-supplied key as the Temporal workflow ID directly — rather than generating a server-side UUID and mapping it — means there is no secondary lookup table. Any layer can find the workflow by the key the client sent. The concurrency join path (`getHandle(bookingId)`) requires no state: the key is the handle.

**Tradeoff:** The Temporal workflow ID becomes a user-visible value. Temporal has a 255-character limit on workflow IDs. UUID v4 keys are 36 characters, well within the limit.

---

## Decision 4 — `booking.created` written only by the winning start

In `server.ts`, `store.insert({ type: 'booking.created', ... })` is called only in the `try` block after a successful `workflow.start()`. The `catch (WorkflowExecutionAlreadyStartedError)` branch calls `getHandle` and skips the insert.

This guarantees exactly one `booking.created` event per booking without any database uniqueness constraint or application-level locking.

**Why not use a database unique constraint?** It would work, but would require a try/catch in the store layer, coupling the deduplication logic to SQLite error codes. The application-level placement (only write on a successful start) is simpler and is enforced by Temporal's own atomicity.

---

## Decision 5 — Terminal event deduplication via single-threaded SQLite

Both concurrent HTTP responses reach the success path concurrently. The first caller writes `workflow.completed`; the second must not write a duplicate. The guard is:

```typescript
if (!store.queryByBookingId(bookingId).some(e => e.type === 'workflow.completed')) {
  store.insert({ ..., type: 'workflow.completed' });
}
```

This read-before-write is race-free because:

1. Node.js is single-threaded — only one request is executing JavaScript at any moment
2. `better-sqlite3` is synchronous — the read and write are not interrupted by the event loop between them

**Why not a SQLite `INSERT OR IGNORE` with a unique constraint?** That would also work and eliminate the explicit guard. We chose the application-level guard because the same pattern applies identically to `workflow.failed`, `workflow.completed`, and `booking.created`, and keeping the logic at the application level makes the invariant explicit and auditable in a single place (`server.ts`) rather than spread across the schema.

**Tradeoff:** This relies on Node.js's single-threaded model remaining true. Worker threads (`worker_threads`) or child processes running the same handler would break this guarantee. The codebase uses neither.

---

## Decision 6 — Activity-level provider idempotency key derivation

| Activity | Key |
|----------|-----|
| `holdInventory` | `${bookingId}-hold` |
| `chargePayment` | `${bookingId}-charge` |
| `consumeInventory` | `holdId` (the hold's own UUID) |
| `releaseInventory` | `holdId` |
| `refundPayment` | `chargeId` |

Keys are deterministic functions of inputs the workflow already has at the time of the call. Temporal's activity retry calls the same function with the same inputs, so the same key is used on every retry — the provider sees a duplicate and returns the committed result without a new side effect.

The `successLost` failure mode exercises this: the provider commits the charge and then throws `CONNECTION_RESET`. On retry, `chargePayment` is called with the same `${bookingId}-charge` key. The mock provider finds the committed record in its map and returns it. The workflow completes as `confirmed`, with no double-charge.

---

## Decision 7 — Compensation scope

The workflow catches all errors and inspects what has been committed:

```
hold = null, charge = null   → throw (nothing to undo)
hold ≠ null, charge = null   → release(hold)
hold ≠ null, charge ≠ null   → refund(charge) → release(hold)
```

`consume` failure triggers the full refund-then-release path. This is correct because `consumeInventory` commits nothing that needs to be undone — it finalises the hold — so failure at that point requires unwinding both earlier steps.

**Tradeoff:** Compensation activities are retried with the same backoff/attempt policy as the main path. A `release` or `refund` that exhausts its retry limit causes the workflow to fail with a partially-compensated state. This is logged in the timeline but is not handled further. In production you would want alerts and a manual remediation path for this case.

---

## Decision 8 — `src/config.ts` for shared constants

The Temporal worker bundles `bookingWorkflow.ts` into a sandboxed module. The sandbox does not allow `@temporalio/activity` to be imported — it is activity-side code and the sandbox enforces this. `MAX_ATTEMPTS` was originally exported from `activities/index.ts`, which imports `@temporalio/activity`. Importing it from the workflow caused a sandbox violation at bundle time.

Fix: `src/config.ts` exports only `MAX_ATTEMPTS = 3` with no dependencies. Both the workflow and the activity module import from `config.ts`.

---

## Decision 9 — SQLite for the timeline store

**Why SQLite:** The timeline is an append-only audit log scoped to a single process. SQLite with WAL mode handles concurrent readers and a single writer without locking issues. `better-sqlite3` is synchronous, which is the right model here: timeline writes happen inline with request handling; async I/O overhead adds latency without benefit for a local store.

**Why not Postgres / a separate service:** The timeline is local to the service process. In production you would likely want a shared durable store (Postgres, DynamoDB) so the timeline survives process restarts and can be queried across instances. For this implementation, an in-memory SQLite (`:memory:`) is used in tests for full isolation per test, and a file-based SQLite (`booking.db`) is used in development.

**Tradeoff:** The timeline is not replicated and not durable across process restarts in the current implementation. The Temporal workflow history is durable, but the SQLite timeline events are not. A production deployment would need to either use a durable store or reconstruct the timeline from Temporal history on restart.

---

## Decision 10 — Test environment: `createTimeSkipping` vs `createLocal`

`TestWorkflowEnvironment.createTimeSkipping()` runs an in-process Temporal server that automatically advances its internal clock whenever the Node.js event loop is idle and only Temporal timers (activity schedule-to-start, start-to-close, retry intervals) are pending. This means tests that would otherwise wait seconds for retry backoffs complete in milliseconds.

`createLocal()` starts the real Temporal dev server binary — useful for integration tests against the full stack but requires the binary to be installed and takes longer to start.

**Tradeoff — time-skipping behaviour with concurrent requests:**

The time-skipping server fires a workflow execution timeout if the event loop is idle with a pending workflow but no worker poll has been received. This creates a narrow race in the concurrent idempotency test: if both HTTP inject calls have been dispatched to Temporal (creating a pending workflow) but the worker has not yet started polling, the time-skip fires and the workflow fails immediately.

The sequential tests avoid this problem because `worker.runUntil(promise)` starts the worker before the promise is evaluated. The concurrent test requires a different approach: create the worker explicitly, call `worker.run()`, wait until `worker.state === 'RUNNING'`, then fire both inject calls. The `'RUNNING'` state confirms the worker's internal state machine has transitioned but does not guarantee the first poll request has been received by the Temporal server — there is still a small window.

This is an open issue in the test suite. The concurrent test currently fails intermittently because of this window. Options not yet tried:

1. Add a real wall-clock `setTimeout` delay (e.g. 100 ms) after `state === 'RUNNING'` before firing inject calls, to let the first poll land
2. Set `workflowExecutionTimeout: '1 year'` in `workflow.start()` — time-skipping would need to jump a full year to kill the workflow, by which time the poll has landed
3. Move the concurrent idempotency assertion to a unit test at the Temporal client layer, bypassing `createTimeSkipping`'s aggressive clock-advancement

---

## Failure mode reference

| Mode | What happens | Timeline |
|------|-------------|----------|
| `transient5xx` (attempts ≤ MAX_ATTEMPTS) | Temporal retries with exponential backoff | `provider.call.failed` + `retry.scheduled` per attempt, then `provider.call.succeeded` |
| `transient5xx` (exhausted) | Workflow enters compensation path | `step.failed`, `compensation.started`, rollback steps, `compensation.completed`, `workflow.failed` |
| `timeout` | Same as `transient5xx`; error code is `TIMEOUT` | Same shape |
| `successLost` | Provider committed, then threw `CONNECTION_RESET`; retry finds committed record via idempotency key | `provider.call.failed` + `retry.scheduled` on attempt 1, `provider.call.succeeded` on attempt 2 |

Compensation scope by failed step:

| Failed step | Compensation |
|-------------|-------------|
| `hold` | None |
| `charge` | `release(holdId)` |
| `consume` | `refund(chargeId)` → `release(holdId)` |

`finalState` in the terminal event:

- `confirmed` — all three steps completed
- `compensated` — booking failed, rollback completed
- `failed` — booking failed before any compensatable state was reached

---

## What is not implemented

- **Authentication and authorisation:** The API is unauthenticated. In production, the idempotency key would be scoped to a caller identity to prevent one caller from replaying another's key.
- **Workflow result persistence across restarts:** SQLite is in-memory in tests and file-based in dev but not replicated. Temporal holds the source of truth for workflow outcomes; the timeline is a derived view.
- **Partial compensation failure handling:** If `release` or `refund` exhausts retries, the workflow fails in a partially-compensated state. There is no alerting or manual remediation path.
- **Real provider integrations:** The inventory and payment providers are in-process mocks with a configurable failure map. They do not call any external API.
- **Multi-instance deployment:** The single-threaded deduplication guard in `server.ts` is only race-free within a single process. Horizontal scaling would require moving the terminal event guard to the database layer (e.g. a unique index on `(booking_id, type)` for terminal event types).
