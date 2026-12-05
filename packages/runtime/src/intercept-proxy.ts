import { timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";
import type {
  RequestBodyOperation,
  ResponseBodyOperation,
  RogatioOperation,
} from "@rogatio/compiler";
import { normalizeSiteOrigin } from "@rogatio/schema";
import {
  classifyAddress,
  validateResolvedAddresses,
} from "./address-policy.js";
import { sourceMatchesWithinDeadline } from "./deadline-match.js";
import { RUNTIME_LIMITS } from "./limits.js";
import {
  INTERCEPT_PROXY_LOOPBACK_NAMES,
  isAllowedLoopbackHost,
} from "./loopback-host.js";
import { mintToken, type RenderedMock } from "./mock.js";
import { MOCK_LISTENER_PREFIX, parseMockRedirect } from "./mock-listener.js";
import { operationsInEnabledGroups } from "./project-preset.js";
import {
  policyAllowsAbsoluteHttp,
  policyAllowsConnect,
} from "./proxy-steering.js";
import { rewriteRequestBody } from "./request-body.js";
import {
  fetchAndRewriteAuthorizedResponse,
  rewriteResponseBody,
} from "./response-body.js";
import { parseResponseBodyRedirect } from "./response-body-listener.js";
import { revalidateAuthority } from "./revalidate.js";
import type {
  OutboundOptions,
  OutboundResolver,
  PresetDigest,
  ResolvedAddress,
  RuntimeResult,
} from "./types.js";
import { canonicalizeOutboundTarget } from "./url.js";

interface ProxyEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface InterceptProxyPolicy {
  readonly project: unknown;
  readonly operations: readonly RogatioOperation[];
  /** Enabled groups for steering and body rewrite; omitted means every group. */
  readonly enabledGroupIds?: readonly string[];
  readonly presetDigest?: string;
  /** Exact normalized origins that may use a non-public address. */
  readonly localOrigins?: readonly string[];
}

interface MockServeRequest {
  readonly token: string;
  readonly method: string;
  readonly signal: AbortSignal;
}

type InterceptDial = (port: number, address: string) => Socket;

export interface InterceptProxyOptions {
  readonly policy?: InterceptProxyPolicy | null;
  readonly serveMock?: (
    request: MockServeRequest,
  ) => Promise<RuntimeResult<RenderedMock>>;
  /** Resolves every A/AAAA answer. Defaults to `dns.lookup`. */
  readonly resolver?: OutboundResolver;
  /** Opens the pinned numeric address. Defaults to `net.connect`. */
  readonly dial?: InterceptDial;
  /**
   * Credential-free response-body fetch. Production uses the default
   * resolver and transport. Tests can pin both at a local upstream.
   */
  readonly outbound?: OutboundOptions;
}

export interface InterceptProxyHandle {
  readonly endpoint: ProxyEndpoint;
  /** 32-byte hex token required on every response-body redirect path. */
  readonly responseBodyToken: string;
  setPolicy(policy: InterceptProxyPolicy | null): void;
  stop(): Promise<void>;
}

/**
 * Document policy for responses served on this listener. Upstream content
 * policy headers are removed first. `default-src 'none'` also blocks style
 * and image loads: allowing those sources would let the document request
 * more URLs on this origin. The transformed body is still returned.
 */
const PROXY_DOCUMENT_CSP =
  "sandbox; default-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'";

const DROPPED_DOCUMENT_HEADERS = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "x-content-type-options",
]);

function sameToken(supplied: string, expected: string): boolean {
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}

function proxyDocumentHeaders(): Array<[string, string]> {
  return [
    ["content-security-policy", PROXY_DOCUMENT_CSP],
    ["x-content-type-options", "nosniff"],
  ];
}

type BodyOperation = RequestBodyOperation | ResponseBodyOperation;

function isBodyOp(op: RogatioOperation): op is BodyOperation {
  return op.kind === "request-body" || op.kind === "response-body";
}

async function matcherMatches(
  op: BodyOperation,
  url: string,
  method: string,
): Promise<boolean> {
  // Source regexes run on the deadline worker. A deadline is a non-match,
  // which leaves the request unchanged.
  if (!(await sourceMatchesWithinDeadline(op.matcher.source, url)))
    return false;
  if (
    op.matcher.method !== undefined &&
    op.matcher.method !== method.toUpperCase()
  ) {
    return false;
  }
  return true;
}

