import { describe, expect, it, vi } from "vitest";
import {
  blockedPumpRescheduleCountForTest,
  resetBlockedPumpRescheduleCountForTest,
} from "../src/native-lifecycle-guards.js";
import { createExtensionApplication } from "../src/service-worker.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function storedWithProject(project: unknown) {
  return {
    version: 2 as const,
    activeProjectId: "p1",
    projects: {
      p1: {
        id: "p1",
        name: "p",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        data: project,
        enabledGroupIds: ["g1"],
      },
    },
  };
}

const lifecycleProject = {
  version: 2,
  name: "Lifecycle",
  groups: [
    {
      id: "g1",
      name: "Group",
      rules: [
        {
          id: "r1",
          name: "Redirect",
          source: {
            key: "url",
            operator: "regex",
            value: "^https://example\\.com/(.*)$",
          },
          resourceTypes: ["main_frame"],
          priority: 1,
          type: "redirect",
          redirect: { destination: "https://example.org/\\1" },
        },
      ],
    },
  ],
};

function createHarness(
  overrides: {
    readonly startGate?: ReturnType<typeof createDeferred<void>>;
    readonly stop?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const startGate = overrides.startGate;
  const nativeRuntime = {
    beginSession: vi.fn(async () => ({ ok: true as const })),
    start: vi.fn(async () => {
      if (startGate) await startGate.promise;
      return {
        state: "started" as const,
        proxy: { host: "127.0.0.1", port: 9 },
      };
    }),
    stop: overrides.stop ?? vi.fn(async () => ({ state: "stopped" as const })),
    status: vi.fn(async () => ({ state: "stopped" as const })),
    sendPolicy: vi.fn(async () => undefined),
    send: vi.fn(
      async (envelope: {
        type: string;
        metadata?: Record<string, unknown>;
      }) => {
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: { ok: true, path: envelope.metadata?.path ?? "/tmp" },
          };
        }
        if (envelope.type === "runtime.project.set") {
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    ),
  };
  let stored: unknown = storedWithProject(lifecycleProject);
  const app = createExtensionApplication({
    storage: {
      read: async () => stored,
      compareAndSwap: async (previous: unknown, next: unknown) => {
        if (stored !== previous) return false;
        stored = next;
        return true;
      },
    },
    installer: {
      current: async () => [],
      install: async () => ({ ok: true as const }),
    },
    extensionId: "ext-test",
    nativeRuntime: nativeRuntime as never,
    generateId: () => "p1",
    now: () => 1,
  });
  async function phase() {
    const state = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    if (!state.ok) return "unknown";
    return (state.value as { nativeRuntimeState: { phase: string } })
      .nativeRuntimeState.phase;
  }
  return { app, nativeRuntime, phase };
}

async function yieldMacrotaskTurn(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function expectNoBlockedPumpRescheduleSpin(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
  expect(blockedPumpRescheduleCountForTest()).toBe(0);
}

async function expectTimerStillFires(): Promise<void> {
  let timerFired = false;
  const id = setTimeout(() => {
    timerFired = true;
  }, 50);
  await yieldMacrotaskTurn();
  await vi.waitFor(() => expect(timerFired).toBe(true), { timeout: 500 });
  clearTimeout(id);
}

describe("native lifecycle pump mailbox (blocked Start)", () => {
  /**
   * Guard mutations (exit 1): ROGATIO_GUARD_MUTATION=pump-blocked-reschedule |
   * no-stop-promotion | no-flight-ended-schedule
   */
  it("wires pump guard mutations", async () => {
    const guards = await import("../src/native-lifecycle-guards.js");
    const mutation = process.env.ROGATIO_GUARD_MUTATION;
    if (mutation === "pump-blocked-reschedule") {
      expect(guards.isLegacyBlockedStartPumpRescheduleEnabled()).toBe(true);
    }
    if (mutation === "no-stop-promotion") {
      expect(guards.isStopPromotionAheadOfBlockedStartEnabled()).toBe(false);
    }
    if (mutation === "no-flight-ended-schedule") {
      expect(guards.isSchedulePumpOnStartFlightEndedEnabled()).toBe(false);
    }
  });
  it("macrotask timers still fire when a second Start is queued behind blocked nativeRuntime.start", async () => {
    const startGate = createDeferred<void>();
    const { app, nativeRuntime, phase } = createHarness({ startGate });
    const startA = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() =>
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1),
    );
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => expect(await phase()).toBe("stopped"));
    resetBlockedPumpRescheduleCountForTest();
    void app.handle({ version: 1, command: "start-native-runtime" });
    await expectNoBlockedPumpRescheduleSpin();
    await expectTimerStillFires();
    startGate.resolve();
    await expect(startA).resolves.toMatchObject({ ok: false });
  }, 1_000);

  it("macrotask timers still fire when a second Start is queued during stop-failed retry stop", async () => {
    const stopGate = createDeferred<void>();
    let stopCalls = 0;
    const stop = vi.fn(async () => {
      stopCalls += 1;
      if (stopCalls === 1) {
        return { state: "stop-failed" as const };
      }
      await stopGate.promise;
      return { state: "stopped" as const };
    });
    const { app, phase } = createHarness({ stop });
    await app.handle({ version: 1, command: "start-native-runtime" });
    await vi.waitFor(async () => expect(await phase()).toBe("started"));
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => expect(await phase()).toBe("stop-failed"));
    void app.handle({ version: 1, command: "start-native-runtime" });
    await vi.waitFor(() => expect(stopCalls).toBeGreaterThanOrEqual(2));
    resetBlockedPumpRescheduleCountForTest();
    void app.handle({ version: 1, command: "start-native-runtime" });
    await expectNoBlockedPumpRescheduleSpin();
    await expectTimerStillFires();
    stopGate.resolve();
    await vi.waitFor(async () => expect(await phase()).not.toBe("stopping"));
  }, 1_000);

  it("promotes a queued Stop ahead of a blocked Start and settles it", async () => {
    const startGate = createDeferred<void>();
    const { app, nativeRuntime, phase } = createHarness({ startGate });
    void app.handle({ version: 1, command: "start-native-runtime" });
    await vi.waitFor(() =>
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1),
    );
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => expect(await phase()).toBe("stopped"));
    void app.handle({ version: 1, command: "start-native-runtime" });
    const stopAgain = app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    const stopSettled = await Promise.race([
      stopAgain.then(() => "ok" as const),
      new Promise<"slow">((resolve) => {
        setTimeout(() => resolve("slow"), 150);
      }),
    ]);
    expect(stopSettled).toBe("ok");
    expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
  }, 1_000);

  it("runs a queued Start after the active start flight drains", async () => {
    const startGate = createDeferred<void>();
    const { app, nativeRuntime, phase } = createHarness({ startGate });
    const startA = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() =>
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1),
    );
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => expect(await phase()).toBe("stopped"));
    const startB = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    startGate.resolve();
    await expect(startA).resolves.toMatchObject({ ok: false });
    await startB;
    expect(await phase()).toBe("started");
    expect(nativeRuntime.start).toHaveBeenCalledTimes(2);
  }, 2_000);
});
