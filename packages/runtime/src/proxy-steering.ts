import type { RogatioOperation } from "@rogatio/compiler";
import {
  encodePacSteer,
  isPacSafeSource,
  literalHostname,
  type SteeredOrigin,
  steeredRequestOrigin,
} from "@rogatio/compiler";
import { type PacRoute, pacRouteFromEntry } from "./pac.js";
import { operationsInEnabledGroups } from "./project-preset.js";

/**
 * PAC route entries for enabled request-body rules only (matches extension
 * `pacRoutesFromBodyOperations`).
 */
export function requestBodyPacRoutes(
  operations: readonly RogatioOperation[],
  enabledGroupIds?: readonly string[],
): readonly PacRoute[] {
  const scoped = operationsInEnabledGroups(operations, enabledGroupIds);
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const op of scoped) {
    if (op.kind !== "request-body") continue;
    if (!isPacSafeSource(op.matcher.source)) continue;
    const host = literalHostname(op.matcher.source);
    if (host !== null) {
      if (!seen.has(host)) {
        seen.add(host);
        entries.push(host);
      }
      continue;
    }
    const steer = steeredRequestOrigin(op.matcher.source);
    if (steer === null) continue;
    const encoded = encodePacSteer(steer);
    if (!seen.has(encoded)) {
      seen.add(encoded);
      entries.push(encoded);
    }
  }
  const routes: PacRoute[] = [];
  for (const entry of entries) {
    const route = pacRouteFromEntry(entry);
    if (route !== null) routes.push(route);
  }
  return routes;
}

function steerUrlPrefix(origin: SteeredOrigin): readonly string[] {
  const base =
    origin.port !== undefined
      ? `${origin.scheme}://${origin.host}:${origin.port}`
      : `${origin.scheme}://${origin.host}`;
  if (origin.port !== undefined) {
    return [`${base}/`, base, `${base}?`];
  }
  return [base];
}

function httpAbsoluteSteered(
  routes: readonly PacRoute[],
  url: string,
  host: string,
): boolean {
  for (const route of routes) {
    if (typeof route.url === "string") {
      if (url === route.url) return true;
      continue;
    }
    if (route.steer !== undefined) {
      const origin = route.steer;
      if (host !== origin.host) continue;
      if (origin.scheme !== "http") continue;
      for (const prefix of steerUrlPrefix(origin)) {
        if (url.startsWith(prefix)) return true;
      }
      continue;
    }
    if (typeof route.hostname === "string" && host === route.hostname) {
      return true;
    }
  }
  return false;
}

function connectSteered(
  routes: readonly PacRoute[],
  host: string,
  port: number,
): boolean {
  if (port !== 443) return false;
  for (const route of routes) {
    if (route.steer !== undefined) {
      const origin = route.steer;
      if (origin.scheme !== "https") continue;
      if (host !== origin.host) continue;
      if (origin.port !== undefined && origin.port !== 443) continue;
      return true;
    }
    if (typeof route.hostname === "string" && host === route.hostname) {
      return true;
    }
  }
  return false;
}

export function policyAllowsAbsoluteHttp(
  operations: readonly RogatioOperation[],
  absoluteUrl: string,
  host: string,
  enabledGroupIds?: readonly string[],
): boolean {
  const routes = requestBodyPacRoutes(operations, enabledGroupIds);
  if (routes.length === 0) return false;
  return httpAbsoluteSteered(routes, absoluteUrl, host);
}

export function policyAllowsConnect(
  operations: readonly RogatioOperation[],
  host: string,
  port: number,
  enabledGroupIds?: readonly string[],
): boolean {
  const routes = requestBodyPacRoutes(operations, enabledGroupIds);
  if (routes.length === 0) return false;
  return connectSteered(routes, host, port);
}
