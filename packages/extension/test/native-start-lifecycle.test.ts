import type { RogatioProject } from "@rogatio/schema";
import { describe, expect, it, vi } from "vitest";
import { MOCK_REDIRECT_ID_MIN } from "../src/mock-redirect-ids.js";
import { RESPONSE_BODY_REDIRECT_ID_MIN } from "../src/response-body-redirect.js";
import { createExtensionApplication } from "../src/service-worker.js";
import { chromeHeldInstaller } from "./dnr-harness.js";

const project: RogatioProject = {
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

const bodyMarkerProject: RogatioProject = {
  version: 2,
  name: "Body lifecycle",
  groups: [
    {
      id: "g1",
      name: "g1",
      rules: [
        {
          id: "body-req-1",
          name: "body-req-1",
          source: {
            key: "url",
            operator: "regex",
            value: "^https://example\\.com/api$",
          },
          resourceTypes: ["xmlhttprequest"],
          priority: 50,
          method: "POST",
          type: "request-body",
          requestBody: { mode: "replace", body: '{"ok":true}' },
        },
      ],
    },
  ],
};

function initialStored() {
  return {
    version: 2 as const,
    activeProjectId: "p1",
    projects: {
      p1: {
        id: "p1",
        name: "Lifecycle",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        data: project,
        enabledGroupIds: ["g1"],
      },
    },
  };
}

function initialStoredBody() {
  return {
    version: 2 as const,
    activeProjectId: "p1",
    projects: {
      p1: {
        id: "p1",
        name: "Body lifecycle",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        data: bodyMarkerProject,
        enabledGroupIds: ["g1"],
      },
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Yield several microtask turns so the lifecycle pump can run without sleeping. */
async function yieldToPump(rounds = 10): Promise<void> {
  let count = 0;
  await new Promise<void>((resolve) => {
    const step = () => {
      count += 1;
      if (count >= rounds) resolve();
      else queueMicrotask(step);
    };
    queueMicrotask(step);
  });
}

function createTestApp(
  overrides: {
    readonly beginSessionGate?: ReturnType<typeof createDeferred<void>>;
    readonly readGate?: ReturnType<typeof createDeferred<void>>;
    readonly blockRepositoryRead?: boolean;
    readonly projectSetGate?: ReturnType<typeof createDeferred<void>>;
    readonly startGate?: ReturnType<typeof createDeferred<void>>;
    readonly projectSetOk?: boolean;
    readonly alreadyStarted?: boolean;
    readonly stopResult?: { readonly state: "stopped" | "stop-failed" };
    readonly beginSession?: (sessionId: string) => Promise<{ ok: boolean }>;
    readonly chromeApi?: import("../src/chrome.js").ChromeApi;
    readonly runtimeStripPathAvailable?: boolean;
    readonly stored?: unknown;
    readonly noBeginSession?: boolean;
    readonly mockConnectGate?: ReturnType<typeof createDeferred<void>>;
  } = {},
) {
  let stored: unknown = overrides.stored ?? initialStored();
  let blockRepositoryRead = overrides.blockRepositoryRead === true;
  const startCalls: unknown[] = [];
  const stopCalls: string[] = [];
  const sendCalls: Array<{ type: string; metadata: Record<string, unknown> }> =
    [];
  const beginSessionImpl = vi.fn(
    overrides.beginSession ??
      (async () => {
        if (overrides.beginSessionGate) {
          await overrides.beginSessionGate.promise;
        }
        return { ok: true as const };
      }),
  );
  const nativeRuntime = {
    ...(overrides.noBeginSession === true
      ? {}
      : { beginSession: beginSessionImpl }),
    start: vi.fn(async (config: unknown) => {
      startCalls.push(config);
      if (overrides.startGate) await overrides.startGate.promise;
      return {
        state: "started" as const,
        proxy: { host: "127.0.0.1", port: 9 },
      };
    }),
    stop: vi.fn(async (sessionId: string) => {
      stopCalls.push(sessionId);
      return overrides.stopResult ?? { state: "stopped" as const };
    }),
    status: vi.fn(async () => ({ state: "stopped" as const })),
    sendPolicy: vi.fn(async () => undefined),
    lastConnectError: vi.fn((): string | null => null),
    send: vi.fn(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (
          envelope.type === "runtime.project.set" &&
          overrides.projectSetGate
        ) {
          await overrides.projectSetGate.promise;
        }
        sendCalls.push({ type: envelope.type, metadata: envelope.metadata });
        if (envelope.type === "mock.connect" && overrides.mockConnectGate) {
          await overrides.mockConnectGate.promise;
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        if (envelope.type === "runtime.project.set") {
          if (overrides.alreadyStarted) {
            return {
              protocol: "v1" as const,
              type: "runtime.project.set",
              metadata: { ok: false, error: "runtime.already-started" },
            };
          }
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: {
              ok: overrides.projectSetOk ?? true,
              presetDigest: "digest",
            },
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
  const app = createExtensionApplication({
    storage: {
      read: async () => {
        if (overrides.readGate && blockRepositoryRead) {
          await overrides.readGate.promise;
        }
        return stored;
      },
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
    chromeApi: overrides.chromeApi,
    runtimeStripPathAvailable: overrides.runtimeStripPathAvailable,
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
  async function runtimeError() {
    const state = await app.handle({ version: 1, command: "get-state" });
    if (!state.ok) return null;
    return (
      (state.value as { nativeRuntimeError?: string | null })
        .nativeRuntimeError ?? null
    );
  }
  return {
    app,
    nativeRuntime,
    startCalls,
    stopCalls,
    sendCalls,
    phase,
    runtimeError,
    stored: () => stored,
    releaseRepositoryRead: () => {
      blockRepositoryRead = false;
      overrides.readGate?.resolve();
    },
  };
}

describe("native start lifecycle", () => {
  it("stop during repository read before starting used to be lost", async () => {
    const readGate = createDeferred<void>();
    const { app, nativeRuntime, phase, releaseRepositoryRead } = createTestApp({
      readGate,
      blockRepositoryRead: true,
    });
    const start = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("starting");
    });
    expect(nativeRuntime.beginSession).not.toHaveBeenCalled();
    void app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    releaseRepositoryRead();
    await expect(start).resolves.toMatchObject({ ok: false });
    expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
    expect(await phase()).toBe("stopped");
  });

  it("overlapping Start does not call nativeRuntime.start twice", async () => {
    const startGate = createDeferred<void>();
    const { app, nativeRuntime } = createTestApp({ startGate });
    const first = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => {
      expect(nativeRuntime.send).toHaveBeenCalled();
    });
    const second = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(second.ok).toBe(false);
    await vi.waitFor(() =>
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1),
    );
    startGate.resolve();
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
  }, 15_000);

  async function exerciseLateSettleWhileBStarting() {
    const startGate = createDeferred<void>();
    const { app, nativeRuntime, phase, stopCalls } = createTestApp({
      startGate,
    });
    const startA = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => {
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
    });
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    const startB = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    const stopCountAtB = stopCalls.length;
    startGate.resolve();
    await expect(startA).resolves.toMatchObject({ ok: false });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("starting");
    });
    await startB;
    expect(await phase()).toBe("started");
    expect(stopCalls.length).toBe(stopCountAtB);
  }

  it("late ok from a cancelled start does not stop a newer starting attempt", async () => {
    await exerciseLateSettleWhileBStarting();
  });

  it("late not-ok from a cancelled start does not stop a newer starting attempt", async () => {
    const projectSetGate = createDeferred<void>();
    let projectSetInvocations = 0;
    const { app, nativeRuntime, phase, stopCalls } = createTestApp();
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          projectSetInvocations++;
          const invocation = projectSetInvocations;
          await projectSetGate.promise;
          if (invocation === 1) {
            return {
              protocol: "v1" as const,
              type: "runtime.project.set",
              metadata: { ok: false, error: "project-set-failed" },
            };
          }
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    );
    const startA = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => {
      expect(projectSetInvocations).toBe(1);
    });
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    const startB = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    const stopCountAtB = stopCalls.length;
    projectSetGate.resolve();
    await expect(startA).resolves.toMatchObject({ ok: false });
    await startB;
    expect(await phase()).toBe("started");
    expect(stopCalls.length).toBe(stopCountAtB);
  });

  it("late throw from a cancelled start does not stop a newer starting attempt", async () => {
    const projectSetGate = createDeferred<void>();
    let projectSetInvocations = 0;
    const { app, nativeRuntime, phase, stopCalls } = createTestApp();
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          projectSetInvocations++;
          const invocation = projectSetInvocations;
          await projectSetGate.promise;
          if (invocation === 1) {
            throw new Error("late-project-set-throw");
          }
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    );
    const startA = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => {
      expect(projectSetInvocations).toBe(1);
    });
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    const startB = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    const stopCountAtB = stopCalls.length;
    projectSetGate.resolve();
    await expect(startA).resolves.toMatchObject({ ok: false });
    await startB;
    expect(await phase()).toBe("started");
    expect(stopCalls.length).toBe(stopCountAtB);
  });

  it("start from stop-failed does not call runtime.start when stop fails again", async () => {
    const { app, phase, nativeRuntime } = createTestApp();
    nativeRuntime.stop.mockResolvedValue({ state: "stop-failed" });
    await app.handle({ version: 1, command: "start-native-runtime" });
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stop-failed");
    });
    const retry = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(retry.ok).toBe(false);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
    expect(await phase()).toBe("stop-failed");
  });

  it("stop while start() is in flight resolves and the late ok does not leave phase started", async () => {
    const startGate = createDeferred<void>();
    const { app, nativeRuntime, phase, stopCalls } = createTestApp({
      startGate,
    });
    const start = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => {
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
    });
    const stop = app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    await expect(stop).resolves.toMatchObject({ ok: true });
    expect(stopCalls.length).toBeGreaterThan(0);
    startGate.resolve();
    const startResult = await start;
    expect(startResult.ok).toBe(false);
    expect(await phase()).toBe("stopped");
  });

  it("get-native-runtime-status does not copy adapter status over starting", async () => {
    const projectSetGate = createDeferred<void>();
    const { app } = createTestApp({ projectSetGate });
    void app.handle({ version: 1, command: "start-native-runtime" });
    const status = await vi.waitFor(async () => {
      const response = await app.handle({
        version: 1,
        command: "get-native-runtime-status",
      });
      const current = response.ok
        ? (response.value as { nativeRuntimeState: { phase: string } })
            .nativeRuntimeState.phase
        : "";
      expect(current).toBe("starting");
      return response;
    });
    expect(status.ok).toBe(true);
    projectSetGate.resolve();
  });

  it("set-group-enabled while started stops that session and the next start sends the new enabledGroupIds", async () => {
    const { app, nativeRuntime, sendCalls, stopCalls, phase } = createTestApp();
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "p1",
      groupId: "g1",
      enabled: false,
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    expect(stopCalls.length).toBe(1);
    await app.handle({ version: 1, command: "start-native-runtime" });
    const projectSets = sendCalls.filter(
      (call) => call.type === "runtime.project.set",
    );
    expect(
      projectSets[projectSets.length - 1]?.metadata.enabledGroupIds,
    ).toEqual([]);
    expect(nativeRuntime.start).toHaveBeenCalled();
  });

  it("select-project does not stop a started session", async () => {
    const { app, phase, stopCalls } = createTestApp();
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    await app.handle({
      version: 1,
      command: "select-project",
      projectId: "p1",
    });
    expect(await phase()).toBe("started");
    expect(stopCalls).toHaveLength(0);
  });

  it("runtime.already-started fails the start before runtime.start", async () => {
    const { app, nativeRuntime, phase } = createTestApp({
      alreadyStarted: true,
    });
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
    expect(await phase()).toBe("failed");
  });

  it("rejected project.set tears down the armed session so the next Start can arm", async () => {
    let projectSetAttempts = 0;
    const { app, nativeRuntime, phase, stopCalls } = createTestApp();
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          projectSetAttempts++;
          if (projectSetAttempts === 1) {
            return {
              protocol: "v1" as const,
              type: "runtime.project.set",
              metadata: { ok: false, error: "runtime.already-started" },
            };
          }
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
    );
    const first = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(first.ok).toBe(false);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
    expect(stopCalls.length).toBe(1);
    const afterReject = await phase();
    expect(afterReject === "failed" || afterReject === "stopped").toBe(true);
    const second = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(second.ok).toBe(true);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
    expect(await phase()).toBe("started");
  });

  it("stopNativeSession throw settles stop-failed instead of hanging stopping", async () => {
    const { app, phase, nativeRuntime, runtimeError } = createTestApp();
    nativeRuntime.stop.mockRejectedValueOnce(new Error("stop threw"));
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stop-failed");
    });
    const error = await runtimeError();
    expect(error).not.toBeNull();
    expect(error).toContain("stop threw");
  });

  it("stop-failed surfaces adapter lastConnectError in runtime diagnostics", async () => {
    const { app, phase, nativeRuntime, runtimeError } = createTestApp();
    nativeRuntime.lastConnectError.mockReturnValue(
      "Native messaging host timed out before responding.",
    );
    nativeRuntime.stop.mockResolvedValueOnce({ state: "stop-failed" });
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stop-failed");
    });
    const error = await runtimeError();
    expect(error).not.toBeNull();
    expect(error).toContain("timed out");
  });

  it("set-mock-file-root commits then stops and does not send runtime.set-file-root", async () => {
    const { app, stopCalls, sendCalls, phase } = createTestApp();
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    await app.handle({
      version: 1,
      command: "set-mock-file-root",
      projectId: "p1",
      root: "/var/mocks",
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    expect(stopCalls).toHaveLength(1);
    expect(
      sendCalls.some((call) => call.type === "runtime.set-file-root"),
    ).toBe(false);
  });

  it("save-project while started stops and a conflict does not", async () => {
    const { app, phase, stopCalls, stored } = createTestApp();
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    const revision = (stored() as ReturnType<typeof initialStored>).projects.p1
      .revision;
    await app.handle({
      version: 1,
      command: "save-project",
      projectId: "p1",
      expectedRevision: revision,
      data: project,
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    expect(stopCalls.length).toBe(1);
    await app.handle({ version: 1, command: "start-native-runtime" });
    const stopsAfterResume = stopCalls.length;
    await app.handle({
      version: 1,
      command: "save-project",
      projectId: "p1",
      expectedRevision: revision + 99,
      data: project,
    });
    expect(stopCalls.length).toBe(stopsAfterResume);
  });

  it("switch-project tears down a started native session", async () => {
    const { app, phase, stopCalls } = createTestApp();
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    await app.handle({
      version: 1,
      command: "switch-project",
      projectId: "p1",
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    expect(stopCalls).toHaveLength(1);
  });

  it("start while stopping stays queued until stop settles", async () => {
    const stopGate = createDeferred<void>();
    const { app, phase, nativeRuntime } = createTestApp({
      stopResult: { state: "stopped" },
    });
    nativeRuntime.stop.mockImplementation(async (_sessionId: string) => {
      await stopGate.promise;
      return { state: "stopped" as const };
    });
    await app.handle({ version: 1, command: "start-native-runtime" });
    expect(await phase()).toBe("started");
    void app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    void app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopping");
    });
    stopGate.resolve();
  });

  it("stop during project.set after HostArmed stops the armed session", async () => {
    const projectSetGate = createDeferred<void>();
    const startGate = createDeferred<void>();
    const sendPolicyGate = createDeferred<void>();
    let sendPolicyEntered = false;
    const { app, phase, stopCalls, nativeRuntime } = createTestApp({
      projectSetGate,
      startGate,
    });
    nativeRuntime.sendPolicy.mockImplementation(async () => {
      sendPolicyEntered = true;
      await sendPolicyGate.promise;
    });
    const start = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("starting");
    });
    await vi.waitFor(() => {
      expect(nativeRuntime.beginSession).toHaveBeenCalled();
    });
    await vi.waitFor(async () => {
      for (let flush = 0; flush < 4; flush++) {
        await Promise.resolve();
      }
    });
    const stop = app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    void stop;
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopping");
    });
    projectSetGate.resolve();
    await stop;
    const startResult = await start;
    expect(startResult.ok).toBe(false);
    expect(sendPolicyEntered).toBe(false);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
    expect(stopCalls.length).toBeGreaterThan(0);
    expect(await phase()).toBe("stopped");
  });

  it("cancelled start before host is touched never calls stop", async () => {
    const beginSessionGate = createDeferred<void>();
    const { app, stopCalls, phase } = createTestApp({ beginSessionGate });
    const start = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("starting");
    });
    await app.handle({ version: 1, command: "stop-native-runtime" });
    beginSessionGate.resolve();
    await start;
    expect(stopCalls).toHaveLength(0);
  });

  it("stop-failed leaves stop-failed until retry stop succeeds", async () => {
    let stopAttempts = 0;
    const { app, phase, nativeRuntime, runtimeError } = createTestApp();
    nativeRuntime.stop.mockImplementation(async () => {
      stopAttempts++;
      return stopAttempts === 1
        ? { state: "stop-failed" as const }
        : { state: "stopped" as const };
    });
    await app.handle({ version: 1, command: "start-native-runtime" });
    void app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stop-failed");
    });
    expect(await runtimeError()).not.toBeNull();
    await app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stopped");
    });
    expect(await runtimeError()).toBeNull();
    expect(stopAttempts).toBeGreaterThanOrEqual(2);
  });

  it("Start from stop-failed chains stop then a new runStart", async () => {
    let stopAttempts = 0;
    const { app, phase, nativeRuntime } = createTestApp();
    nativeRuntime.stop.mockImplementation(async () => {
      stopAttempts++;
      return stopAttempts === 1
        ? { state: "stop-failed" as const }
        : { state: "stopped" as const };
    });
    await app.handle({ version: 1, command: "start-native-runtime" });
    void app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => {
      expect(await phase()).toBe("stop-failed");
    });
    await app.handle({ version: 1, command: "start-native-runtime" });
    await vi.waitFor(async () => {
      const current = await phase();
      expect(current === "starting" || current === "started").toBe(true);
    });
    expect(stopAttempts).toBeGreaterThanOrEqual(2);
    expect(nativeRuntime.start.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("stop while computeDigest is pending does not call nativeRuntime.start", async () => {
    const digestGate = createDeferred<void>();
    const startGate = createDeferred<void>();
    let startEntered = false;
    const digestSpy = vi
      .spyOn(crypto.subtle, "digest")
      .mockImplementation(async () => {
        await digestGate.promise;
        return new Uint8Array(32).buffer;
      });
    try {
      const { app, nativeRuntime, phase } = createTestApp({ startGate });
      nativeRuntime.start.mockImplementation(async () => {
        startEntered = true;
        await startGate.promise;
        return {
          state: "started" as const,
          proxy: { host: "127.0.0.1", port: 9 },
        };
      });
      const start = app.handle({
        version: 1,
        command: "start-native-runtime",
      });
      await vi.waitFor(() => expect(digestSpy).toHaveBeenCalled());
      void app.handle({ version: 1, command: "stop-native-runtime" });
      await vi.waitFor(async () => expect(await phase()).toBe("stopped"));
      await expect(start).resolves.toMatchObject({ ok: false });
      digestGate.resolve();
      await vi.waitFor(async () => {
        await digestSpy.mock.results.at(-1)?.value;
      });
      expect(startEntered).toBe(false);
    } finally {
      digestSpy.mockRestore();
    }
  });

  it("late project.set after stop-failed does not call nativeRuntime.start", async () => {
    const projectSetGate = createDeferred<void>();
    const projectSetReleased = createDeferred<void>();
    const startGate = createDeferred<void>();
    const sendPolicyGate = createDeferred<void>();
    let sendPolicyEntered = false;
    let stopAttempts = 0;
    const { app, nativeRuntime, phase } = createTestApp({
      startGate,
    });
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          await projectSetGate.promise;
          projectSetReleased.resolve();
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    );
    nativeRuntime.sendPolicy.mockImplementation(async () => {
      sendPolicyEntered = true;
      await sendPolicyGate.promise;
    });
    nativeRuntime.stop.mockImplementation(async () => {
      stopAttempts++;
      return stopAttempts === 1
        ? { state: "stop-failed" as const }
        : { state: "stopped" as const };
    });
    const start = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() =>
      expect(nativeRuntime.beginSession).toHaveBeenCalled(),
    );
    void app.handle({ version: 1, command: "stop-native-runtime" });
    await vi.waitFor(async () => expect(await phase()).toBe("stop-failed"));
    projectSetGate.resolve();
    await projectSetReleased.promise;
    await start;
    expect(sendPolicyEntered).toBe(false);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
  });

  it("digest rejection after project.set stops the host once", async () => {
    const digestSpy = vi
      .spyOn(crypto.subtle, "digest")
      .mockRejectedValue(new Error("digest-failed"));
    try {
      const { app, nativeRuntime, phase, stopCalls } = createTestApp();
      const result = await app.handle({
        version: 1,
        command: "start-native-runtime",
      });
      expect(result.ok).toBe(false);
      expect(digestSpy).toHaveBeenCalled();
      expect(stopCalls).toHaveLength(1);
      expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
      expect(await phase()).toBe("failed");
    } finally {
      digestSpy.mockRestore();
    }
  });

  it("sendPolicy rejection after project.set stops the host once", async () => {
    const { app, nativeRuntime, phase, stopCalls } = createTestApp();
    nativeRuntime.sendPolicy.mockRejectedValue(new Error("send-policy-failed"));
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    expect(stopCalls).toHaveLength(1);
    expect(nativeRuntime.start).toHaveBeenCalledTimes(0);
    expect(await phase()).toBe("failed");
  });

  it("set-group-enabled while digest is pending does not call nativeRuntime.start", async () => {
    const digestGate = createDeferred<void>();
    const startGate = createDeferred<void>();
    let startEntered = false;
    const digestSpy = vi
      .spyOn(crypto.subtle, "digest")
      .mockImplementation(async () => {
        await digestGate.promise;
        return new Uint8Array(32).buffer;
      });
    try {
      const { app, nativeRuntime, phase } = createTestApp({ startGate });
      nativeRuntime.start.mockImplementation(async () => {
        startEntered = true;
        await startGate.promise;
        return {
          state: "started" as const,
          proxy: { host: "127.0.0.1", port: 9 },
        };
      });
      const start = app.handle({
        version: 1,
        command: "start-native-runtime",
      });
      await vi.waitFor(() => expect(digestSpy).toHaveBeenCalled());
      await vi.waitFor(() =>
        expect(nativeRuntime.beginSession).toHaveBeenCalled(),
      );
      await app.handle({
        version: 1,
        command: "set-group-enabled",
        projectId: "p1",
        groupId: "g1",
        enabled: false,
      });
      await vi.waitFor(async () => expect(await phase()).toBe("stopped"));
      digestGate.resolve();
      await vi.waitFor(async () => {
        await digestSpy.mock.results.at(-1)?.value;
      });
      await expect(start).resolves.toMatchObject({ ok: false });
      expect(startEntered).toBe(false);
    } finally {
      digestSpy.mockRestore();
    }
  });

  it("project.set throw stops the armed session and the next Start can run", async () => {
    let projectSetAttempts = 0;
    const { app, nativeRuntime, phase, stopCalls } = createTestApp();
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          projectSetAttempts++;
          if (projectSetAttempts === 1) {
            throw new Error("project-set-throw");
          }
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    );
    const first = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(first.ok).toBe(false);
    expect(stopCalls).toHaveLength(1);
    const second = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(second.ok).toBe(true);
    expect(await phase()).toBe("started");
    expect(nativeRuntime.start).toHaveBeenCalledTimes(1);
  });

  it("rejected storage.local.set after host start still stops the host once (strip path off)", async () => {
    const held = chromeHeldInstaller();
    held.storage.set = async (_value: Record<string, unknown>) => {
      throw new Error("storage-reject");
    };
    const { app, nativeRuntime, phase, stopCalls } = createTestApp({
      chromeApi: held.api,
      runtimeStripPathAvailable: false,
      stored: initialStoredBody(),
      noBeginSession: true,
    });
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(stopCalls[0]).toBeTruthy();
    const phaseNow = await phase();
    expect(["failed", "stopped"]).toContain(phaseNow);
    const stopAgain = await app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    expect(stopAgain.ok).toBe(true);
    expect(stopCalls).toHaveLength(1);
    expect(nativeRuntime.stop).toHaveBeenCalledTimes(1);
    const afterStop = await phase();
    expect(["failed", "stopped"]).toContain(afterStop);
  });

  it("missing response-body token stops the host once through the lifecycle pump", async () => {
    const held = chromeHeldInstaller();
    const responseBodyProject: RogatioProject = {
      version: 2,
      name: "Response body",
      groups: [
        {
          id: "g1",
          name: "g1",
          rules: [
            {
              id: "body-res-1",
              name: "body-res-1",
              source: {
                key: "host",
                operator: "regex",
                value: "^127\\.0\\.0\\.1$",
              },
              resourceTypes: ["main_frame"],
              priority: 50,
              type: "response-body",
              responseBody: {
                replacements: [{ pattern: "old", replacement: "new" }],
              },
            },
          ],
        },
      ],
    };
    const { app, stopCalls, phase } = createTestApp({
      chromeApi: held.api,
      runtimeStripPathAvailable: false,
      stored: {
        version: 2 as const,
        activeProjectId: "p1",
        projects: {
          p1: {
            id: "p1",
            name: "Response body",
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
            data: responseBodyProject,
            enabledGroupIds: ["g1"],
          },
        },
      },
    });
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
    expect(await phase()).not.toBe("started");
  });
});

