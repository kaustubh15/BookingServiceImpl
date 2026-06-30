// Shared constants that must be importable from both the workflow sandbox
// and activity code. This file must not import from @temporalio/activity or
// any other module that would violate Temporal's workflow determinism rules.

export const MAX_ATTEMPTS = 3;
