export type TimelineEventType =
  | 'booking.created'
  | 'workflow.started'
  | 'step.started'
  | 'step.completed'
  | 'step.failed'
  | 'provider.call.started'
  | 'provider.call.succeeded'
  | 'provider.call.failed'
  | 'retry.scheduled'
  | 'compensation.started'
  | 'compensation.completed'
  | 'workflow.completed'
  | 'workflow.failed';

export type WorkflowStep = 'hold' | 'charge' | 'consume' | 'release' | 'refund';

export type TimelineEvent = {
  eventId: string;
  bookingId: string;
  timestamp: string; // ISO 8601
  type: TimelineEventType;

  // Workflow step context
  step?: WorkflowStep;
  durationMs?: number;

  // Provider call detail
  provider?: 'inventory' | 'payment';
  operation?: string;
  input?: Record<string, unknown>;  // what was sent
  output?: Record<string, unknown>; // what came back
  idempotencyKey?: string;

  // Retry detail
  attempt?: number;
  retryReason?: string;
  nextRetryAt?: string;

  // Terminal state
  error?: { type: string; message: string };
  finalState?: 'confirmed' | 'failed' | 'compensated';
  resolution?: string; // human-readable explanation of how the final state was reached
};

// What callers pass to insert(); eventId is assigned by the store.
export type TimelineEventInput = Omit<TimelineEvent, 'eventId'>;

export type TimelineResponse = {
  bookingId: string;
  currentState: 'in_progress' | 'confirmed' | 'failed' | 'compensated';
  summary: string;
  events: TimelineEvent[];
};