const mockRuleProject: RogatioProject = {
  version: 2,
  name: "Mock lifecycle",
  groups: [
    {
      id: "g1",
      name: "g1",
      rules: [
        {
          id: "mock-1",
          name: "mock-1",
          source: { key: "url", operator: "regex", value: ".*" },
          resourceTypes: ["main_frame"],
          priority: 10,
          type: "mock",
          mock: { status: 200, body: "ok" },
        },
      ],
    },
  ],
};

function storedWithProject(data: RogatioProject) {
  return {
    version: 2 as const,
    activeProjectId: "p1",
    projects: {
      p1: {
        id: "p1",
        name: data.name,
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        data,
        enabledGroupIds: ["g1"],
      },
    },
  };
}

function responseBodyProjectWithHost(): RogatioProject {
  return {
    version: 2,
    name: "Response body install",
    groups: [
      {
        id: "g1",
        name: "g1",
        rules: [
          {
            id: "body-res-1",
            name: "body-res-1",
            source: {
              key: "host",
              operator: "regex",
              value: "^127\\.0\\.0\\.1$",
            },
            resourceTypes: ["main_frame"],
            priority: 50,
            type: "response-body",
            responseBody: {
              replacements: [{ pattern: "old", replacement: "new" }],
            },
          },
        ],
      },
    ],
  };
}

