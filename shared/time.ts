// ── Time constants ──────────────────────────────────────────────────────

/** 1 second in milliseconds */
export const SECOND = 1000;

/** 1 minute in milliseconds */
export const MINUTE = 60 * SECOND;

// ── Convenience constants (used in config) ──────────────────────────────

export const THIRTY_MINUTES = 30 * MINUTE;
export const TWO_HOURS = 120 * MINUTE;

// ── Utility functions ───────────────────────────────────────────────────

/** Current wall-clock time in milliseconds. Single seam for all time access. */
export function now(): number {
  return Date.now();
}

/** Current wall-clock time as a Unix timestamp (seconds). */
export function unixNow(): number {
  return Math.floor(now() / SECOND);
}

/** Convert a Date to a Unix timestamp (seconds). */
export function toUnixSeconds(date: Date): number {
  return Math.floor(date.getTime() / SECOND);
}

/** Human-readable duration: "450ms", "45s", "2m 30s". */
export function formatDuration(ms: number): string {
  if (ms < SECOND) return `${ms}ms`;
  const s = Math.floor(ms / SECOND);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}
