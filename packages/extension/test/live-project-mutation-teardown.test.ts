import type { RogatioOperation } from "@rogatio/compiler";
import { describe, expect, it, vi } from "vitest";
import { createExtensionApplication } from "../src/service-worker.js";

const steerProject = {
  version: 2,
  name: "Steer project",
  groups: [
    {
      id: "group-body",
      name: "Body group",
      rules: [
        {
          id: "rule-replace",
          name: "Replace body",
          source: {
            key: "url",
            operator: "regex",
            value: "^http://steered\\.example/api$",
          },
          resourceTypes: ["xmlhttprequest"],
          priority: 50,
          method: "POST",
          type: "request-body",
          requestBody: { mode: "replace", body: "{}" },
        },
      ],
    },
  ],
};

function createTestApp(
  nativeRuntime: NonNullable<
    Parameters<typeof createExtensionApplication>[0]["nativeRuntime"]
  >,
) {
  let stored: unknown;
  let installedOps: readonly RogatioOperation[] = [];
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
      current: async () => installedOps,
      install: async (operations: readonly RogatioOperation[]) => {
        installedOps = [...operations];
        return { ok: true as const };
      },
    },
    nativeRuntime,
    extensionId: "test-extension-id",
    generateId: () => "steer-project-id",
    now: () => 1,
  });
  return { app, getStored: () => stored };
}