describe("stopNativeSession marker cleanup resilience", () => {
  it("still removes response-body session rules when mock index write rejects", async () => {
    const { stopNativeSession } = await import("../src/native-session.js");
    const held = chromeHeldInstaller();
    held.setSessionIds([MOCK_REDIRECT_ID_MIN, RESPONSE_BODY_REDIRECT_ID_MIN]);
    held.storage.set = async () => {
      throw new Error("storage-reject");
    };
    const stopCalls: string[] = [];
    const result = await stopNativeSession({
      extensionId: "ext-test",
      sessionId: "armed-session",
      getProject: async () => null,
      nativeRuntime: {
        start: async () => ({ state: "started" as const }),
        stop: async (sessionId: string) => {
          stopCalls.push(sessionId);
          return { state: "stopped" as const };
        },
        status: async () => ({ state: "stopped" as const }),
        sendPolicy: async () => undefined,
      },
      bodyMarkers: {
        api: held.api,
        runtimeStripPathAvailable: false,
      },
    });
    const removals = held.updateSessionRules.mock.calls.flatMap(
      (call) => (call[0] as { removeRuleIds: number[] }).removeRuleIds ?? [],
    );
    expect(removals).toContain(RESPONSE_BODY_REDIRECT_ID_MIN);
    expect(stopCalls).toEqual(["armed-session"]);
    expect(result).toEqual({ ok: true, state: "stopped" });
  });

  it("still calls nativeRuntime.stop when storage.local.set keeps rejecting", async () => {
    const { stopNativeSession } = await import("../src/native-session.js");
    const held = chromeHeldInstaller();
    held.storage.set = async () => {
      throw new Error("storage-reject");
    };
    const stopCalls: string[] = [];
    const result = await stopNativeSession({
      extensionId: "ext-test",
      sessionId: "armed-session",
      getProject: async () => null,
      nativeRuntime: {
        start: async () => ({ state: "started" as const }),
        stop: async (sessionId: string) => {
          stopCalls.push(sessionId);
          return { state: "stopped" as const };
        },
        status: async () => ({ state: "stopped" as const }),
        sendPolicy: async () => undefined,
      },
      bodyMarkers: {
        api: held.api,
        runtimeStripPathAvailable: false,
      },
    });
    expect(stopCalls).toEqual(["armed-session"]);
    expect(result).toEqual({ ok: true, state: "stopped" });
  });
});

