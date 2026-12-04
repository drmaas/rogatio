import type { RogatioOperation } from "@rogatio/compiler";
import { describe, expect, it, vi } from "vitest";
import * as nativeSession from "../src/native-session.js";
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

function createTestApp(
  nativeRuntime: NonNullable<
    Parameters<typeof createExtensionApplication>[0]["nativeRuntime"]
  >,
  options?: {
    readonly chromeApi?: NonNullable<
      Parameters<typeof createExtensionApplication>[0]["chromeApi"]
    >;
    readonly storage?: Parameters<
      typeof createExtensionApplication
    >[0]["storage"];
  },
) {
  let stored: unknown;
  let installedOps: readonly RogatioOperation[] = [];
  const storage =
    options?.storage ??
    ({
      read: async () => stored,
      compareAndSwap: async (previous: unknown, next: unknown) => {
        if (stored !== previous) return false;
        stored = next;
        return true;
      },
    } as const);
  const app = createExtensionApplication({
    storage,
    installer: {
      current: async () => installedOps,
      install: async (operations: readonly RogatioOperation[]) => {
        installedOps = [...operations];
        return { ok: true as const };
      },
    },
    nativeRuntime,
    extensionId: "test-extension-id",
    chromeApi: options?.chromeApi,
    generateId: () => "steer-project-id",
    now: () => 1,
  });
  return { app, getStored: () => stored };
}

describe("native start lifecycle", () => {
  it("rejects a second start while the first is in flight and stale finalize stops the host", async () => {
    let releaseFirstStart: (() => void) | undefined;
    const firstStartGate = new Promise<void>((resolve) => {
      releaseFirstStart = resolve;
    });
    const nativeRuntime = {
      start: vi.fn(async () => {
        await firstStartGate;
        return {
          state: "started" as const,
          proxy: { host: "127.0.0.1", port: 9 },
        };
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

    const first = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() =>
      expect(nativeRuntime.start).toHaveBeenCalledTimes(1),
    );
    const second = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    const rejected = await second;
    expect(rejected.ok).toBe(false);

    await app.handle({ version: 1, command: "stop-native-runtime" });
    releaseFirstStart?.();
    const firstResult = await first;
    expect(firstResult.ok).toBe(true);
    expect(firstResult).toMatchObject({
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    expect(nativeRuntime.stop.mock.calls.length).toBeGreaterThanOrEqual(1);
    const status = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    expect(status).toMatchObject({
      ok: true,
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    const hostStatus = await nativeRuntime.status();
    expect(hostStatus.state).toBe("stopped");
  });

  it("does not apply a stale start failure after stop invalidates the generation", async () => {
    let releaseStart: (() => void) | undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const nativeRuntime = {
      start: vi.fn(async () => {
        await startGate;
        return {
          state: "started" as const,
          proxy: { host: "127.0.0.1", port: 9 },
        };
      }),
      stop: vi.fn(async () => ({ state: "stopped" as const })),
      status: vi.fn(async () => ({ state: "stopped" as const })),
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
    const chromeApi = {
      storage: {
        local: { get: async () => ({}), set: async () => undefined },
      },
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async () => undefined,
      },
    } as never;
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
      chromeApi,
      generateId: () => "mock-project",
      now: () => 1,
    });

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

    const startPromise = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => expect(nativeRuntime.start).toHaveBeenCalled());
    await app.handle({ version: 1, command: "stop-native-runtime" });
    releaseStart?.();
    const started = await startPromise;
    expect(started.ok).toBe(true);
    expect(started).toMatchObject({
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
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

  it("tears down after throw once nativeRuntime.start succeeded", async () => {
    const nativeRuntime = {
      start: vi.fn(async () => ({
        state: "started" as const,
        proxy: { host: "127.0.0.1", port: 9 },
      })),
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
    const startSpy = vi
      .spyOn(nativeSession, "startNativeSession")
      .mockImplementation(async (options) => {
        await options.nativeRuntime.start({
          sessionId: "sess",
          policyDigest: "digest",
          extensionId: options.extensionId,
          pacRoutes: [],
          contentListener: false,
          targetPolicy: { publicAllowed: true, localOrigins: [] },
        });
        throw new Error("response-body-redirect-clear-failed");
      });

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
    startSpy.mockRestore();
    expect(started.ok).toBe(true);
    expect(started).toMatchObject({
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    expect(nativeRuntime.stop).toHaveBeenCalled();
  });

  it("does not end started when save commits while start-native-runtime holds the lifecycle mutex", async () => {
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

    const savePromise = app.handle({
      version: 1,
      command: "save-project",
      projectId: "steer-project-id",
      expectedRevision: 2,
      data: {
        ...steerProject,
        groups: [
          {
            ...steerProject.groups[0],
            rules: [
              {
                ...steerProject.groups[0].rules[0],
                priority: 99,
              },
            ],
          },
        ],
      },
    });
    let saveResolved = false;
    void savePromise.then(() => {
      saveResolved = true;
    });
    await Promise.resolve();
    expect(saveResolved).toBe(false);

    releaseStart?.();
    const [started, saved] = await Promise.all([startPromise, savePromise]);
    expect(saved.ok).toBe(true);
    expect(started.ok).toBe(true);
    const status = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    expect(status).toMatchObject({
      ok: true,
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    expect(nativeRuntime.stop.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});
