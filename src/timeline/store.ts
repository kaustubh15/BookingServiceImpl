import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import type { TimelineEvent, TimelineEventInput } from './types';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS timeline_events (
    id              TEXT PRIMARY KEY,
    booking_id      TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    type            TEXT NOT NULL,
    step            TEXT,
    duration_ms     INTEGER,
    provider        TEXT,
    operation       TEXT,
    input_json      TEXT,
    output_json     TEXT,
    idempotency_key TEXT,
    attempt         INTEGER,
    retry_reason    TEXT,
    next_retry_at   TEXT,
    error_json      TEXT,
    final_state     TEXT,
    resolution      TEXT
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_timeline ON timeline_events (booking_id, timestamp);
`;

export class TimelineStore {
  private readonly db: InstanceType<typeof Database>;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
  }

  insert(event: TimelineEventInput): void {
    this.db
      .prepare(
        `INSERT INTO timeline_events (
          id, booking_id, timestamp, type, step, duration_ms,
          provider, operation, input_json, output_json, idempotency_key,
          attempt, retry_reason, next_retry_at, error_json, final_state, resolution
        ) VALUES (
          @id, @bookingId, @timestamp, @type, @step, @durationMs,
          @provider, @operation, @inputJson, @outputJson, @idempotencyKey,
          @attempt, @retryReason, @nextRetryAt, @errorJson, @finalState, @resolution
        )`,
      )
      .run({
        id: randomUUID(),
        bookingId: event.bookingId,
        timestamp: event.timestamp,
        type: event.type,
        step: event.step ?? null,
        durationMs: event.durationMs ?? null,
        provider: event.provider ?? null,
        operation: event.operation ?? null,
        inputJson: event.input ? JSON.stringify(event.input) : null,
        outputJson: event.output ? JSON.stringify(event.output) : null,
        idempotencyKey: event.idempotencyKey ?? null,
        attempt: event.attempt ?? null,
        retryReason: event.retryReason ?? null,
        nextRetryAt: event.nextRetryAt ?? null,
        errorJson: event.error ? JSON.stringify(event.error) : null,
        finalState: event.finalState ?? null,
        resolution: event.resolution ?? null,
      });
  }

  queryByBookingId(bookingId: string): TimelineEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM timeline_events
         WHERE booking_id = ?
         ORDER BY timestamp ASC`,
      )
      .all(bookingId) as Record<string, unknown>[];

    return rows.map(rowToEvent);
  }

  close(): void {
    this.db.close();
  }
}

function rowToEvent(row: Record<string, unknown>): TimelineEvent {
  return {
    eventId: row['id'] as string,
    bookingId: row['booking_id'] as string,
    timestamp: row['timestamp'] as string,
    type: row['type'] as TimelineEvent['type'],
    step: (row['step'] as TimelineEvent['step'] | null) ?? undefined,
    durationMs: (row['duration_ms'] as number | null) ?? undefined,
    provider: (row['provider'] as TimelineEvent['provider'] | null) ?? undefined,
    operation: (row['operation'] as string | null) ?? undefined,
    input: row['input_json'] ? JSON.parse(row['input_json'] as string) : undefined,
    output: row['output_json'] ? JSON.parse(row['output_json'] as string) : undefined,
    idempotencyKey: (row['idempotency_key'] as string | null) ?? undefined,
    attempt: (row['attempt'] as number | null) ?? undefined,
    retryReason: (row['retry_reason'] as string | null) ?? undefined,
    nextRetryAt: (row['next_retry_at'] as string | null) ?? undefined,
    error: row['error_json'] ? JSON.parse(row['error_json'] as string) : undefined,
    finalState: (row['final_state'] as TimelineEvent['finalState'] | null) ?? undefined,
    resolution: (row['resolution'] as string | null) ?? undefined,
  };
}