describe("active project mutations tear down live native sessions", () => {
  it("stops the runtime when re-importing the active project by name", async () => {
    const nativeRuntime = {
      start: vi.fn(async () => ({ state: "started" as const })),
      stop: vi.fn(async () => ({ state: "stopped" as const })),
      status: vi.fn(async () => ({ state: "stopped" as const })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => ({
        protocol: "v1" as const,
        type: envelope.type,
        timestamp: Date.now(),
        metadata: { ok: true, presetDigest: "sha256:x" },
      })),
    };
    const { app } = createTestApp(nativeRuntime);

    await app.handle({
      version: 1,
      command: "create-project",
      data: steerProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: true,
    });
    const started = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(started.ok).toBe(true);
    nativeRuntime.stop.mockClear();

    const reimport = await app.handle({
      version: 1,
      command: "import-project",
      data: {
        ...steerProject,
        groups: [
          {
            ...steerProject.groups[0],
            rules: [
              {
                ...steerProject.groups[0].rules[0],
                priority: 51,
              },
            ],
          },
        ],
      },
    });
    expect(reimport.ok).toBe(true);
    expect(nativeRuntime.stop).toHaveBeenCalled();

    const status = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    expect(status).toMatchObject({
      ok: true,
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
  });

  it("aborts a start when enablement changes during nativeRuntime.start", async () => {
    let releaseStart: (() => void) | undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const nativeRuntime = {
      start: vi.fn(async () => {
        await startGate;
        return { state: "started" as const };
      }),
      stop: vi.fn(async () => ({ state: "stopped" as const })),
      status: vi.fn(async () => ({ state: "stopped" as const })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => ({
        protocol: "v1" as const,
        type: envelope.type,
        timestamp: Date.now(),
        metadata: { ok: true, presetDigest: "sha256:x" },
      })),
    };
    const { app } = createTestApp(nativeRuntime);

    await app.handle({
      version: 1,
      command: "create-project",
      data: steerProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: true,
    });

    const startPromise = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => expect(nativeRuntime.start).toHaveBeenCalled());

    const toggled = await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: false,
    });
    expect(toggled.ok).toBe(true);
    releaseStart?.();

    const started = await startPromise;
    expect(started.ok).toBe(true);
    expect(started).toMatchObject({
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    expect(nativeRuntime.stop).toHaveBeenCalled();
  });

  it("keeps stop-failed and retries teardown on the next active-project mutation", async () => {
    const nativeRuntime = {
      start: vi.fn(async () => ({ state: "started" as const })),
      stop: vi.fn(async () => ({ state: "stop-failed" as const })),
      status: vi.fn(async () => ({ state: "stop-failed" as const })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => ({
        protocol: "v1" as const,
        type: envelope.type,
        timestamp: Date.now(),
        metadata: { ok: true, presetDigest: "sha256:x" },
      })),
    };
    const { app } = createTestApp(nativeRuntime);

    await app.handle({
      version: 1,
      command: "create-project",
      data: steerProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: true,
    });
    await app.handle({ version: 1, command: "start-native-runtime" });
    nativeRuntime.stop.mockClear();

    const toggled = await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: false,
    });
    expect(toggled.ok).toBe(true);
    expect(nativeRuntime.stop).toHaveBeenCalledTimes(1);

    const status = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    expect(status).toMatchObject({
      ok: true,
      value: { nativeRuntimeState: { phase: "stop-failed" } },
    });
    expect(nativeRuntime.stop).toHaveBeenCalledTimes(1);

    nativeRuntime.stop.mockClear();
    const saved = await app.handle({
      version: 1,
      command: "save-project",
      projectId: "steer-project-id",
      expectedRevision: 3,
      data: steerProject,
    });
    expect(saved.ok).toBe(true);
    expect(nativeRuntime.stop).toHaveBeenCalledTimes(1);
  });

  it("stops an in-flight start when stop-native-runtime runs during nativeRuntime.start", async () => {
    let releaseStart: (() => void) | undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let pacCleared = false;
    const nativeRuntime = {
      start: vi.fn(async () => {
        await startGate;
        return {
          state: "started" as const,
          proxy: { host: "127.0.0.1", port: 9 },
        };
      }),
      stop: vi.fn(async () => {
        pacCleared = true;
        return { state: "stopped" as const };
      }),
      status: vi.fn(async () => ({ state: "stopped" as const })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => ({
        protocol: "v1" as const,
        type: envelope.type,
        timestamp: Date.now(),
        metadata: { ok: true, presetDigest: "sha256:x" },
      })),
    };
    const { app } = createTestApp(nativeRuntime);

    await app.handle({
      version: 1,
      command: "create-project",
      data: steerProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: true,
    });

    const startPromise = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => expect(nativeRuntime.start).toHaveBeenCalled());

    const stopped = await app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    expect(stopped.ok).toBe(true);
    releaseStart?.();

    const started = await startPromise;
    expect(started.ok).toBe(true);
    expect(started).toMatchObject({
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    expect(pacCleared).toBe(true);
    expect(nativeRuntime.stop).toHaveBeenCalled();
  });

  it("lands in stop-failed when start cleanup cannot stop the native runtime", async () => {
    let stopCalls = 0;
    const nativeRuntime = {
      start: vi.fn(async () => ({
        state: "started" as const,
        proxy: { host: "127.0.0.1", port: 9 },
      })),
      stop: vi.fn(async () => {
        stopCalls += 1;
        return { state: "stop-failed" as const };
      }),
      status: vi.fn(async () => ({ state: "stop-failed" as const })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => {
        if (envelope.type === "mock.connect") {
          throw new Error("mock-connect-failed");
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          timestamp: Date.now(),
          metadata: { ok: true, presetDigest: "sha256:x" },
        };
      }),
    };
    let stored: unknown;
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
      nativeRuntime,
      extensionId: "test-extension-id",
      chromeApi: {
        storage: {
          local: { get: async () => ({}), set: async () => undefined },
        },
        declarativeNetRequest: {
          getSessionRules: async () => [],
          updateSessionRules: async () => undefined,
        },
      } as never,
      generateId: () => "mock-project",
      now: () => 1,
    });

    const mockProject = {
      version: 2,
      name: "Mock project",
      groups: [
        {
          id: "group-mock",
          name: "Mock group",
          rules: [
            {
              id: "rule-mock",
              name: "Mock",
              source: {
                key: "url",
                operator: "regex",
                value: "^https://example\\.com/",
              },
              resourceTypes: ["main_frame"],
              priority: 1,
              type: "mock",
              mock: { status: 200, body: "ok" },
            },
          ],
        },
      ],
    };
    await app.handle({
      version: 1,
      command: "create-project",
      data: mockProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "mock-project",
      groupId: "group-mock",
      enabled: true,
    });

    const started = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(started.ok).toBe(false);
    expect(stopCalls).toBeGreaterThan(0);
    const status = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    expect(status).toMatchObject({
      ok: true,
      value: { nativeRuntimeState: { phase: "stop-failed" } },
    });
  });

  it("refuses start from stop-failed until teardown succeeds", async () => {
    const nativeRuntime = {
      start: vi.fn(async () => ({ state: "started" as const })),
      stop: vi.fn(async () => ({ state: "stopped" as const })),
      status: vi.fn(async () => ({ state: "stop-failed" as const })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => ({
        protocol: "v1" as const,
        type: envelope.type,
        timestamp: Date.now(),
        metadata: { ok: true, presetDigest: "sha256:x" },
      })),
    };
    const { app } = createTestApp(nativeRuntime);

    await app.handle({
      version: 1,
      command: "create-project",
      data: steerProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: true,
    });
    await app.handle({ version: 1, command: "start-native-runtime" });
    vi.mocked(nativeRuntime.stop).mockImplementation(async () => ({
      state: "stop-failed",
    }));
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "steer-project-id",
      groupId: "group-body",
      enabled: false,
    });

    const blocked = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(blocked.ok).toBe(false);

    vi.mocked(nativeRuntime.stop).mockImplementation(async () => ({
      state: "stopped",
    }));
    const retry = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(retry.ok).toBe(true);
    expect(retry).toMatchObject({
      value: { nativeRuntimeState: { phase: "started" } },
    });
  });
});
