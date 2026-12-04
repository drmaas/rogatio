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

describe("native lifecycle serialization", () => {
  it("runs stop-native-runtime behind an in-flight start prep without leaving the session started", async () => {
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
      generateId: () => "steer-project-id",
      now: () => 1,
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

    const startPromise = app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    await vi.waitFor(() => expect(nativeRuntime.start).toHaveBeenCalled());

    const stopPromise = app.handle({
      version: 1,
      command: "stop-native-runtime",
    });
    await vi.waitFor(() => expect(nativeRuntime.stop).toHaveBeenCalled());
    releaseStart?.();

    const [started, stopped] = await Promise.all([startPromise, stopPromise]);
    expect(stopped.ok).toBe(true);
    expect(started.ok).toBe(true);
    expect(started).toMatchObject({
      value: { nativeRuntimeState: { phase: "stopped" } },
    });
    await app.whenNativeLifecycleIdle();
  });
});