async function pickHighest(
  operations: readonly RogatioOperation[],
  kind: BodyOperation["kind"],
  url: string,
  method: string,
): Promise<BodyOperation | null> {
  let best: BodyOperation | null = null;
  for (const op of operations) {
    if (!isBodyOp(op) || op.kind !== kind) continue;
    if (!(await matcherMatches(op, url, method))) continue;
    if (
      best === null ||
      op.matcher.priority > best.matcher.priority ||
      (op.matcher.priority === best.matcher.priority &&
        op.ruleId.localeCompare(best.ruleId) < 0)
    ) {
      best = op;
    }
  }
  return best;
}

function headerValue(
  headers: IncomingMessage["headers"],
  name: string,
): string | undefined {
  const raw = headers[name];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

const boundedBodyDrainActive = new WeakSet<IncomingMessage>();

export function startBoundedBodyDrain(req: IncomingMessage): () => void {
  if (boundedBodyDrainActive.has(req)) {
    return () => {};
  }
  boundedBodyDrainActive.add(req);

  let drained = 0;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDrainTimer = (): void => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const onDrain = (chunk: Buffer): void => {
    drained += chunk.byteLength;
    if (drained > RUNTIME_LIMITS.maxControlBodyBytes) {
      destroyAfterDrain();
      return;
    }
    armIdleTimer();
  };

  const teardown = (): void => {
    if (!boundedBodyDrainActive.has(req)) return;
    boundedBodyDrainActive.delete(req);
    clearDrainTimer();
    req.removeListener("data", onDrain);
    req.removeListener("end", onDrainEnd);
    req.removeListener("close", onDrainEnd);
  };

  const destroyAfterDrain = (): void => {
    teardown();
    req.destroy();
  };

  const armIdleTimer = (): void => {
    clearDrainTimer();
    drainTimer = setTimeout(
      destroyAfterDrain,
      RUNTIME_LIMITS.bodyIdleTimeoutMs,
    );
  };

  const onDrainEnd = (): void => {
    teardown();
  };

  req.resume();
  req.on("data", onDrain);
  req.once("end", onDrainEnd);
  req.once("close", onDrainEnd);
  armIdleTimer();

  return teardown;
}

export function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  { ok: true; body: Buffer } | { ok: false; reason: "oversized" | "error" }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let oversizeDraining = false;
    let stopOversizeDrain: (() => void) | undefined;

    const startOversizeDrain = (): void => {
      if (oversizeDraining) return;
      oversizeDraining = true;
      req.removeListener("data", onData);
      stopOversizeDrain = startBoundedBodyDrain(req);
    };

    const finish = (
      result:
        | { ok: true; body: Buffer }
        | { ok: false; reason: "oversized" | "error" },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const onData = (chunk: Buffer): void => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        finish({ ok: false, reason: "oversized" });
        startOversizeDrain();
        return;
      }
      chunks.push(chunk);
    };

    req.on("data", onData);
    req.on("end", () => {
      if (oversizeDraining) return;
      finish({ ok: true, body: Buffer.concat(chunks) });
    });
    req.on("error", () => {
      if (!settled) {
        finish({ ok: false, reason: "error" });
      }
      if (oversizeDraining) {
        stopOversizeDrain?.();
      }
    });
  });
}

function hopByHop(): Set<string> {
  return new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
  ]);
}

