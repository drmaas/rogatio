type NativeLifecycleGuardOverrides = {
  readonly sf?: boolean;
  readonly sc?: boolean;
  readonly sd?: boolean;
  readonly bs?: boolean;
  readonly lr?: boolean;
  readonly sp?: boolean;
  readonly ss?: boolean;
};

type NativeLifecycleGuardTestCounters = {
  blockedPumpRescheduleCount?: number;
};

const GUARD_OVERRIDES_KEY = "__ROGATIO_NATIVE_LIFECYCLE_GUARD_OVERRIDES__";
const GUARD_COUNTERS_KEY = "__ROGATIO_NATIVE_LIFECYCLE_GUARD_COUNTERS__";

function overrides(): NativeLifecycleGuardOverrides | undefined {
  return (
    globalThis as {
      [GUARD_OVERRIDES_KEY]?: NativeLifecycleGuardOverrides;
    }
  )[GUARD_OVERRIDES_KEY];
}

function counters(): NativeLifecycleGuardTestCounters {
  const host = globalThis as {
    [GUARD_COUNTERS_KEY]?: NativeLifecycleGuardTestCounters;
  };
  if (host[GUARD_COUNTERS_KEY] === undefined) {
    host[GUARD_COUNTERS_KEY] = {};
  }
  return host[GUARD_COUNTERS_KEY] as NativeLifecycleGuardTestCounters;
}

export function isSingleFlightMailboxGateEnabled(): boolean {
  return overrides()?.sf ?? true;
}

export function isStartCancelChecksEnabled(): boolean {
  return overrides()?.sc ?? true;
}

export function isStartFlightEndedDrainEnabled(): boolean {
  return overrides()?.sd ?? true;
}

export function isBlockStartWhileStoppingOrDraining(): boolean {
  return overrides()?.bs ?? true;
}

export function isLegacyBlockedStartPumpRescheduleEnabled(): boolean {
  return overrides()?.lr ?? false;
}

export function isStopPromotionAheadOfBlockedStartEnabled(): boolean {
  return overrides()?.sp ?? true;
}

export function isSchedulePumpOnStartFlightEndedEnabled(): boolean {
  return overrides()?.ss ?? true;
}

export function recordBlockedPumpRescheduleForTest(): void {
  const next = counters();
  next.blockedPumpRescheduleCount = (next.blockedPumpRescheduleCount ?? 0) + 1;
}

export function blockedPumpRescheduleCountForTest(): number {
  return counters().blockedPumpRescheduleCount ?? 0;
}

export function resetBlockedPumpRescheduleCountForTest(): void {
  counters().blockedPumpRescheduleCount = 0;
}
