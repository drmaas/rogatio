import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";
import { compileProject, type RogatioOperation } from "@rogatio/compiler";
import type { ResolvedAddress } from "@rogatio/runtime";
import {
  type InterceptProxyHandle,
  startInterceptProxy,
} from "@rogatio/runtime";
import { describe, expect, it, vi } from "vitest";
import { createExtensionApplication } from "../src/service-worker.js";

const PUBLIC_ADDRESS = "1.2.3.4";
const STEERED_HOST = "steered.example";

const requestBodyProject = {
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
            value: `^http://${STEERED_HOST.replace(".", "\\.")}/api$`,
          },
          resourceTypes: ["xmlhttprequest"],
          priority: 50,
          method: "POST",
          type: "request-body",
          requestBody: { mode: "replace", body: '{"rewritten":true}' },
        },
      ],
    },
  ],
};

function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("no address"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function rawFetch(
  port: number,
  raw: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timeout"));
    }, 2000);
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () => {
      socket.write(raw);
    });
    socket.on("data", (chunk) => {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = Buffer.concat([buf, piece]);
    });
    socket.on("end", () => {
      clearTimeout(timer);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) {
        reject(new Error("no headers"));
        return;
      }
      const head = buf.subarray(0, sep).toString("latin1");
      const statusMatch = /^HTTP\/1\.[01] (\d+)/.exec(head);
      if (!statusMatch) {
        reject(new Error(`bad status: ${head.slice(0, 40)}`));
        return;
      }
      resolve({
        status: Number(statusMatch[1]),
        body: buf.subarray(sep + 4).toString("utf8"),
      });
    });
  });
}

describe("live group toggle tears down native session", () => {
  it("removes PAC steering and closes the proxy when a group is disabled via set-group-enabled", async () => {
    let stored: unknown;
    let installedOps: readonly RogatioOperation[] = [];
    let proxy: InterceptProxyHandle | null = null;
    let proxyPort = 0;
    let upstreamHit = false;
    let dialed: Array<{ port: number; address: string }> = [];
    const lastPacRoutes: string[][] = [];

    const up = await listen((req, res) => {
      upstreamHit = true;
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(Buffer.concat(chunks));
      });
    });
    const upstream = up.server;

    const nativeRuntime = {
      start: vi.fn(
        async (config: {
          pacRoutes: readonly string[];
          contentListener: boolean;
        }) => {
          lastPacRoutes.push([...config.pacRoutes]);
          const project = requestBodyProject;
          const compiled = compileProject(project);
          if (!compiled.ok) throw new Error("compile failed");
          proxy = await startInterceptProxy({
            policy: {
              project,
              operations: compiled.operations,
              enabledGroupIds: ["group-body"],
            },
            resolver: {
              async lookup(): Promise<readonly ResolvedAddress[]> {
                return [{ address: PUBLIC_ADDRESS, family: 4 }];
              },
            },
            dial: (port, address): Socket => {
              dialed.push({ port, address });
              return connect(up.port, "127.0.0.1");
            },
          });
          proxyPort = proxy.endpoint.port;
          return {
            state: "started" as const,
            proxy: { host: "127.0.0.1", port: proxyPort },
          };
        },
      ),
      stop: vi.fn(async () => {
        if (proxy) {
          await proxy.stop();
          proxy = null;
        }
        return { state: "stopped" as const };
      }),
      status: vi.fn(async () => ({
        state: (proxy ? "started" : "stopped") as "started" | "stopped",
      })),
      sendPolicy: vi.fn(async () => undefined),
      send: vi.fn(async (envelope: { type: string }) => {
        if (envelope.type === "runtime.project.set") {
          return {
            protocol: "v1" as const,
            type: "runtime.project.set",
            timestamp: Date.now(),
            metadata: { ok: true, presetDigest: "sha256:test" },
          };
        }
        return {
          protocol: "v1" as const,
          type: envelope.type,
          timestamp: Date.now(),
          metadata: { ok: true },
        };
      }),
    };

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
      nativeRuntime: nativeRuntime as NonNullable<
        Parameters<typeof createExtensionApplication>[0]["nativeRuntime"]
      >,
      extensionId: "test-extension-id",
      generateId: () => "request-body-project",
      now: () => 1,
    });

    await app.handle({
      version: 1,
      command: "create-project",
      data: requestBodyProject,
    });
    await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "request-body-project",
      groupId: "group-body",
      enabled: true,
    });
    const started = await app.handle({
      version: 1,
      command: "start-native-runtime",
    });
    expect(started.ok).toBe(true);
    expect(proxyPort).toBeGreaterThan(0);
    expect(lastPacRoutes.at(-1)).toEqual(["steer:http://steered.example"]);

    upstreamHit = false;
    dialed = [];
    const postBody = '{"original":true}';
    const steered = await rawFetch(
      proxyPort,
      `POST http://${STEERED_HOST}/api HTTP/1.1\r\n` +
        `Host: ${STEERED_HOST}\r\n` +
        "Connection: close\r\n" +
        "Content-Type: application/json\r\n" +
        `Content-Length: ${Buffer.byteLength(postBody)}\r\n\r\n` +
        postBody,
    );
    expect(steered.status).toBe(200);
    expect(steered.body).toBe('{"rewritten":true}');
    expect(dialed).toEqual([{ port: 80, address: PUBLIC_ADDRESS }]);

    const disabled = await app.handle({
      version: 1,
      command: "set-group-enabled",
      projectId: "request-body-project",
      groupId: "group-body",
      enabled: false,
    });
    expect(disabled.ok).toBe(true);
    expect(nativeRuntime.stop).toHaveBeenCalled();

    const status = await app.handle({
      version: 1,
      command: "get-native-runtime-status",
    });
    expect(status).toMatchObject({
      ok: true,
      value: { nativeRuntimeState: { phase: "stopped" } },
    });

    upstreamHit = false;
    dialed = [];
    await expect(
      rawFetch(
        proxyPort,
        `POST http://${STEERED_HOST}/api HTTP/1.1\r\nHost: ${STEERED_HOST}\r\nConnection: close\r\n\r\n`,
      ),
    ).rejects.toThrow();
    expect(upstreamHit).toBe(false);

    await closeServer(upstream);
  });
});
