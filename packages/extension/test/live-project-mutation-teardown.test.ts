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
});
