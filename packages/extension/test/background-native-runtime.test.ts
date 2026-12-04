import { describe, expect, it, vi } from "vitest";

describe("background native runtime adapter", () => {
  it("returns stop-failed when runtime.stop send fails", async () => {
    type Listener = (message: {
      protocol: "v1";
      type: string;
      timestamp: number;
      metadata: Record<string, unknown>;
      requestId?: string;
    }) => void;
    const port = {
      postMessage: vi.fn((message: { type?: string; requestId?: string }) => {
        const requestId = message.requestId;
        if (requestId === undefined) return;
        queueMicrotask(() => {
          port._listener?.({
            protocol: "v1",
            type: message.type ?? "",
            timestamp: 1,
            metadata:
              message.type === "runtime.start"
                ? {
                    ok: true,
                    interception: { active: true, reasons: [] },
                    proxy: { host: "127.0.0.1", port: 9 },
                  }
                : { ok: true },
            requestId,
          });
        });
      }),
      onMessage: {
        addListener: vi.fn((listener: Listener) => {
          port._listener = listener;
        }),
      },
      onDisconnect: { addListener: vi.fn() },
      _listener: undefined as Listener | undefined,
    };
    vi.stubGlobal("chrome", {
      runtime: {
        id: "test-ext",
        connectNative: vi.fn(() => port),
        onMessage: { addListener: vi.fn() },
        lastError: undefined,
      },
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async () => undefined,
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => undefined,
        },
      },
    });
    vi.resetModules();
    const { createNativeRuntimeAdapter } = await import("../src/background.js");

    const adapter = createNativeRuntimeAdapter();
    await adapter.start({
      sessionId: "sess",
      policyDigest: "digest",
      extensionId: "test-ext",
      pacRoutes: ["http://example.com/"],
      contentListener: true,
      targetPolicy: { publicAllowed: true, localOrigins: [] },
    });

    vi.mocked(port.postMessage).mockImplementation(
      (message: { type?: string }) => {
        if (message.type === "runtime.stop") {
          throw new Error("send failed");
        }
      },
    );

    const stopped = await adapter.stop();
    expect(stopped.state).toBe("stop-failed");
    vi.unstubAllGlobals();
    vi.resetModules();
  });
});