function forwardRequestHeaders(
  headers: IncomingMessage["headers"],
  host: string,
  contentLength: number,
): Record<string, string> {
  const skip = hopByHop();
  const out: Record<string, string> = {
    host,
    "content-length": String(contentLength),
    connection: "close",
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (skip.has(lower) || lower.startsWith("proxy-")) continue;
    if (lower.startsWith("x-rogatio-dispatch-")) continue;
    out[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

const defaultResolver: OutboundResolver = {
  async lookup(hostname, signal) {
    if (signal?.aborted) throw new Error("aborted");
    const addresses = await dnsLookup(hostname, { all: true });
    return addresses.map((address) => ({
      address: address.address,
      family: address.family === 6 ? 6 : 4,
    }));
  },
};

const defaultDial: InterceptDial = (port, address) => connect(port, address);

interface UpstreamDeps {
  readonly resolver: OutboundResolver;
  readonly dial: InterceptDial;
  readonly localOrigins: ReadonlySet<string>;
}

type UpstreamHttpResult =
  | {
      ok: true;
      status: number;
      statusMessage: string;
      headers: Record<string, string | string[]>;
      body: Buffer;
    }
  | { ok: false; status: 403 };

export function localOriginsFromProject(project: unknown): readonly string[] {
  if (project === null || typeof project !== "object") return [];
  const policy = (project as { requestBodyPolicy?: unknown }).requestBodyPolicy;
  if (policy === null || typeof policy !== "object") return [];
  const origins = (policy as { localOrigins?: unknown }).localOrigins;
  if (!Array.isArray(origins)) return [];
  return origins.filter(
    (origin): origin is string => typeof origin === "string",
  );
}

function effectiveLocalOrigins(
  policy: InterceptProxyPolicy | null,
): ReadonlySet<string> {
  if (policy === null) return new Set();
  const raw = policy.localOrigins ?? localOriginsFromProject(policy.project);
  const origins = new Set<string>();
  for (const origin of raw) {
    const normalized = normalizeSiteOrigin(origin);
    if (normalized !== null) origins.add(normalized);
  }
  return origins;
}

function compareAddresses(
  left: ResolvedAddress,
  right: ResolvedAddress,
): number {
  return (
    left.family - right.family ||
    (left.address < right.address ? -1 : left.address > right.address ? 1 : 0)
  );
}

function selectPinnedAddress(
  addresses: readonly ResolvedAddress[],
  allowNonPublic: boolean,
): ResolvedAddress | null {
  const publicOnly = validateResolvedAddresses(
    addresses,
    RUNTIME_LIMITS.maxDnsAddresses,
  );
  if (publicOnly !== null) return publicOnly[0] ?? null;
  if (!allowNonPublic) return null;
  if (
    addresses.length === 0 ||
    addresses.length > RUNTIME_LIMITS.maxDnsAddresses
  ) {
    return null;
  }
  const checked: ResolvedAddress[] = [];
  for (const address of addresses) {
    if (address.family !== 4 && address.family !== 6) return null;
    const classification = classifyAddress(address.address);
    if (classification === "invalid" || classification === "public") {
      return null;
    }
    checked.push({ address: address.address, family: address.family });
  }
  checked.sort(compareAddresses);
  return checked[0] ?? null;
}

async function pinHostname(
  hostname: string,
  origin: string,
  deps: UpstreamDeps,
): Promise<ResolvedAddress | null> {
  if (hostname.length === 0) return null;
  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await deps.resolver.lookup(hostname);
  } catch {
    return null;
  }
  const normalized = normalizeSiteOrigin(origin);
  const allowNonPublic =
    normalized !== null && deps.localOrigins.has(normalized);
  return selectPinnedAddress(resolved, allowNonPublic);
}

function httpUpstreamPort(target: URL): number | null {
  if (target.protocol !== "http:") return null;
  if (target.username.length > 0 || target.password.length > 0) return null;
  if (target.port.length === 0 || target.port === "80") return 80;
  return null;
}

function formatUpstreamRequest(
  method: string,
  path: string,
  headers: Readonly<Record<string, string>>,
): string | null {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (
      name.includes("\r") ||
      name.includes("\n") ||
      value.includes("\r") ||
      value.includes("\n")
    ) {
      return null;
    }
    lines.push(`${name}: ${value}`);
  }
  return `${method} ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`;
}

function httpsOrigin(host: string): string | null {
  const authority =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  try {
    return new URL(`https://${authority}`).origin;
  } catch {
    return null;
  }
}

function parseConnectAuthority(
  authority: string,
): { host: string; port: number } | null {
  if (authority.length === 0) return null;
  let host: string;
  let portText: string;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end <= 1) return null;
    host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    if (!rest.startsWith(":")) return null;
    portText = rest.slice(1);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon <= 0) return null;
    host = authority.slice(0, colon);
    portText = authority.slice(colon + 1);
  }
  if (host.length === 0 || !/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function endConnect(socket: Socket, status: number, reason: string): void {
  if (socket.destroyed || socket.writableEnded) return;
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
  );
}

function pipeSockets(a: Socket, b: Socket): void {
  a.pipe(b);
  b.pipe(a);
  const closeBoth = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", closeBoth);
  b.on("error", closeBoth);
  a.on("close", () => b.destroy());
  b.on("close", () => a.destroy());
}

