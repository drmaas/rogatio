let singleFlightMailboxGateEnabled = true;
let startCancelChecksEnabled = true;
let startFlightEndedDrainEnabled = true;
let blockStartWhileStoppingOrDraining = true;

export function isSingleFlightMailboxGateEnabled(): boolean {
  return singleFlightMailboxGateEnabled;
}

export function isStartCancelChecksEnabled(): boolean {
  return startCancelChecksEnabled;
}

export function isStartFlightEndedDrainEnabled(): boolean {
  return startFlightEndedDrainEnabled;
}

export function isBlockStartWhileStoppingOrDraining(): boolean {
  return blockStartWhileStoppingOrDraining;
}

/** Test setup only (via test/native-lifecycle-guard-mutation.ts). */
export function disableSingleFlightGuardsForTest(): void {
  singleFlightMailboxGateEnabled = false;
  startFlightEndedDrainEnabled = false;
  blockStartWhileStoppingOrDraining = false;
}

/** Test setup only (via test/native-lifecycle-guard-mutation.ts). */
export function disableStartCancelChecksForTest(): void {
  startCancelChecksEnabled = false;
}
