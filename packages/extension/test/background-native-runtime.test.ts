import { beforeEach, describe, expect, it, vi } from "vitest";

type PortListener = (message: unknown) => void;

class FakePort {
  readonly postMessage = vi.fn((message: unknown) => {
    const envelope = message as {
      type?: string;
      requestId?: string;
      metadata?: Record<string, unknown>;
    };
    if (envelope.type === "runtime.stop") {
      if (this.stopThrows) throw new Error("post failed");
      queueMicrotask(() => {
        this.onMessageListener?.({
          type: "runtime.stop",
          requestId: envelope.requestId,
          metadata: this.stopMetadata,
        });
      });
      return;
    }
    queueMicrotask(() => {
      this.onMessageListener?.({
        type: envelope.type,
        requestId: envelope.requestId,
        metadata: { ok: true },
      });
    });
  });
  disconnect = vi.fn();
  onMessage = {
    addListener: (listener: PortListener) => {
      this.onMessageListener = listener;
    },
  };
  onDisconnect = { addListener: vi.fn() };
  stopThrows = false;
  stopMetadata: Record<string, unknown> = { ok: true };
  private onMessageListener: PortListener | undefined;
}

describe("createNativeRuntimeAdapter", () => {
  let port: FakePort;

  beforeEach(() => {
    port = new FakePort();
    vi.stubGlobal("chrome", {
      runtime: {
        id: "test-extension",
        connectNative: vi.fn(() => port),
        sendMessage: vi.fn(),
        onMessage: { addListener: vi.fn() },
        lastError: null,
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      action: {
        setBadgeText: vi.fn(async () => undefined),
        setBadgeBackgroundColor: vi.fn(async () => undefined),
      },
      declarativeNetRequest: {
        getSessionRules: vi.fn(async () => []),
        updateSessionRules: vi.fn(async () => undefined),
        onRuleMatchedDebug: {
          addListener: vi.fn(),
        },
      },
      scripting: {
        executeScript: vi.fn(async () => []),
      },
      proxy: {
        settings: {
          get: vi.fn(
            (
              _details: unknown,
              callback: (value: {
                value: Record<string, unknown>;
                levelOfControl: string;
              }) => void,
            ) => {
              callback({
                value: {},
                levelOfControl: "controllable_by_this_extension",
              });
            },
          ),
          set: vi.fn((_details: unknown, callback?: () => void) =>
            callback?.(),
          ),
          clear: vi.fn((_details: unknown, callback?: () => void) =>
            callback?.(),
          ),
        },
      },
    });
  });

  async function loadAdapter() {
    vi.resetModules();
    const { createNativeRuntimeAdapter } = await import("../src/background.js");
    return createNativeRuntimeAdapter();
  }

  async function warmPort(
    adapter: Awaited<ReturnType<typeof loadAdapter>>,
  ): Promise<void> {
    await adapter.send({
      protocol: "v1",
      type: "runtime.status",
      timestamp: 1,
      metadata: {},
    });
  }

  it("runtime.stop throw keeps the port and does not disconnect", async () => {
    const adapter = await loadAdapter();
    await warmPort(adapter);
    await adapter.beginSession("session-a");
    port.stopThrows = true;
    const result = await adapter.stop("session-a");
    expect(result.state).toBe("stop-failed");
    expect(adapter.lastConnectError()).toBe("post failed");
    expect(port.disconnect).toHaveBeenCalledTimes(0);
    expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
  });

  it("retry after runtime.stop throw sends runtime.stop again and then disconnects", async () => {
    const adapter = await loadAdapter();
    await warmPort(adapter);
    await adapter.beginSession("session-a");
    port.stopThrows = true;
    await adapter.stop("session-a");
    port.stopThrows = false;
    const second = await adapter.stop("session-a");
    expect(
      port.postMessage.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "runtime.stop",
      ),
    ).toHaveLength(2);
    expect(second.state).toBe("stopped");
    expect(port.disconnect).toHaveBeenCalledTimes(1);
  });

  it("runtime.stop ok false is stop-failed and retry still sends", async () => {
    const adapter = await loadAdapter();
    await warmPort(adapter);
    await adapter.beginSession("session-a");
    port.stopMetadata = { ok: false, error: "runtime.stop-rejected" };
    const first = await adapter.stop("session-a");
    expect(first.state).toBe("stop-failed");
    expect(adapter.lastConnectError()).toBe("runtime.stop-rejected");
    expect(port.disconnect).toHaveBeenCalledTimes(0);
    port.stopMetadata = { ok: true };
    const second = await adapter.stop("session-a");
    expect(
      port.postMessage.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "runtime.stop",
      ),
    ).toHaveLength(2);
    expect(second.state).toBe("stopped");
  });

  it("stop for a session id that is not armed does not post runtime.stop", async () => {
    const adapter = await loadAdapter();
    await warmPort(adapter);
    await adapter.beginSession("session-b");
    await adapter.stop("session-a");
    expect(
      port.postMessage.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "runtime.stop",
      ),
    ).toHaveLength(0);
    await adapter.stop("session-b");
    expect(
      port.postMessage.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "runtime.stop",
      ),
    ).toHaveLength(1);
  });

  it("stop for the armed id clears the arm when the port is already gone", async () => {
    const adapter = await loadAdapter();
    await adapter.beginSession("session-a");
    const result = await adapter.stop("session-a");
    expect(result.state).toBe("stopped");
    const armed = await adapter.beginSession("session-b");
    expect(armed.ok).toBe(true);
  });

  it("beginSession does not replace a different armed id", async () => {
    const adapter = await loadAdapter();
    await warmPort(adapter);
    const first = await adapter.beginSession("session-b");
    const second = await adapter.beginSession("session-a");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(
      port.postMessage.mock.calls.filter(
        (call) => (call[0] as { type?: string }).type === "runtime.project.set",
      ),
    ).toHaveLength(0);
  });
});
