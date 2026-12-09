import type { NativeRuntimePhase } from "@rogatio/browser-core";
import {
  isBlockStartWhileStoppingOrDraining,
  isStartFlightEndedDrainEnabled,
} from "./native-lifecycle-guard-seams.js";

export type ExtensionNativePhase =
  | NativeRuntimePhase
  | "unsupported"
  | "stopping"
  | "stop-failed";

export type LifecycleEffect =
  | {
      readonly type: "runStart";
      readonly sessionId: string;
      readonly attempt: number;
    }
  | { readonly type: "stop"; readonly sessionId: string };

type AttemptOutcome = "ok" | "not-ok" | "throw";

export type LifecycleEvent =
  | { readonly type: "Start" }
  | { readonly type: "Stop" }
  | { readonly type: "ProjectChanged" }
  | { readonly type: "HostArmed"; readonly attempt: number }
  | {
      readonly type: "AttemptSettled";
      readonly attempt: number;
      readonly sessionId: string;
      readonly outcome: AttemptOutcome;
      readonly hostTouched: boolean;
    }
  | {
      readonly type: "StopSettled";
      readonly sessionId: string;
      readonly outcome: "stopped" | "stop-failed";
    }
  | {
      readonly type: "StartFlightEnded";
      readonly attempt: number;
      readonly sessionId: string;
      readonly hostTouched: boolean;
      readonly needsStop: boolean;
    };

export type LifecycleState =
  | { readonly phase: "unsupported" }
  | { readonly phase: "stopped" }
  | { readonly phase: "failed" }
  | {
      readonly phase: "starting";
      readonly attempt: number;
      readonly sessionId: string;
      readonly cancel: boolean;
      readonly armed: boolean;
    }
  | { readonly phase: "started"; readonly sessionId: string }
  | {
      readonly phase: "stopping";
      readonly sessionId: string;
      readonly pendingStart?: boolean;
      readonly recoverPhase?: "stopped" | "failed";
    }
  | {
      /** Prior startNativeSession still in flight or its host cleanup stop pending. */
      readonly phase: "draining";
      readonly sessionId: string;
      readonly attempt: number;
      readonly awaitStop: boolean;
      readonly recoverPhase?: "stopped" | "failed";
    }
  | {
      readonly phase: "stop-failed";
      readonly sessionId: string;
      readonly pendingStart: boolean;
    };

export type LifecycleReduceResult = {
  readonly state: LifecycleState;
  readonly effects: readonly LifecycleEffect[];
  readonly duplicateStart?: boolean;
  readonly stopResolved?: boolean;
};

export function initialLifecycleState(hasAdapter: boolean): LifecycleState {
  return hasAdapter ? { phase: "stopped" } : { phase: "unsupported" };
}

export function extensionPhase(state: LifecycleState): ExtensionNativePhase {
  if (state.phase === "draining") return "stopping";
  return state.phase;
}

let nextAttemptSeed = 1;

export function resetLifecycleAttemptSeed(forTests = 1): void {
  nextAttemptSeed = forTests;
}

function mintAttempt(): number {
  return nextAttemptSeed++;
}

function mintSessionId(): string {
  return crypto.randomUUID();
}

function armedSessionId(state: LifecycleState): string | null {
  if (state.phase === "starting" && state.armed) return state.sessionId;
  if (
    state.phase === "started" ||
    state.phase === "stopping" ||
    state.phase === "stop-failed"
  ) {
    return state.sessionId;
  }
  return null;
}

export function settleAttempt(
  state: LifecycleState,
  event: Extract<LifecycleEvent, { type: "AttemptSettled" }>,
): LifecycleReduceResult {
  const { attempt, sessionId, outcome, hostTouched } = event;

  if (state.phase === "starting" && state.attempt === attempt) {
    if (outcome === "ok" && !state.cancel) {
      return {
        state: { phase: "started", sessionId: state.sessionId },
        effects: [],
      };
    }
    const cancelled = state.cancel || outcome !== "ok";
    if (cancelled && hostTouched) {
      return {
        state: {
          phase: "stopping",
          sessionId: state.sessionId,
          recoverPhase: state.cancel ? "stopped" : "failed",
        },
        effects: [{ type: "stop", sessionId: state.sessionId }],
      };
    }
    if (cancelled) {
      return {
        state: state.cancel ? { phase: "stopped" } : { phase: "failed" },
        effects: [],
      };
    }
  }

  const effects: LifecycleEffect[] = [];
  if (state.phase === "starting" && state.attempt !== attempt) {
    return { state, effects };
  }
  if (hostTouched) {
    const armed = armedSessionId(state);
    if (state.phase === "started" && armed !== null && armed !== sessionId) {
      return { state, effects };
    }
    if (armed === null || armed === sessionId) {
      effects.push({ type: "stop", sessionId });
    }
  }
  return { state, effects };
}

