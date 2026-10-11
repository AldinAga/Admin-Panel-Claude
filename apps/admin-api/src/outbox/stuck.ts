// The worker never gives up on an event (it only backs off), so after this many
// failed attempts an event is "stuck": it keeps failing until a human fixes the
// cause or discards it. One constant so the operator list, the dashboard and the
// worker's warning cannot disagree about what "stuck" means.
export const STUCK_AFTER_ATTEMPTS = 10;