export async function upstreamHttp(
  method: string,
  target: URL,
  headers: Record<string, string>,
  body: Buffer,
  deps: UpstreamDeps,
): Promise<UpstreamHttpResult> {
  const port = httpUpstreamPort(target);
  if (port === null) return { ok: false, status: 403 };
  const path = `${target.pathname}${target.search}`;
  const head = formatUpstreamRequest(method, path, headers);
  if (head === null) return { ok: false, status: 403 };
  const pinned = await pinHostname(target.hostname, target.origin, deps);
  if (pinned === null) return { ok: false, status: 403 };
  return new Promise((resolve, reject) => {
    const socket = deps.dial(port, pinned.address);
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(RUNTIME_LIMITS.operationTimeoutMs);
    socket.on("timeout", () => fail(new Error("upstream timeout")));
    socket.on("error", (err) => fail(err));
    socket.on("connect", () => {
      socket.write(head);
      if (body.byteLength > 0) socket.write(body);
    });
    socket.on("data", (chunk) => {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = Buffer.concat([buf, piece]);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const head = buf.subarray(0, sep).toString("latin1");
      const statusMatch = /^HTTP\/1\.[01] (\d+)(?: (.*))?/.exec(
        head.split("\r\n")[0] ?? "",
      );
      if (!statusMatch) {
        fail(new Error("bad upstream status"));
        return;
      }
      const status = Number(statusMatch[1]);
      const statusMessage = statusMatch[2]?.trim() ?? "";
      const headerMap: Record<string, string | string[]> = {};
      for (const line of head.split("\r\n").slice(1)) {
        const i = line.indexOf(":");
        if (i <= 0) continue;
        const name = line.slice(0, i).trim().toLowerCase();
        const value = line.slice(i + 1).trim();
        const existing = headerMap[name];
        if (existing === undefined) headerMap[name] = value;
        else if (Array.isArray(existing)) existing.push(value);
        else headerMap[name] = [existing, value];
      }
      const clRaw = headerMap["content-length"];
      const hasContentLength = clRaw !== undefined;
      const cl =
        typeof clRaw === "string"
          ? Number(clRaw)
          : Array.isArray(clRaw)
            ? Number(clRaw[0])
            : Number.NaN;
      const bodyStart = sep + 4;
      if (hasContentLength && Number.isFinite(cl) && cl >= 0) {
        if (buf.length - bodyStart < cl) return;
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({
          ok: true,
          status,
          statusMessage,
          headers: headerMap,
          body: buf.subarray(bodyStart, bodyStart + cl),
        });
        return;
      }
      // No content-length: wait for close (possibly chunked).
    });
    socket.on("end", () => {
      if (settled) return;
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) {
        fail(new Error("upstream closed early"));
        return;
      }
      const head = buf.subarray(0, sep).toString("latin1");
      const statusMatch = /^HTTP\/1\.[01] (\d+)(?: (.*))?/.exec(
        head.split("\r\n")[0] ?? "",
      );
      if (!statusMatch) {
        fail(new Error("bad upstream status"));
        return;
      }
      const headerMap: Record<string, string | string[]> = {};
      for (const line of head.split("\r\n").slice(1)) {
        const i = line.indexOf(":");
        if (i <= 0) continue;
        headerMap[line.slice(0, i).trim().toLowerCase()] = line
          .slice(i + 1)
          .trim();
      }
      let body: Buffer = Buffer.from(buf.subarray(sep + 4));
      const te = headerMap["transfer-encoding"];
      const teValue = Array.isArray(te) ? te[0] : te;
      if (
        typeof teValue === "string" &&
        teValue.toLowerCase().includes("chunked")
      ) {
        body = Buffer.from(decodeChunkedBody(body));
        delete headerMap["transfer-encoding"];
        headerMap["content-length"] = String(body.byteLength);
      }
      settled = true;
      resolve({
        ok: true,
        status: Number(statusMatch[1]),
        statusMessage: statusMatch[2]?.trim() ?? "",
        headers: headerMap,
        body,
      });
    });
  });
}

function decodeChunkedBody(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const lineEnd = buf.indexOf("\r\n", offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(
      buf.subarray(offset, lineEnd).toString("ascii"),
      16,
    );
    if (!Number.isFinite(size) || size < 0) break;
    offset = lineEnd + 2;
    if (size === 0) break;
    parts.push(buf.subarray(offset, offset + size));
    offset += size + 2;
  }
  return Buffer.from(Buffer.concat(parts));
}