describe("native start failure teardown (single reducer stop)", () => {
  it("response-body redirect install failure stops once", async () => {
    const held = chromeHeldInstaller();
    const baseUpdate = held.updateSessionRules.getMockImplementation();
    held.updateSessionRules.mockImplementation(
      async (payload: {
        removeRuleIds: number[];
        addRules: Array<{ id: number }>;
      }) => {
        const addsResponseBody = payload.addRules.some(
          (rule) => rule.id === RESPONSE_BODY_REDIRECT_ID_MIN,
        );
        if (addsResponseBody) {
          throw new Error("dnr-add-fail");
        }
        return baseUpdate?.(payload);
      },
    );
    const { app, nativeRuntime, stopCalls } = createTestApp({
      chromeApi: held.api,
      runtimeStripPathAvailable: false,
      stored: storedWithProject(responseBodyProjectWithHost()),
      noBeginSession: true,
    });
    nativeRuntime.start.mockImplementation(async () => ({
      state: "started" as const,
      proxy: {
        host: "127.0.0.1",
        port: 9,
        responseBodyToken: "ab".repeat(32),
      },
    }));
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
  });

  it("mock listener unavailable stops once", async () => {
    const { app, stopCalls } = createTestApp({
      stored: storedWithProject(mockRuleProject),
      noBeginSession: true,
    });
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
  });

  it("mock connect failure stops once", async () => {
    const held = chromeHeldInstaller();
    const { app, nativeRuntime, stopCalls } = createTestApp({
      chromeApi: held.api,
      runtimeStripPathAvailable: false,
      stored: storedWithProject(mockRuleProject),
      noBeginSession: true,
    });
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string }) => {
        if (envelope.type === "mock.connect") {
          throw new Error("mock-connect-boom");
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true, presetDigest: "digest" },
        };
      },
    );
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
  });

  it("mock token mismatch stops once", async () => {
    const held = chromeHeldInstaller();
    const { app, nativeRuntime, stopCalls } = createTestApp({
      chromeApi: held.api,
      runtimeStripPathAvailable: false,
      stored: storedWithProject(mockRuleProject),
      noBeginSession: true,
    });
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        if (envelope.type === "mock.connect") {
          return {
            protocol: "v1" as const,
            type: "mock.connect",
            metadata: { ok: true, mocks: [] },
          };
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    );
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
  });

  it("mock redirect install failure stops once", async () => {
    const held = chromeHeldInstaller();
    const baseUpdate = held.updateSessionRules.getMockImplementation();
    let mockConnectSeen = false;
    held.updateSessionRules.mockImplementation(
      async (payload: {
        removeRuleIds: number[];
        addRules: Array<{ id: number }>;
      }) => {
        const addsMock = payload.addRules.some(
          (rule) => rule.id >= MOCK_REDIRECT_ID_MIN,
        );
        if (addsMock) {
          throw new Error("mock-dnr-add-fail");
        }
        return baseUpdate?.(payload);
      },
    );
    const { app, nativeRuntime, stopCalls } = createTestApp({
      chromeApi: held.api,
      runtimeStripPathAvailable: false,
      stored: storedWithProject(mockRuleProject),
      noBeginSession: true,
    });
    nativeRuntime.send.mockImplementation(
      async (envelope: { type: string; metadata: Record<string, unknown> }) => {
        if (envelope.type === "runtime.project.set") {
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            metadata: { ok: true, presetDigest: "digest" },
          };
        }
        if (envelope.type === "mock.connect") {
          mockConnectSeen = true;
          return {
            protocol: "v1" as const,
            type: "mock.connect",
            metadata: {
              ok: true,
              mocks: [{ ruleId: "mock-1", token: "tok" }],
            },
          };
        }
        if (envelope.type === "runtime.check-directory") {
          return {
            protocol: "v1" as const,
            type: "runtime.check-directory",
            metadata: {
              ok: true,
              path: envelope.metadata.path,
            },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          metadata: { ok: true },
        };
      },
    );
    const result = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(result.ok).toBe(false);
    expect(mockConnectSeen).toBe(true);
    await vi.waitFor(() => expect(stopCalls).toHaveLength(1));
  });
});

