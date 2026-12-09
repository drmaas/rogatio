/**
 * Disabled state for the Start/Stop runtime sidebar controls.
 * Start is unavailable while a session is starting or running; Stop stays
 * available in `stopping` and `stop-failed` so the user can retry
 * teardown after a failed stop.
 */
export function runtimeControlDisabled(phase: string | undefined): {
  readonly start: boolean;
  readonly stop: boolean;
} {
  const current = phase ?? "stopped";
  if (current === "stopping") {
    return { start: true, stop: false };
  }
  if (current === "stop-failed") {
    return { start: false, stop: false };
  }
  const running = current === "started" || current === "starting";
  return { start: running, stop: !running };
}
