import type { NativeRuntimePhase } from "@rogatio/browser-core";
import {
  type ChromePort,
  createProxyAdapter,
  createStorageAdapter,
  setBadge,
} from "./chrome.js";
import { createDnrInstaller } from "./dnr.js";
import { isNativeHostOriginForbiddenMessage } from "./extension-id.js";
import {
  handleMatchHistoryMessage,
  registerMatchHistory,
} from "./match-history.js";
import { registerMatchLogListener } from "./match-listener.js";
import { removeMockRedirects } from "./mock-redirect.js";
import type {
  NativeEnvelope,
  NativeEnvelopeInput,
  NativeRuntimeConfig,
} from "./native-session.js";
import { createExtensionApplication } from "./service-worker.js";

const NATIVE_HOST_NAME = "com.rogatio.runtime";
const api = chrome;

/**
 * Raised when the native-messaging host manifest is not registered with
 * Chrome. Chrome throws synchronously from `connectNative` when the host was
 * never installed on this profile, which callers must not confuse with a
 * storage or platform failure.
 */
class NativeHostMissingError extends Error {
  constructor() {
    super("extension.native-host-missing");
    this.name = "NativeHostMissingError";
  }
}

function isNativeHostMissingError(error: unknown): boolean {
  return error instanceof NativeHostMissingError;
}

export type NativeRuntimeStopPhase =
  | NativeRuntimePhase
  | "unsupported"
  | "stop-failed";

export interface NativeRuntimeAdapter {
  start(config: NativeRuntimeConfig): Promise<{
    state: NativeRuntimePhase | "unsupported";
    message?: string;
    proxy?: {
      readonly host: string;
      readonly port: number;
      readonly responseBodyToken?: string;
    };
  }>;
  beginSession(sessionId: string): Promise<{ readonly ok: boolean }>;
  stop(sessionId: string): Promise<{ state: NativeRuntimeStopPhase }>;
  status(): Promise<{ state: NativeRuntimePhase | "unsupported" }>;
  sendPolicy(frames: Uint8Array[]): Promise<void>;
  send(
    envelope: NativeEnvelopeInput,
    timeoutMs?: number,
  ): Promise<NativeEnvelope>;
  lastConnectError(): string | null;
}

/**
 * Production native-messaging adapter. Chrome launches the consolidated native
 * host (`rogatio runtime host <path>`) via `connectNative`; the host's stdio
 * frame loop reads envelopes and returns response envelopes (spec REQ-001).
 * Control-plane methods (`start`/`stop`/`status`/`sendPolicy`) are thin shims;
 * the host is running once connected and receives lifecycle envelopes directly.
 */
