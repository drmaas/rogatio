type NativeLifecycleGuardOverrides = {
  readonly sf?: boolean;
  readonly sc?: boolean;
  readonly sd?: boolean;
  readonly bs?: boolean;
  readonly lr?: boolean;
  readonly sp?: boolean;
  readonly ss?: boolean;
};

const GUARD_OVERRIDES_KEY = "__ROGATIO_NATIVE_LIFECYCLE_GUARD_OVERRIDES__";

function apply(patch: NativeLifecycleGuardOverrides): void {
  const host = globalThis as {
    [GUARD_OVERRIDES_KEY]?: NativeLifecycleGuardOverrides;
  };
  host[GUARD_OVERRIDES_KEY] = { ...host[GUARD_OVERRIDES_KEY], ...patch };
}

const mutation = process.env.ROGATIO_GUARD_MUTATION;
if (mutation === "single-flight") {
  apply({ sf: false, sd: false, bs: false });
}
if (mutation === "cancel-checks") {
  apply({ sc: false });
}
if (mutation === "pump-blocked-reschedule") {
  apply({ lr: true });
}
if (mutation === "no-stop-promotion") {
  apply({ sp: false });
}
if (mutation === "no-flight-ended-schedule") {
  apply({ ss: false });
}
