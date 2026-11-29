import type { LogFields, Logger } from "./logger.js";

/**
 * A synchronous step that holds the event loop at least this long is logged.
 * Below it, a step is ordinary database work and stays out of the log.
 */
export const SLOW_SYNC_STEP_MS = 250;

/**
 * Run `fn` and, when it held the event loop for `SLOW_SYNC_STEP_MS` or more,
 * log `slow_sync_step` with the step name and elapsed time (#1364).
 *
 * A synchronous step blocks every other request on the leader, including MCP
 * handshakes, and the log itself goes silent while it runs. Logging the step
 * after it returns names which one filled the gap. `fn` must not return a
 * promise: an awaited step yields the loop and is not what this measures.
 */
export function timeSyncStep<T>(
  log: Pick<Logger, "warn">,
  step: string,
  fields: LogFields,
  fn: () => T
): T {
  const started = performance.now();
  try {
    return fn();
  } finally {
    const elapsedMs = Math.round(performance.now() - started);
    if (elapsedMs >= SLOW_SYNC_STEP_MS) log.warn("slow_sync_step", { step, elapsedMs, ...fields });
  }
}