describe("start single-flight (cross-attempt races)", () => {
  /**
   * Guard-mutation checks (expect vitest exit 1):
   * - ROGATIO_GUARD_MUTATION=single-flight … -t "start single-flight"
   * - ROGATIO_GUARD_MUTATION=cancel-checks … -t "startNativeSession writes no"
   */
  const tokenA = "aa".repeat(32);
  const tokenB = "bb".repeat(32);

  function latestResponseBodySubstitution(
    held: ReturnType<typeof chromeHeldInstaller>,
  ): string | undefined {
    let latest: string | undefined;
    for (const call of held.updateSessionRules.mock.calls) {
      const addRules =
        (
          call[0] as {
            addRules?: Array<{
              id: number;
              action?: { redirect?: { regexSubstitution?: string } };
            }>;
          }
        ).addRules ?? [];
      for (const rule of addRules) {
        if (rule.id !== RESPONSE_BODY_REDIRECT_ID_MIN) continue;
        const sub = rule.action?.redirect?.regexSubstitution;
        if (typeof sub === "string") latest = sub;
      }
    }
    return latest;
  }

  function latestMockRedirectValue(
    held: ReturnType<typeof chromeHeldInstaller>,
  ): string | undefined {
    let latest: string | undefined;
    for (const call of held.updateSessionRules.mock.calls) {
      const addRules =
        (
          call[0] as {
            addRules?: Array<{
              id: number;
              action?: {
                redirect?: { url?: string; regexSubstitution?: string };
              };
            }>;
          }
        ).addRules ?? [];
      for (const rule of addRules) {
        if (rule.id < MOCK_REDIRECT_ID_MIN) continue;
        const value =
          rule.action?.redirect?.url ??
          rule.action?.redirect?.regexSubstitution;
        if (typeof value === "string") latest = value;
      }
    }
    return latest;
  }

  it("(a) stalled start cannot let a later start install redirects until drain settles", async () => {
    const nativeSession = await import("../src/native-session.js");
    const baseStartNativeSession = nativeSession.startNativeSession;
    let startNativeSessionCalls = 0;
    const startNativeSessionSpy = vi.spyOn(nativeSession, "startNativeSession");
    startNativeSessionSpy.mockImplementation((options) => {
      startNativeSessionCalls += 1;
      return baseStartNativeSession(options);
    });
    try {
      const startGate = createDeferred<void>();
      const bNativeStartReached = createDeferred<void>();
      const releaseBNativeStart = createDeferred<void>();
      const aPostStartRedirectInstall = createDeferred<void>();
      const held = chromeHeldInstaller();
      let startInvocation = 0;
      let startGateOpen = false;
      const baseUpdate = held.updateSessionRules.getMockImplementation();
      held.updateSessionRules.mockImplementation(
        async (payload: {
          removeRuleIds: number[];
          addRules: Array<{
            id: number;
            action?: { redirect?: { regexSubstitution?: string } };
          }>;
        }) => {
          const result = await baseUpdate?.(payload);
          for (const rule of payload.addRules ?? []) {
            if (rule.id !== RESPONSE_BODY_REDIRECT_ID_MIN) continue;
            const sub = rule.action?.redirect?.regexSubstitution ?? "";
            if (sub.includes(tokenA) && startGateOpen) {
              aPostStartRedirectInstall.resolve();
            }
          }
          return result;
        },
      );
      const { app, nativeRuntime, phase } = createTestApp({
        chromeApi: held.api,
        runtimeStripPathAvailable: false,
        stored: storedWithProject(responseBodyProjectWithHost()),
        startGate,
      });
      nativeRuntime.start.mockImplementation(async () => {
        startInvocation += 1;
        if (startInvocation === 1) {
          await startGate.promise;
          return {
            state: "started" as const,
            proxy: {
              host: "127.0.0.1",
              port: 9,
              responseBodyToken: tokenA,
            },
          };
        }
        bNativeStartReached.resolve();
        await releaseBNativeStart.promise;
        return {
          state: "started" as const,
          proxy: {
            host: "127.0.0.1",
            port: 9,
            responseBodyToken: tokenB,
          },
        };
      });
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
      let bNativeStartSeen = false;
      void bNativeStartReached.promise.then(() => {
        bNativeStartSeen = true;
      });
      await expect
        .poll(
          async () => {
            await yieldToPump();
            return {
              bNativeStartSeen,
              tokenBInstalled:
                latestResponseBodySubstitution(held)?.includes(tokenB) === true,
              startCalls: nativeRuntime.start.mock.calls.length,
              startNativeSessionCalls,
            };
          },
          { timeout: 250, interval: 25 },
        )
        .toEqual({
          bNativeStartSeen: false,
          tokenBInstalled: false,
          startCalls: 1,
          startNativeSessionCalls: 1,
        });
      startGateOpen = true;
      startGate.resolve();
      await expect(startA).resolves.toMatchObject({ ok: false });
      await vi.waitFor(async () => {
        await yieldToPump();
        const raced = await Promise.race([
          aPostStartRedirectInstall.promise.then(() => "a-wrote" as const),
          Promise.resolve("ok" as const),
        ]);
        expect(raced).toBe("ok");
      });
      releaseBNativeStart.resolve();
      await startB;
      expect(await phase()).toBe("started");
      await vi.waitFor(async () => {
        await yieldToPump();
        const sub = latestResponseBodySubstitution(held);
        expect(sub).toContain(tokenB);
      });
      const sub = latestResponseBodySubstitution(held);
      expect(sub).toContain(tokenB);
      expect(sub).not.toContain(tokenA);
    } finally {
      startNativeSessionSpy.mockRestore();
    }
  });

  it("(b) stalled mock.connect cannot let a later start install mock redirects until drain settles", async () => {
    const nativeSession = await import("../src/native-session.js");
    const baseStartNativeSession = nativeSession.startNativeSession;
    let startNativeSessionCalls = 0;
    const startNativeSessionSpy = vi.spyOn(nativeSession, "startNativeSession");
    startNativeSessionSpy.mockImplementation((options) => {
      startNativeSessionCalls += 1;
      return baseStartNativeSession(options);
    });
    try {
      const mockConnectGate = createDeferred<void>();
      const bMockConnectReached = createDeferred<void>();
      const releaseBNativeStart = createDeferred<void>();
      const aPostStartMockRedirectInstall = createDeferred<void>();
      const held = chromeHeldInstaller();
      let connectInvocation = 0;
      let mockConnectGateOpen = false;
      const baseUpdate = held.updateSessionRules.getMockImplementation();
      held.updateSessionRules.mockImplementation(
        async (payload: {
          removeRuleIds: number[];
          addRules: Array<{
            id: number;
            action?: {
              redirect?: { url?: string; regexSubstitution?: string };
            };
          }>;
        }) => {
          const result = await baseUpdate?.(payload);
          for (const rule of payload.addRules ?? []) {
            if (rule.id < MOCK_REDIRECT_ID_MIN) continue;
            const value =
              rule.action?.redirect?.url ??
              rule.action?.redirect?.regexSubstitution ??
              "";
            if (value.includes("token-a") && mockConnectGateOpen) {
              aPostStartMockRedirectInstall.resolve();
            }
          }
          return result;
        },
      );
      const { app, nativeRuntime, phase } = createTestApp({
        chromeApi: held.api,
        runtimeStripPathAvailable: false,
        stored: storedWithProject(mockRuleProject),
        mockConnectGate,
      });
      nativeRuntime.send.mockImplementation(
        async (envelope: {
          type: string;
          metadata: Record<string, unknown>;
        }) => {
          if (envelope.type === "runtime.project.set") {
            return {
              protocol: "v1" as const,
              type: "runtime.project.set",
              metadata: { ok: true, presetDigest: "digest" },
            };
          }
          if (envelope.type === "mock.connect") {
            connectInvocation += 1;
            if (connectInvocation === 1) {
              await mockConnectGate.promise;
              return {
                protocol: "v1" as const,
                type: "mock.connect",
                metadata: {
                  ok: true,
                  mocks: [{ ruleId: "mock-1", token: "token-a" }],
                },
              };
            }
            bMockConnectReached.resolve();
            await releaseBNativeStart.promise;
            return {
              protocol: "v1" as const,
              type: "mock.connect",
              metadata: {
                ok: true,
                mocks: [{ ruleId: "mock-1", token: "token-b" }],
              },
            };
          }
          if (envelope.type === "runtime.check-directory") {
            return {
              protocol: "v1" as const,
              type: "runtime.check-directory",
              metadata: { ok: true, path: envelope.metadata.path },
            };
          }
          return {
            protocol: "v1" as const,
            type: envelope.type,
            metadata: { ok: true },
          };
        },
      );
      const startA = app.handle({
        version: 1,
        command: "start-native-runtime",
      });
      await vi.waitFor(() =>
        expect(nativeRuntime.send).toHaveBeenCalledWith(
          expect.objectContaining({ type: "mock.connect" }),
        ),
      );
      await app.handle({ version: 1, command: "stop-native-runtime" });
      await vi.waitFor(async () => expect(await phase()).toBe("stopped"));
      const startB = app.handle({
        version: 1,
        command: "start-native-runtime",
      });
      let bMockConnectSeen = false;
      void bMockConnectReached.promise.then(() => {
        bMockConnectSeen = true;
      });
      await expect
        .poll(
          async () => {
            await yieldToPump();
            return {
              bMockConnectSeen,
              tokenBInstalled:
                latestMockRedirectValue(held)?.includes("token-b") === true,
              startNativeSessionCalls,
            };
          },
          { timeout: 250, interval: 25 },
        )
        .toEqual({
          bMockConnectSeen: false,
          tokenBInstalled: false,
          startNativeSessionCalls: 1,
        });
      mockConnectGateOpen = true;
      mockConnectGate.resolve();
      await expect(startA).resolves.toMatchObject({ ok: false });
      await vi.waitFor(async () => {
        await yieldToPump();
        const raced = await Promise.race([
          aPostStartMockRedirectInstall.promise.then(() => "a-wrote" as const),
          Promise.resolve("ok" as const),
        ]);
        expect(raced).toBe("ok");
      });
      releaseBNativeStart.resolve();
      await startB;
      expect(await phase()).toBe("started");
      await vi.waitFor(async () => {
        await yieldToPump();
        const value = latestMockRedirectValue(held);
        expect(value).toContain("token-b");
      });
      const value = latestMockRedirectValue(held);
      expect(value).toContain("token-b");
      expect(value).not.toContain("token-a");
    } finally {
      startNativeSessionSpy.mockRestore();
    }
  });

  it("(c) startNativeSession writes no response-body rule when cancelled after nativeRuntime.start returns", async () => {
    const { startNativeSession } = await import("../src/native-session.js");
    const startGate = createDeferred<void>();
    const startReturned = createDeferred<void>();
    const startInvoked = createDeferred<void>();
    const held = chromeHeldInstaller();
    let cancelled = false;
    const startPromise = startNativeSession({
      extensionId: "ext-test",
      sessionId: "cancel-after-start-session",
      isCancelled: () => cancelled,
      getProject: async () => ({
        data: responseBodyProjectWithHost(),
        enabledGroupIds: ["g1"],
      }),
      bodyMarkers: {
        api: held.api,
        runtimeStripPathAvailable: false,
      },
      nativeRuntime: {
        beginSession: async () => ({ ok: true as const }),
        send: async (envelope: {
          type: string;
          metadata?: Record<string, unknown>;
        }) => {
          if (envelope.type === "runtime.project.set") {
            return {
              protocol: "v1" as const,
              type: "runtime.project.set",
              metadata: { ok: true, presetDigest: "digest" },
            };
          }
          if (envelope.type === "runtime.check-directory") {
            return {
              protocol: "v1" as const,
              type: "runtime.check-directory",
              metadata: { ok: true, path: envelope.metadata?.path ?? "/tmp" },
            };
          }
          return {
            protocol: "v1" as const,
            type: envelope.type,
            metadata: { ok: true },
          };
        },
        sendPolicy: async () => undefined,
        start: async () => {
          startInvoked.resolve();
          await startGate.promise;
          startReturned.resolve();
          return {
            state: "started" as const,
            proxy: {
              host: "127.0.0.1",
              port: 9,
              responseBodyToken: tokenA,
            },
          };
        },
        stop: async () => ({ state: "stopped" as const }),
        status: async () => ({ state: "stopped" as const }),
      } as never,
    });
    await startInvoked.promise;
    cancelled = true;
    startGate.resolve();
    await startReturned.promise;
    const result = await startPromise;
    expect(result.ok).toBe(false);
    const responseBodyAdds = held.updateSessionRules.mock.calls.filter((call) =>
      (call[0] as { addRules: Array<{ id: number }> }).addRules?.some(
        (rule) => rule.id === RESPONSE_BODY_REDIRECT_ID_MIN,
      ),
    );
    expect(responseBodyAdds).toHaveLength(0);
    const sub = latestResponseBodySubstitution(held);
    expect(sub === undefined || !sub.includes(tokenA)).toBe(true);
  });
});