export function reduceLifecycle(
  state: LifecycleState,
  event: LifecycleEvent,
): LifecycleReduceResult {
  if (event.type === "StartFlightEnded") {
    if (!isStartFlightEndedDrainEnabled()) {
      return { state, effects: [] };
    }
    if (!event.needsStop || !event.hostTouched) {
      return { state, effects: [] };
    }
    if (state.phase === "draining" && state.attempt === event.attempt) {
      return { state, effects: [] };
    }
    if (state.phase === "stopping" && state.sessionId === event.sessionId) {
      return {
        state: {
          phase: "draining",
          sessionId: event.sessionId,
          attempt: event.attempt,
          awaitStop: true,
          recoverPhase: state.recoverPhase,
        },
        effects: [],
      };
    }
    return { state, effects: [] };
  }

  if (event.type === "AttemptSettled") {
    return settleAttempt(state, event);
  }

  if (state.phase === "unsupported") {
    return { state, effects: [] };
  }

  if (event.type === "ProjectChanged") {
    return reduceLifecycle(state, { type: "Stop" });
  }

  if (event.type === "Stop") {
    if (state.phase === "starting") {
      const next = { ...state, cancel: true };
      if (state.armed) {
        return {
          state: {
            phase: "stopping",
            sessionId: state.sessionId,
            recoverPhase: "stopped",
          },
          effects: [{ type: "stop", sessionId: state.sessionId }],
          stopResolved: true,
        };
      }
      return { state: next, effects: [], stopResolved: true };
    }
    if (state.phase === "started") {
      return {
        state: {
          phase: "stopping",
          sessionId: state.sessionId,
          recoverPhase: "stopped",
        },
        effects: [{ type: "stop", sessionId: state.sessionId }],
        stopResolved: true,
      };
    }
    if (state.phase === "stop-failed") {
      return {
        state: {
          phase: "stopping",
          sessionId: state.sessionId,
          recoverPhase: "stopped",
        },
        effects: [{ type: "stop", sessionId: state.sessionId }],
        stopResolved: true,
      };
    }
    return { state, effects: [], stopResolved: true };
  }

  if (event.type === "Start") {
    if (
      isBlockStartWhileStoppingOrDraining() &&
      (state.phase === "stopping" || state.phase === "draining")
    ) {
      return { state, effects: [] };
    }
    if (state.phase === "starting" || state.phase === "started") {
      return { state, effects: [], duplicateStart: true };
    }
    if (state.phase === "stop-failed") {
      return {
        state: {
          phase: "stopping",
          sessionId: state.sessionId,
          pendingStart: true,
          recoverPhase: "stopped",
        },
        effects: [{ type: "stop", sessionId: state.sessionId }],
      };
    }
    if (state.phase === "stopped" || state.phase === "failed") {
      const attempt = mintAttempt();
      const sessionId = mintSessionId();
      return {
        state: {
          phase: "starting",
          attempt,
          sessionId,
          cancel: false,
          armed: false,
        },
        effects: [{ type: "runStart", sessionId, attempt }],
      };
    }
  }

  if (event.type === "HostArmed") {
    if (state.phase !== "starting" || state.attempt !== event.attempt) {
      return { state, effects: [] };
    }
    if (state.cancel) {
      return {
        state: {
          phase: "stopping",
          sessionId: state.sessionId,
          recoverPhase: "stopped",
        },
        effects: [{ type: "stop", sessionId: state.sessionId }],
      };
    }
    return { state: { ...state, armed: true }, effects: [] };
  }

  if (event.type === "StopSettled") {
    const { sessionId, outcome } = event;
    if (state.phase === "draining" && state.sessionId === sessionId) {
      if (outcome === "stopped" && state.awaitStop) {
        const nextPhase =
          state.recoverPhase === "failed" ? "failed" : "stopped";
        return { state: { phase: nextPhase }, effects: [] };
      }
      if (outcome === "stop-failed") {
        return {
          state: {
            phase: "stop-failed",
            sessionId,
            pendingStart: false,
          },
          effects: [],
        };
      }
      return { state, effects: [] };
    }
    if (state.phase === "stopping" && state.sessionId === sessionId) {
      if (outcome === "stopped") {
        if (state.pendingStart) {
          const attempt = mintAttempt();
          const newSessionId = mintSessionId();
          return {
            state: {
              phase: "starting",
              attempt,
              sessionId: newSessionId,
              cancel: false,
              armed: false,
            },
            effects: [{ type: "runStart", sessionId: newSessionId, attempt }],
          };
        }
        const nextPhase =
          state.recoverPhase === "failed" ? "failed" : "stopped";
        return { state: { phase: nextPhase }, effects: [] };
      }
      return {
        state: {
          phase: "stop-failed",
          sessionId,
          pendingStart: state.pendingStart === true,
        },
        effects: [],
      };
    }
    return { state, effects: [] };
  }

  return { state, effects: [] };
}
