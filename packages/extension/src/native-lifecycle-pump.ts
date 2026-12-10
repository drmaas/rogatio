import type { NativeRuntimePhase } from "@rogatio/browser-core";
import type { ChromeApi } from "./chrome.js";
import type { ExtensionDiagnostic } from "./diagnostics.js";
import {
  isNativeHostOriginForbiddenMessage,
  nativeHostOriginMismatchMessage,
} from "./extension-id.js";
import {
  type ExtensionNativePhase,
  extensionPhase,
  initialLifecycleState,
  type LifecycleEffect,
  type LifecycleEvent,
  type LifecycleState,
  reduceLifecycle,
} from "./native-lifecycle.js";
import {
  blockedPumpRescheduleCountForTest,
  isLegacyBlockedStartPumpRescheduleEnabled,
  isSchedulePumpOnStartFlightEndedEnabled,
  isSingleFlightMailboxGateEnabled,
  isStopPromotionAheadOfBlockedStartEnabled,
  recordBlockedPumpRescheduleForTest,
} from "./native-lifecycle-guards.js";
import type { NativeEnvelope, NativeEnvelopeInput } from "./native-session.js";
import {
  type NativeRuntimeConfig,
  startNativeSession,
  stopNativeSession,
} from "./native-session.js";

type ApplicationResponse =
  | { readonly ok: true; readonly value?: unknown }
  | { readonly ok: false; readonly diagnostic: ExtensionDiagnostic };

import type { ExtensionDiagnosticCode } from "./diagnostics.js";

type FailureFn = (
  code: ExtensionDiagnosticCode,
  extra?: Record<string, unknown>,
) => ApplicationResponse;

type DeferredStart = {
  readonly resolve: (response: ApplicationResponse) => void;
  readonly attempt: number;
};

type MailboxItem =
  | { readonly kind: "event"; readonly event: LifecycleEvent }
  | {
      readonly kind: "stop";
      readonly resolve: (response: ApplicationResponse) => void;
    }
  | {
      readonly kind: "start";
      readonly resolve: (response: ApplicationResponse) => void;
    };

export type NativeLifecyclePumpOptions = {
  readonly extensionId: string;
  readonly nativeRuntime: {
    beginSession?(sessionId: string): Promise<{ readonly ok: boolean }>;
    start(config: NativeRuntimeConfig): Promise<{
      readonly state: NativeRuntimePhase | "unsupported";
      readonly message?: string;
      readonly proxy?: {
        readonly host: string;
        readonly port: number;
        readonly responseBodyToken?: string;
      };
    }>;
    stop(sessionId: string): Promise<{
      readonly state: NativeRuntimePhase | "unsupported" | "stop-failed";
    }>;
    status(): Promise<{ readonly state: NativeRuntimePhase | "unsupported" }>;
    sendPolicy(frames: Uint8Array[]): Promise<void>;
    send?(
      envelope: NativeEnvelopeInput,
      timeoutMs?: number,
    ): Promise<NativeEnvelope>;
    lastConnectError?(): string | null;
  };
  readonly chromeApi?: ChromeApi;
  readonly runtimeStripPathAvailable?: boolean;
  readonly getLiveProject: () => Promise<{
    data: unknown;
    enabledGroupIds: readonly string[];
    fileRoot?: string;
  } | null>;
  readonly afterStopSideEffects: () => Promise<void>;
  readonly afterStartSuccess: () => Promise<ApplicationResponse>;
  readonly failure: FailureFn;
};

export type NativeLifecyclePump = {
  phase(): ExtensionNativePhase;
  state(): LifecycleState;
  runtimeError(): string | null;
  setRuntimeError(message: string | null): void;
  enqueueProjectChanged(): void;
  handleStart(): Promise<ApplicationResponse>;
  handleStop(): Promise<ApplicationResponse>;
  handleStatus(): ApplicationResponse;
};