export function createNativeRuntimeAdapter(): NativeRuntimeAdapter {
  let port: ChromePort | null = null;
  let connected = false;
  let counter = 0;
  let lastConnectError: string | null = null;
  let pacInstalled = false;
  let armedSessionId: string | null = null;
  const pending = new Map<string, (envelope: NativeEnvelope) => void>();
  const rejected = new Map<string, (reason: Error) => void>();
  const proxy = createProxyAdapter(api);

  function rememberConnectError(error: unknown): Error {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string" && error.length > 0
          ? error
          : "Native messaging host disconnected before responding.";
    lastConnectError = message;
    return new Error(message);
  }

  function replyToHost(envelope: NativeEnvelopeInput & { requestId: string }) {
    if (!port) return;
    try {
      port.postMessage(envelope);
    } catch (error) {
      console.log("[rogatio] replyToHost failed:", error);
    }
  }

  async function handleHostRequest(message: NativeEnvelope): Promise<void> {
    const requestId = message.requestId;
    if (requestId === undefined) return;
    try {
      if (message.type === "runtime.pac.install") {
        const script =
          typeof message.metadata.script === "string"
            ? message.metadata.script
            : "";
        await proxy.installPac(script);
        pacInstalled = true;
        replyToHost({
          protocol: "v1",
          type: "runtime.pac.install",
          requestId,
          timestamp: Date.now(),
          metadata: { ok: true },
        });
        return;
      }
      if (message.type === "runtime.pac.remove") {
        await proxy.clearPac();
        pacInstalled = false;
        replyToHost({
          protocol: "v1",
          type: "runtime.pac.remove",
          requestId,
          timestamp: Date.now(),
          metadata: { ok: true },
        });
        return;
      }
      replyToHost({
        protocol: "v1",
        type: message.type,
        requestId,
        timestamp: Date.now(),
        metadata: { ok: false, error: "runtime.request-malformed" },
      });
    } catch (error) {
      const code =
        error instanceof Error ? error.message : "pac-install-failed";
      replyToHost({
        protocol: "v1",
        type: message.type,
        requestId,
        timestamp: Date.now(),
        metadata: { ok: false, error: code },
      });
    }
  }

  function ensurePort(): ChromePort {
    if (port) {
      console.log("[rogatio] ensurePort: reusing existing port");
      return port;
    }
    const connect = api.runtime.connectNative;
    if (!connect) throw new NativeHostMissingError();
    let next: ChromePort;
    try {
      console.log("[rogatio] ensurePort: connecting to", NATIVE_HOST_NAME);
      next = connect(NATIVE_HOST_NAME);
      lastConnectError = null;
      console.log("[rogatio] ensurePort: connected successfully");
    } catch (error) {
      console.log("[rogatio] ensurePort: connectNative FAILED:", error);
      const wrapped = rememberConnectError(error);
      if (isNativeHostOriginForbiddenMessage(wrapped.message)) {
        throw new Error("extension.native-host-origin-forbidden");
      }
      throw new NativeHostMissingError();
    }
    next.onMessage.addListener((message: unknown) => {
      const envelope = message as {
        requestId?: unknown;
        type?: string;
        metadata?: Record<string, unknown>;
        protocol?: string;
        timestamp?: number;
      };
      console.log(
        "[rogatio] onMessage:",
        envelope.type,
        "requestId:",
        envelope.requestId,
      );
      const requestId =
        envelope.requestId !== undefined
          ? String(envelope.requestId)
          : undefined;
      if (requestId?.startsWith("host-")) {
        void handleHostRequest(message as NativeEnvelope);
        return;
      }
      if (requestId !== undefined) {
        const resolve = pending.get(requestId);
        const reject = rejected.get(requestId);
        pending.delete(requestId);
        rejected.delete(requestId);
        if (resolve) resolve(message as NativeEnvelope);
        else if (reject) reject(new Error("unexpected response"));
        else
          console.log("[rogatio] onMessage: no pending request for", requestId);
      }
    });
    next.onDisconnect.addListener(() => {
      const disconnectError = rememberConnectError(
        api.runtime.lastError?.message ??
          "Native messaging host disconnected before responding.",
      );
      console.log("[rogatio] port disconnected:", disconnectError.message);
      connected = false;
      port = null;
      armedSessionId = null;
      if (pacInstalled) {
        void proxy.clearPac().catch(() => undefined);
        pacInstalled = false;
      }
      void removeMockRedirects(api);
      for (const reject of rejected.values()) reject(disconnectError);
      pending.clear();
      rejected.clear();
    });
    connected = true;
    port = next;
    return next;
  }

  function send(
    envelope: NativeEnvelopeInput,
    timeoutMs = 10_000,
  ): Promise<NativeEnvelope> {
    console.log(
      "[rogatio] send:",
      envelope.type,
      "requestId:",
      envelope.requestId,
    );
    const active = ensurePort();
    const requestId = String(++counter);
    const full = { ...envelope, requestId } as NativeEnvelopeInput & {
      requestId: string;
    };
    return new Promise<NativeEnvelope>((resolve, reject) => {
      pending.set(requestId, resolve);
      rejected.set(requestId, reject);
      try {
        active.postMessage(full);
      } catch (error) {
        const postError = rememberConnectError(error);
        pending.delete(requestId);
        rejected.delete(requestId);
        reject(postError);
        return;
      }
      setTimeout(() => {
        if (pending.has(requestId)) {
          console.log("[rogatio] send timeout for", envelope.type);
          pending.delete(requestId);
          rejected.delete(requestId);
          reject(
            rememberConnectError(
              "Native messaging host timed out before responding.",
            ),
          );
        }
      }, timeoutMs);
    });
  }

  return {
    async start(config: NativeRuntimeConfig): Promise<{
      state: NativeRuntimePhase | "unsupported";
      message?: string;
      proxy?: {
        readonly host: string;
        readonly port: number;
        readonly responseBodyToken?: string;
      };
    }> {
      try {
        console.log("[rogatio] background.start: ensurePort + runtime.start");
        const response = await send({
          protocol: "v1",
          type: "runtime.start",
          timestamp: Date.now(),
          metadata: {
            sessionId: config.sessionId,
            policyDigest: config.policyDigest,
            extensionId: config.extensionId,
            pacRoutes: [...config.pacRoutes],
            contentListener: config.contentListener,
            targetPolicy: {
              publicAllowed: config.targetPolicy.publicAllowed,
              localOrigins: [...config.targetPolicy.localOrigins],
            },
          },
        });
        const interception = response.metadata.interception as
          | { active?: boolean; reasons?: string[] }
          | undefined;
        const needsRoute =
          config.pacRoutes.length > 0 || config.contentListener;
        const active = interception?.active === true;
        if (needsRoute && !active) {
          const reasons = Array.isArray(interception?.reasons)
            ? interception.reasons.join(",")
            : "interception-inactive";
          console.log(
            "[rogatio] background.start interception failed:",
            reasons,
          );
          return {
            state: "unsupported",
            message: reasons || "interception-inactive",
          };
        }
        if (response.metadata.ok === false && needsRoute) {
          return {
            state: "failed",
            message:
              typeof response.metadata.error === "string"
                ? response.metadata.error
                : "runtime.start-failed",
          };
        }
        const proxy = response.metadata.proxy;
        const proxyRecord =
          typeof proxy === "object" && proxy !== null
            ? (proxy as {
                host?: unknown;
                port?: unknown;
                responseBodyToken?: unknown;
              })
            : undefined;
        const endpoint =
          proxyRecord !== undefined &&
          typeof proxyRecord.host === "string" &&
          typeof proxyRecord.port === "number"
            ? {
                host: proxyRecord.host,
                port: proxyRecord.port,
                ...(typeof proxyRecord.responseBodyToken === "string" &&
                proxyRecord.responseBodyToken.length > 0
                  ? { responseBodyToken: proxyRecord.responseBodyToken }
                  : {}),
              }
            : undefined;
        return {
          state: "started",
          ...(endpoint !== undefined ? { proxy: endpoint } : {}),
        };
      } catch (error) {
        console.log("[rogatio] background.start error:", error);
        if (isNativeHostMissingError(error))
          return {
            state: "unsupported",
            message: "extension.native-host-missing",
          };
        return {
          state: "failed",
          message: "extension.native-runtime-transition",
        };
      }
    },
    async beginSession(sessionId: string): Promise<{ readonly ok: boolean }> {
      if (armedSessionId !== null && armedSessionId !== sessionId) {
        return { ok: false };
      }
      armedSessionId = sessionId;
      return { ok: true };
    },
    async stop(sessionId: string): Promise<{ state: NativeRuntimeStopPhase }> {
      try {
        if (pacInstalled) {
          await proxy.clearPac();
          pacInstalled = false;
        }
      } catch {
        // Best-effort PAC clear.
      }
      if (!port || armedSessionId !== sessionId) {
        if (armedSessionId === sessionId) {
          armedSessionId = null;
        }
        return { state: "stopped" };
      }
      const activePort = port;
      try {
        const response = await send({
          protocol: "v1",
          type: "runtime.stop",
          timestamp: Date.now(),
          metadata: {},
        });
        if (response.metadata.ok !== true) {
          const stopError =
            typeof response.metadata.error === "string" &&
            response.metadata.error.length > 0
              ? response.metadata.error
              : "runtime.stop-failed";
          rememberConnectError(stopError);
          return { state: "stop-failed" };
        }
        connected = false;
        armedSessionId = null;
        if (port === activePort) {
          activePort.disconnect();
        }
        return { state: "stopped" };
      } catch (error) {
        if (port === null) {
          connected = false;
          armedSessionId = null;
          return { state: "stopped" };
        }
        const lastError = api.runtime.lastError?.message;
        rememberConnectError(
          error instanceof Error
            ? error
            : typeof lastError === "string" && lastError.length > 0
              ? lastError
              : "runtime.stop-failed",
        );
        return { state: "stop-failed" };
      }
    },
    async status(): Promise<{ state: NativeRuntimePhase | "unsupported" }> {
      return { state: connected ? "started" : "stopped" };
    },
    async sendPolicy(): Promise<void> {
      return;
    },
    send,
    lastConnectError(): string | null {
      return lastConnectError;
    },
  };
}

const application = createExtensionApplication({
  storage: createStorageAdapter(api),
  installer: createDnrInstaller(api),
  badge: (value) => setBadge(value, api),
  extensionId: api.runtime.id,
  chromeApi: api,
  // Fail-closed: body-match markers install only when a strip path removes
  // X-Rogatio-Dispatch-* before the origin. Production stays false.
  // intercept-proxy drops that prefix on cleartext HTTP it forwards; CONNECT
  // is a blind tunnel and does not. Flip true only when session traffic is
  // guaranteed to traverse a strip.
  runtimeStripPathAvailable: false,
  nativeRuntime: createNativeRuntimeAdapter(),
});

registerMatchHistory(api);
registerMatchLogListener(api);

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (handleMatchHistoryMessage(api, message, sendResponse)) return true;
  void application.handle(message).then(sendResponse);
  return true;
});