function writeResponse(
  res: ServerResponse,
  status: number,
  statusMessage: string,
  headers: Record<string, string | string[]>,
  body: Buffer,
): void {
  const skip = hopByHop();
  const out: Record<string, string | number | string[]> = {
    "content-length": body.byteLength,
  };
  for (const [key, value] of Object.entries(headers)) {
    if (skip.has(key) || key.startsWith("proxy-")) continue;
    out[key] = value;
  }
  res.writeHead(status, statusMessage, out);
  res.end(body);
}

function asPresetDigest(value: string): PresetDigest | null {
  return value.startsWith("sha256:") ? (value as PresetDigest) : null;
}

/**
 * Initiator for authorization. This listener has no registered page
 * context. The value is the request target origin. `Origin` and `Referer`
 * are not authorization inputs.
 */
function targetOrigin(targetUrl: string): string | undefined {
  try {
    const origin = new URL(targetUrl).origin;
    if (!/^https?:\/\//i.test(origin)) return undefined;
    return origin;
  } catch {
    return undefined;
  }
}

function bareHostname(hostname: string): string {
  if (
    hostname.startsWith("[") &&
    hostname.endsWith("]") &&
    hostname.length > 2
  ) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isProxyLoopbackHostname(hostname: string): boolean {
  const bare = bareHostname(hostname);
  for (const name of INTERCEPT_PROXY_LOOPBACK_NAMES) {
    if (name === bare) return true;
  }
  return false;
}

function httpUrlPort(target: URL): number | null {
  if (target.protocol !== "http:") return null;
  if (target.port.length === 0) return 80;
  if (!/^\d+$/.test(target.port)) return null;
  const port = Number(target.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return port;
}

async function authorizeOp(
  policy: InterceptProxyPolicy,
  op: BodyOperation,
  url: string,
  method: string,
): Promise<boolean> {
  const resourceType = op.matcher.resourceTypes[0];
  const initiator = targetOrigin(url);
  const decision = await revalidateAuthority(
    policy.project,
    policy.operations,
    {
      groupId: op.groupId,
      ruleId: op.ruleId,
      url,
      method,
      ...(initiator !== undefined ? { initiator } : {}),
      ...(resourceType !== undefined ? { resourceType } : {}),
    },
  );
  return decision.allowed;
}

/**
 * Loopback listener for body-rule rewrite.
 * Response-body redirects arrive as origin-form
 * `/.rogatio/body/<token>/<ruleId>/<digest>/<originalUrl>` and are
 * revalidated, then fetched with a credential-free GET.
 * Origin-form requests are answered here and are not forwarded. Their Host
 * must be `127.0.0.1`, `localhost`, or `[::1]` with this listener's port.
 * Absolute-form HTTP and CONNECT to any other authority are denied unless an
 * enabled request-body PAC route steers that host (then HTTP is port 80 only
 * and CONNECT port 443 is a blind tunnel to the pinned address). An
 * absolute-form or CONNECT authority that is this listener is not forwarded.
 * The authorization initiator is the request target origin.
 */
export async function startInterceptProxy(
  options: InterceptProxyOptions = {},
): Promise<InterceptProxyHandle> {
  const responseBodyToken = mintToken();
  const outbound = options.outbound;
  let policy: InterceptProxyPolicy | null = options.policy ?? null;
  const serveMock = options.serveMock;
  const resolver = options.resolver ?? defaultResolver;
  const dial = options.dial ?? defaultDial;
  let activeMocks = 0;
  const mockAborts = new Set<AbortController>();
  let stopped = false;
  let boundPort = 0;

  function allowsListenerHost(req: IncomingMessage): boolean {
    const raw = req.headers.host;
    const host = typeof raw === "string" ? raw : undefined;
    return isAllowedLoopbackHost(
      host,
      boundPort,
      INTERCEPT_PROXY_LOOPBACK_NAMES,
    );
  }

  function isOwnListener(hostname: string, port: number): boolean {
    return port === boundPort && isProxyLoopbackHostname(hostname);
  }

  const server = createServer((req, res) => {
    void handleHttp(req, res);
  });

  server.on("connect", (req, clientSocket, head) => {
    handleConnect(req, clientSocket as Socket, head);
  });

  async function handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const targetUrl = req.url ?? "";
      if (!/^https?:\/\//i.test(targetUrl)) {
        if (!allowsListenerHost(req)) {
          discardRequestBody(req);
          endEmpty(res, 403, { connectionClose: true });
          return;
        }
        if (await dispatchInternal(req, res, targetUrl)) return;
        res.writeHead(400);
        res.end();
        return;
      }
      let target: URL;
      try {
        target = new URL(targetUrl);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (target.protocol !== "http:") {
        res.writeHead(501);
        res.end();
        return;
      }
      const ownPort = httpUrlPort(target);
      if (ownPort !== null && isOwnListener(target.hostname, ownPort)) {
        if (
          target.username.length > 0 ||
          target.password.length > 0 ||
          !allowsListenerHost(req)
        ) {
          discardRequestBody(req);
          endEmpty(res, 403, { connectionClose: true });
          return;
        }
        const path = `${target.pathname}${target.search}`;
        if (await dispatchInternal(req, res, path)) return;
        endEmpty(res, 403);
        return;
      }

      const active = policy;
      if (
        active === null ||
        !policyAllowsAbsoluteHttp(
          active.operations,
          targetUrl,
          target.hostname,
          active.enabledGroupIds,
        )
      ) {
        discardRequestBody(req);
        endEmpty(res, 403, { connectionClose: true });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const enabledOps =
        active === null
          ? []
          : operationsInEnabledGroups(
              active.operations,
              active.enabledGroupIds,
            );
      const requestOp =
        active === null
          ? null
          : ((await pickHighest(
              enabledOps,
              "request-body",
              targetUrl,
              method,
            )) as RequestBodyOperation | null);
      const responseOp =
        active === null
          ? null
          : ((await pickHighest(
              enabledOps,
              "response-body",
              targetUrl,
              method,
            )) as ResponseBodyOperation | null);

      const needsRequestBody = requestOp !== null;
      const bodyResult = await readBoundedBody(
        req,
        RUNTIME_LIMITS.maxRequestBodyBytes,
      );
      if (!bodyResult.ok) {
        // Oversized or truncated stream: no forward or rewrite.
        const status = bodyResult.reason === "oversized" ? 413 : 400;
        if (!res.headersSent) {
          res.writeHead(status, {
            "cache-control": "no-store",
            "content-length": "0",
            connection: "close",
          });
          const destroySocket = (): void => {
            req.socket?.destroy();
          };
          if (status === 413) {
            res.end(destroySocket);
          } else {
            res.end();
          }
        } else if (status === 413) {
          req.socket?.destroy();
        }
        return;
      }
      let requestBody = bodyResult.body;

      if (needsRequestBody && requestOp !== null && active !== null) {
        if (!(await authorizeOp(active, requestOp, targetUrl, method))) {
          // Denied: pass through original body.
        } else {
          const rewritten = await rewriteRequestBody(
            {
              contentType: headerValue(req.headers, "content-type"),
              contentEncoding:
                headerValue(req.headers, "content-encoding") ?? "identity",
              body: new Uint8Array(requestBody),
            },
            requestOp.requestBody,
            {
              url: targetUrl,
              urlRegex: requestOp.matcher.source.value,
            },
          );
          if (rewritten.ok) {
            requestBody = Buffer.from(rewritten.value.body);
          }
          // Transform failure → pass through untouched (unsupported).
        }
      }

      const forwardHeaders = forwardRequestHeaders(
        req.headers,
        target.host,
        requestBody.byteLength,
      );
      const upstream = await upstreamHttp(
        method,
        target,
        forwardHeaders,
        requestBody,
        {
          resolver,
          dial,
          localOrigins: effectiveLocalOrigins(active),
        },
      );
      if (!upstream.ok) {
        if (!res.headersSent) {
          res.writeHead(upstream.status, {
            "cache-control": "no-store",
            "content-length": "0",
            connection: "close",
          });
          res.end();
        }
        return;
      }

      let responseBody = upstream.body;
      if (responseOp !== null && active !== null) {
        if (responseBody.byteLength > RUNTIME_LIMITS.maxResponseBodyBytes) {
          // Oversized: pass through untouched.
        } else if (
          !(await authorizeOp(active, responseOp, targetUrl, method))
        ) {
          // Denied: pass through.
        } else {
          const action = responseOp.responseBody;
          const isReplace = "mode" in action && action.mode === "replace";
          const rewritten = await rewriteResponseBody(
            {
              contentType:
                typeof upstream.headers["content-type"] === "string"
                  ? upstream.headers["content-type"]
                  : Array.isArray(upstream.headers["content-type"])
                    ? upstream.headers["content-type"][0]
                    : undefined,
              contentEncoding:
                typeof upstream.headers["content-encoding"] === "string"
                  ? upstream.headers["content-encoding"]
                  : "identity",
              body: new Uint8Array(responseBody),
            },
            "replacements" in action && Array.isArray(action.replacements)
              ? action.replacements
              : [],
            isReplace ? action : undefined,
            {
              url: targetUrl,
              urlRegex: responseOp.matcher.source.value,
            },
          );
          if (rewritten.ok) {
            responseBody = Buffer.from(rewritten.value.body);
          }
        }
      }

      writeResponse(
        res,
        upstream.status,
        upstream.statusMessage,
        upstream.headers,
        responseBody,
      );
    } catch {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end();
      }
    }
  }

  function endEmpty(
    res: ServerResponse,
    status: number,
    opts?: { readonly connectionClose?: boolean },
  ): void {
    if (res.writableEnded) return;
    const headers: Record<string, string | number> = {
      "cache-control": "no-store",
      "content-length": "0",
    };
    if (opts?.connectionClose) {
      headers.connection = "close";
    }
    res.writeHead(status, headers);
    res.end();
  }

  function discardRequestBody(req: IncomingMessage): void {
    startBoundedBodyDrain(req);
  }

  async function dispatchInternal(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> {
    if (path.startsWith("/.rogatio/body/")) {
      await handleResponseBodyRedirect(req, res, path);
      return true;
    }
    if (path.startsWith(MOCK_LISTENER_PREFIX.slice(0, -1))) {
      await handleMockRedirect(req, res, path);
      return true;
    }
    return false;
  }

  async function handleMockRedirect(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
  ): Promise<void> {
    discardRequestBody(req);
    const parsed = parseMockRedirect(rawUrl);
    if (parsed === null) {
      endEmpty(res, 400);
      return;
    }
    const active = policy;
    if (
      serveMock === undefined ||
      active === null ||
      active.presetDigest === undefined ||
      active.presetDigest.length === 0
    ) {
      endEmpty(res, 403, { connectionClose: true });
      return;
    }
    if (parsed.digest !== active.presetDigest) {
      endEmpty(res, 403, { connectionClose: true });
      return;
    }
    if (activeMocks >= RUNTIME_LIMITS.maxConcurrentOperations) {
      endEmpty(res, 429);
      return;
    }
    activeMocks += 1;
    const abort = new AbortController();
    mockAborts.add(abort);
    const cancel = () => {
      if (!res.writableFinished) abort.abort();
    };
    req.on("aborted", cancel);
    res.on("close", cancel);
    try {
      const rendered = await serveMock({
        token: parsed.token,
        method: (req.method ?? "GET").toUpperCase(),
        signal: abort.signal,
      });
      if (abort.signal.aborted || res.writableEnded) return;
      if (!rendered.ok) {
        const status =
          rendered.error.code === "runtime.unsupported-method"
            ? 405
            : rendered.error.code === "runtime.mock-unknown"
              ? 404
              : 502;
        endEmpty(res, status);
        return;
      }
      const mockHeaders = rendered.value.headers.flatMap(([name, value]) =>
        DROPPED_DOCUMENT_HEADERS.has(name.toLowerCase())
          ? []
          : [[name, value] as [string, string]],
      );
      mockHeaders.push(...proxyDocumentHeaders());
      res.writeHead(rendered.value.status, mockHeaders);
      res.end(Buffer.from(rendered.value.bodyBytes));
    } catch {
      endEmpty(res, 502);
    } finally {
      mockAborts.delete(abort);
      activeMocks = Math.max(0, activeMocks - 1);
    }
  }

  async function handleResponseBodyRedirect(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const parsed = parseResponseBodyRedirect(rawUrl);
    if (parsed === null) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (!sameToken(parsed.token, responseBodyToken)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const active = policy;
    if (active === null || active.presetDigest === undefined) {
      res.writeHead(403);
      res.end();
      return;
    }
    const presetDigest = asPresetDigest(active.presetDigest);
    if (presetDigest === null || parsed.digest !== presetDigest) {
      res.writeHead(403);
      res.end();
      return;
    }
    const operation = active.operations.find(
      (op): op is ResponseBodyOperation =>
        op.kind === "response-body" && op.ruleId === parsed.ruleId,
    );
    if (
      operation === undefined ||
      !(await sourceMatchesWithinDeadline(
        operation.matcher.source,
        parsed.originalUrl,
      ))
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const enabledForResponseBody =
      active.enabledGroupIds === undefined
        ? true
        : new Set(active.enabledGroupIds).has(operation.groupId);
    if (!enabledForResponseBody) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (
      operation.matcher.method !== undefined &&
      operation.matcher.method !== "GET"
    ) {
      res.writeHead(405);
      res.end();
      return;
    }
    const target = canonicalizeOutboundTarget(parsed.originalUrl);
    if (target === null) {
      res.writeHead(400);
      res.end();
      return;
    }
    const allowed = await revalidateAuthority(
      active.project,
      active.operations,
      {
        groupId: operation.groupId,
        ruleId: operation.ruleId,
        url: parsed.originalUrl,
        target,
        method: "GET",
        initiator: targetOrigin(parsed.originalUrl) ?? new URL(target).origin,
      },
    );
    if (!allowed.allowed) {
      res.writeHead(403);
      res.end();
      return;
    }
    const fetched = await fetchAndRewriteAuthorizedResponse(
      {
        groupId: operation.groupId,
        ruleId: operation.ruleId,
        operationId: operation.ruleId,
        kind: "outbound-http",
        target,
        method: "GET",
        sourceValue: operation.matcher.source.value,
        presetDigest,
      },
      operation.responseBody,
      outbound ?? {},
    );
    if (!fetched.ok) {
      res.writeHead(502);
      res.end();
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of fetched.value.headers) {
      const lower = name.toLowerCase();
      if (
        lower === "set-cookie" ||
        lower === "cookie" ||
        lower === "authorization" ||
        lower === "proxy-authorization" ||
        DROPPED_DOCUMENT_HEADERS.has(lower)
      ) {
        continue;
      }
      const existing = headers[lower];
      if (existing === undefined) headers[lower] = value;
      else if (Array.isArray(existing)) existing.push(value);
      else headers[lower] = [existing, value];
    }
    for (const [name, value] of proxyDocumentHeaders()) {
      headers[name] = value;
    }
    writeResponse(
      res,
      fetched.value.status,
      fetched.value.status === 200 ? "OK" : "Upstream",
      headers,
      Buffer.from(fetched.value.body),
    );
  }

  function handleConnect(
    req: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ): void {
    void tunnelConnect(req, clientSocket, head);
  }

  async function tunnelConnect(
    req: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ): Promise<void> {
    let upstream: Socket | undefined;
    clientSocket.on("error", () => upstream?.destroy());
    const parsed = parseConnectAuthority(req.url ?? "");
    if (parsed === null) {
      endConnect(clientSocket, 400, "Bad Request");
      return;
    }
    if (isOwnListener(parsed.host, parsed.port)) {
      endConnect(clientSocket, 403, "Forbidden");
      return;
    }
    if (parsed.port !== 443) {
      endConnect(clientSocket, 403, "Forbidden");
      return;
    }
    if (
      policy === null ||
      !policyAllowsConnect(
        policy.operations,
        parsed.host,
        parsed.port,
        policy.enabledGroupIds,
      )
    ) {
      endConnect(clientSocket, 403, "Forbidden");
      return;
    }
    const pinned = await pinHostname(
      parsed.host,
      httpsOrigin(parsed.host) ?? "",
      {
        resolver,
        dial,
        localOrigins: effectiveLocalOrigins(policy),
      },
    );
    if (pinned === null || clientSocket.destroyed) {
      endConnect(clientSocket, 403, "Forbidden");
      return;
    }
    let upstreamSocket: Socket;
    try {
      upstreamSocket = dial(443, pinned.address);
    } catch {
      endConnect(clientSocket, 502, "Bad Gateway");
      return;
    }
    upstream = upstreamSocket;
    upstreamSocket.on("connect", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.byteLength > 0) upstreamSocket.write(head);
      pipeSockets(clientSocket, upstreamSocket);
    });
    upstreamSocket.on("error", () => {
      if (!clientSocket.destroyed && !clientSocket.writableEnded) {
        endConnect(clientSocket, 502, "Bad Gateway");
      }
      upstreamSocket.destroy();
    });
  }

  const endpoint = await new Promise<ProxyEndpoint>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("intercept-proxy bind failed"));
        return;
      }
      boundPort = addr.port;
      resolve({ host: "127.0.0.1", port: addr.port });
    });
  });

  return {
    endpoint,
    responseBodyToken,
    setPolicy(next) {
      policy = next;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const abort of mockAborts) abort.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