export function createNativeLifecyclePump(
  options: NativeLifecyclePumpOptions,
): NativeLifecyclePump {
  let lifecycleState: LifecycleState = initialLifecycleState(true);
  let nativeRuntimeError: string | null = null;
  const mailbox: MailboxItem[] = [];
  let pumpRunning = false;
  let pendingStart: DeferredStart | null = null;
  let pendingStartFailureCode: ExtensionDiagnosticCode | null = null;
  const abandonedAttempts = new Set<number>();
  let activeStartFlight: {
    readonly attempt: number;
    readonly sessionId: string;
  } | null = null;

  function singleFlightMailboxGateEnabled(): boolean {
    return isSingleFlightMailboxGateEnabled();
  }

  function startMailboxBlocked(): boolean {
    if (!singleFlightMailboxGateEnabled()) {
      return false;
    }
    if (
      lifecycleState.phase === "stopping" ||
      lifecycleState.phase === "draining"
    ) {
      return true;
    }
    if (activeStartFlight === null) {
      return false;
    }
    // A startNativeSession is still in flight: block minting a new attempt from
    // stopped/failed, but still reject duplicate Starts while already starting.
    return (
      lifecycleState.phase !== "starting" && lifecycleState.phase !== "started"
    );
  }

  function phase(): ExtensionNativePhase {
    return extensionPhase(lifecycleState);
  }

  function abandonAttempt(attempt: number): void {
    abandonedAttempts.add(attempt);
  }

  function isStartCancelled(attemptId: number, _sessionId: string): boolean {
    return abandonedAttempts.has(attemptId);
  }

  function abandonStartingAttempt(state: LifecycleState): void {
    if (state.phase === "starting") {
      abandonAttempt(state.attempt);
    }
  }

  function bodyMarkers() {
    return options.chromeApi === undefined
      ? undefined
      : {
          api: options.chromeApi,
          runtimeStripPathAvailable: options.runtimeStripPathAvailable === true,
        };
  }

  async function resolvePendingStart(): Promise<void> {
    if (!pendingStart) return;
    if (lifecycleState.phase === "started") {
      const deferred = pendingStart;
      pendingStart = null;
      deferred.resolve(await options.afterStartSuccess());
      return;
    }
    if (lifecycleState.phase === "failed") {
      const deferred = pendingStart;
      const code =
        pendingStartFailureCode ?? "extension.native-runtime-transition";
      pendingStart = null;
      pendingStartFailureCode = null;
      deferred.resolve(
        options.failure(code, {
          reason:
            nativeRuntimeError ??
            "The native runtime failed before it could start.",
        }),
      );
      return;
    }
    if (lifecycleState.phase === "stopped") {
      const deferred = pendingStart;
      const code =
        pendingStartFailureCode ?? "extension.native-runtime-transition";
      const error = nativeRuntimeError;
      pendingStart = null;
      pendingStartFailureCode = null;
      deferred.resolve(
        options.failure(code, {
          reason:
            error ?? "The native runtime was stopped before it could start.",
        }),
      );
      return;
    }
    if (lifecycleState.phase === "stop-failed") {
      const deferred = pendingStart;
      pendingStart = null;
      pendingStartFailureCode = null;
      deferred.resolve(
        options.failure("extension.native-runtime-transition", {
          reason:
            nativeRuntimeError ??
            "The native runtime could not be stopped before starting again.",
        }),
      );
    }
  }

  function spawnEffects(effects: readonly LifecycleEffect[]): void {
    for (const effect of effects) {
      if (effect.type === "runStart") {
        void runStartEffect(effect.sessionId, effect.attempt);
      } else {
        void runStopEffect(effect.sessionId);
      }
    }
  }

  function recordStopFailure(error: unknown, stopReason?: string): void {
    const fromError =
      error instanceof Error && error.message.length > 0 ? error.message : null;
    nativeRuntimeError =
      fromError ??
      options.nativeRuntime.lastConnectError?.() ??
      stopReason ??
      "The native runtime failed to stop.";
  }

  async function runStopEffect(sessionId: string): Promise<void> {
    try {
      const stopResult = await stopNativeSession({
        extensionId: options.extensionId,
        sessionId,
        nativeRuntime: options.nativeRuntime,
        getProject: options.getLiveProject,
        bodyMarkers: bodyMarkers(),
      });
      const outcome =
        stopResult.state === "stop-failed" ? "stop-failed" : "stopped";
      if (outcome === "stopped") {
        const recoveringStartFailure =
          (lifecycleState.phase === "stopping" ||
            lifecycleState.phase === "draining") &&
          lifecycleState.recoverPhase === "failed";
        if (!recoveringStartFailure) {
          nativeRuntimeError = null;
        }
        await options.afterStopSideEffects();
      } else {
        recordStopFailure(
          undefined,
          stopResult.ok === false ? stopResult.reason : undefined,
        );
      }
      enqueueEvent({
        type: "StopSettled",
        sessionId,
        outcome,
      });
    } catch (error) {
      recordStopFailure(error);
      enqueueEvent({
        type: "StopSettled",
        sessionId,
        outcome: "stop-failed",
      });
    }
  }

  function schedulePump(): void {
    if (pumpRunning) return;
    void runPump();
  }

  function enqueueEvent(event: LifecycleEvent): void {
    const item: MailboxItem = { kind: "event", event };
    const head = mailbox[0];
    if (
      event.type === "StopSettled" &&
      head !== undefined &&
      head.kind === "start" &&
      lifecycleState.phase === "stopping"
    ) {
      mailbox.unshift(item);
    } else {
      mailbox.push(item);
    }
    maybeSchedulePumpAfterEnqueue(event);
  }

  function maybeSchedulePumpAfterEnqueue(event: LifecycleEvent): void {
    if (!isSchedulePumpOnStartFlightEndedEnabled()) {
      if (
        event.type === "AttemptSettled" ||
        event.type === "StartFlightEnded"
      ) {
        return;
      }
    }
    schedulePump();
  }

  async function runStartEffect(
    sessionId: string,
    attempt: number,
  ): Promise<void> {
    if (singleFlightMailboxGateEnabled()) {
      activeStartFlight = { attempt, sessionId };
    }
    let hostTouched = false;
    let hostArmed = false;
    let sessionResult:
      | Awaited<ReturnType<typeof startNativeSession>>
      | undefined;
    let threw = false;
    let outcome: "ok" | "not-ok" | "throw" = "not-ok";
    let settledHostTouched = false;
    try {
      if (isStartCancelled(attempt, sessionId)) {
        pendingStartFailureCode = "extension.native-runtime-transition";
        outcome = "not-ok";
        settledHostTouched = false;
        return;
      }
      sessionResult = await startNativeSession({
        extensionId: options.extensionId,
        sessionId,
        nativeRuntime: options.nativeRuntime,
        isCancelled: () => isStartCancelled(attempt, sessionId),
        onHostArmed: () => {
          hostArmed = true;
          enqueueEvent({ type: "HostArmed", attempt });
        },
        getProject: options.getLiveProject,
        bodyMarkers: bodyMarkers(),
      });
      hostTouched = sessionResult.hostTouched;
      settledHostTouched = sessionResult.hostTouched;
      if (isStartCancelled(attempt, sessionId)) {
        pendingStartFailureCode = "extension.native-runtime-transition";
        outcome = sessionResult.ok ? "ok" : "not-ok";
        return;
      }
      if (!sessionResult.ok) {
        if (sessionResult.reason === "extension.native-host-origin-forbidden") {
          pendingStartFailureCode = "extension.native-host-origin-forbidden";
          nativeRuntimeError = nativeHostOriginMismatchMessage(
            options.extensionId,
          );
        } else if (sessionResult.reason === "extension.native-host-missing") {
          pendingStartFailureCode = "extension.native-host-missing";
          nativeRuntimeError =
            options.nativeRuntime.lastConnectError?.() ?? sessionResult.reason;
        } else if (
          sessionResult.reason === "extension.request-body-needs-trust"
        ) {
          pendingStartFailureCode = "extension.request-body-needs-trust";
        } else {
          pendingStartFailureCode = "extension.native-runtime-transition";
          nativeRuntimeError =
            options.nativeRuntime.lastConnectError?.() ?? sessionResult.reason;
        }
        outcome = "not-ok";
        return;
      }
      nativeRuntimeError = null;
      outcome = "ok";
    } catch (error) {
      threw = true;
      if (isStartCancelled(attempt, sessionId)) {
        pendingStartFailureCode = "extension.native-runtime-transition";
        outcome = "not-ok";
        settledHostTouched = hostArmed;
        return;
      }
      const message = error instanceof Error ? error.message : "";
      if (isNativeHostOriginForbiddenMessage(message)) {
        nativeRuntimeError = nativeHostOriginMismatchMessage(
          options.extensionId,
        );
      } else {
        nativeRuntimeError =
          options.nativeRuntime.lastConnectError?.() ??
          (error instanceof Error
            ? error.message
            : "The native runtime failed before it could start.");
      }
      outcome = "throw";
      settledHostTouched = hostTouched || hostArmed;
    } finally {
      const cancelled = isStartCancelled(attempt, sessionId);
      const needsStop =
        hostTouched &&
        (cancelled ||
          threw ||
          sessionResult === undefined ||
          !sessionResult.ok);
      if (singleFlightMailboxGateEnabled()) {
        activeStartFlight = null;
      }
      enqueueEvent({
        type: "AttemptSettled",
        attempt,
        sessionId,
        outcome,
        hostTouched: settledHostTouched,
      });
      enqueueEvent({
        type: "StartFlightEnded",
        attempt,
        sessionId,
        hostTouched,
        needsStop,
      });
    }
  }

  async function runPump(): Promise<void> {
    if (pumpRunning) return;
    pumpRunning = true;
    let blockedOnStart = false;
    try {
      while (mailbox.length > 0) {
        const head = mailbox[0];
        if (head.kind === "start" && startMailboxBlocked()) {
          const eventIndex = mailbox.findIndex((item) => item.kind === "event");
          if (eventIndex > 0) {
            const [eventItem] = mailbox.splice(eventIndex, 1);
            mailbox.unshift(eventItem);
            continue;
          }
          if (isStopPromotionAheadOfBlockedStartEnabled()) {
            const stopIndex = mailbox.findIndex((item) => item.kind === "stop");
            if (stopIndex > 0) {
              const [stopItem] = mailbox.splice(stopIndex, 1);
              mailbox.unshift(stopItem);
              continue;
            }
          }
          blockedOnStart = true;
          break;
        }
        blockedOnStart = false;
        mailbox.shift();

        if (head.kind === "start") {
          const result = reduceLifecycle(lifecycleState, { type: "Start" });
          lifecycleState = result.state;
          if (result.duplicateStart) {
            head.resolve(
              options.failure("extension.native-runtime-transition", {
                reason:
                  nativeRuntimeError ??
                  "The native runtime is already starting or running.",
              }),
            );
            spawnEffects(result.effects);
            continue;
          }
          pendingStart = {
            resolve: head.resolve,
            attempt:
              lifecycleState.phase === "starting" ? lifecycleState.attempt : -1,
          };
          spawnEffects(result.effects);
          continue;
        }

        if (head.kind === "stop") {
          const prior = lifecycleState;
          const result = reduceLifecycle(lifecycleState, { type: "Stop" });
          abandonStartingAttempt(prior);
          if (
            prior.phase === "starting" &&
            pendingStart !== null &&
            pendingStart.attempt === prior.attempt
          ) {
            pendingStartFailureCode = "extension.native-runtime-transition";
          }
          lifecycleState = result.state;
          spawnEffects(result.effects);
          if (result.stopResolved) {
            head.resolve({ ok: true, value: {} });
          }
          continue;
        }

        const prior = lifecycleState;
        if (head.event.type === "ProjectChanged") {
          abandonStartingAttempt(prior);
        }
        const result = reduceLifecycle(lifecycleState, head.event);
        lifecycleState = result.state;
        spawnEffects(result.effects);

        if (head.event.type === "AttemptSettled") {
          const settledAttempt = head.event.attempt;
          const supersededStale =
            prior.phase === "starting" && prior.attempt !== settledAttempt;
          const consumedActive =
            prior.phase === "starting" && prior.attempt === settledAttempt;
          const staleTerminal =
            prior.phase === "stopped" ||
            prior.phase === "failed" ||
            prior.phase === "stop-failed";
          if (supersededStale || consumedActive || staleTerminal) {
            abandonedAttempts.delete(settledAttempt);
          }
          const matchesAttempt =
            pendingStart !== null &&
            (pendingStart.attempt === head.event.attempt ||
              pendingStart.attempt === -1);
          if (
            matchesAttempt &&
            (lifecycleState.phase === "started" ||
              lifecycleState.phase === "failed" ||
              lifecycleState.phase === "stopped")
          ) {
            await resolvePendingStart();
          }
        }

        if (head.event.type === "StopSettled") {
          if (lifecycleState.phase === "starting" && pendingStart) {
            pendingStart = {
              ...pendingStart,
              attempt: lifecycleState.attempt,
            };
          } else if (
            pendingStart !== null &&
            (lifecycleState.phase === "stopped" ||
              lifecycleState.phase === "failed" ||
              lifecycleState.phase === "stop-failed")
          ) {
            await resolvePendingStart();
          }
        }
      }
    } finally {
      pumpRunning = false;
    }
    if (mailbox.length === 0) {
      return;
    }
    if (blockedOnStart) {
      if (isLegacyBlockedStartPumpRescheduleEnabled()) {
        const spins = blockedPumpRescheduleCountForTest();
        recordBlockedPumpRescheduleForTest();
        if (spins < 64) {
          queueMicrotask(() => {
            schedulePump();
          });
        }
      }
      return;
    }
    queueMicrotask(() => {
      schedulePump();
    });
  }

  return {
    phase,
    state: () => lifecycleState,
    runtimeError: () => nativeRuntimeError,
    setRuntimeError: (message) => {
      nativeRuntimeError = message;
    },
    enqueueProjectChanged() {
      mailbox.push({ kind: "event", event: { type: "ProjectChanged" } });
      schedulePump();
    },
    handleStart(): Promise<ApplicationResponse> {
      return new Promise((resolve) => {
        mailbox.push({ kind: "start", resolve });
        schedulePump();
      });
    },
    handleStop(): Promise<ApplicationResponse> {
      return new Promise((resolve) => {
        mailbox.push({ kind: "stop", resolve });
        schedulePump();
      });
    },
    handleStatus(): ApplicationResponse {
      return {
        ok: true,
        value: { nativeRuntimeState: { phase: phase() } },
      };
    },
  };
}
