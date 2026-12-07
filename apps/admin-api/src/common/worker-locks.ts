// One advisory lock for every periodic worker job (D14). A single key, not one per
// job, so a second worker started during a deploy overlap skips the whole round
// instead of running any job twice. Must stay distinct from the other advisory
// keys (advisory-locks.spec.ts).
export const WORKER_JOBS_LOCK = 7_501_001;
