import { compileProject, type RogatioOperation } from "@rogatio/compiler";
import type { RogatioProject } from "@rogatio/schema";
import { describe, expect, it } from "vitest";
import {
  policyAllowsAbsoluteHttp,
  policyAllowsConnect,
  requestBodyPacRoutes,
} from "../src/proxy-steering.js";

function requestBodyOp(urlRegex: string): RogatioOperation {
  return {
    kind: "request-body",
    ruleId: `rule-${urlRegex}`,
    matcher: {
      source: { key: "url", operator: "regex", value: urlRegex },
      priority: 1,
    },
    requestBody: { mode: "replace", body: "{}" },
  } as RogatioOperation;
}

describe("proxy-steering", () => {
  it("compiles host steer fixtures used by intercept-proxy tests", () => {
    const project: RogatioProject = {
      version: 2,
      name: "steer-fixture",
      groups: [
        {
          id: "g1",
          name: "group",
          rules: [
            {
              id: "steer-fixture-http",
              name: "steer-fixture-http",
              source: {
                key: "url",
                operator: "regex",
                value: "^http://fixture\\.example/submit$",
              },
              resourceTypes: ["xmlhttprequest"],
              priority: 1,
              method: "POST",
              type: "request-body",
              requestBody: { mode: "replace", body: '{"steer":true}' },
            },
          ],
        },
      ],
    };
    const result = compileProject(project);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
  it("derives PAC routes from request-body rules only", () => {
    const ops = [
      requestBodyOp("^http://steered\\.example/submit$"),
      {
        kind: "response-body",
        ruleId: "resp",
        matcher: {
          source: {
            key: "url",
            operator: "regex",
            value: "^http://other\\.example/data$",
          },
          priority: 1,
        },
        responseBody: { mode: "regex", replacements: [] },
      } as unknown as RogatioOperation,
    ];
    const routes = requestBodyPacRoutes(ops);
    expect(routes).toEqual([
      {
        steer: { scheme: "http", host: "steered.example" },
      },
    ]);
  });

  it("denies unsteered absolute HTTP and CONNECT", () => {
    const ops = [requestBodyOp("^http://allowed\\.example/api$")];
    expect(
      policyAllowsAbsoluteHttp(ops, "http://example.com/path", "example.com"),
    ).toBe(false);
    expect(policyAllowsConnect(ops, "example.com", 443)).toBe(false);
  });

  it("allows steered http absolute URLs and https CONNECT", () => {
    const ops = [
      requestBodyOp("^http://allowed\\.example/api$"),
      requestBodyOp("^https://allowed\\.example/"),
    ];
    expect(
      policyAllowsAbsoluteHttp(
        ops,
        "http://allowed.example/other",
        "allowed.example",
      ),
    ).toBe(true);
    expect(policyAllowsConnect(ops, "allowed.example", 443)).toBe(true);
    expect(policyAllowsConnect(ops, "allowed.example", 8443)).toBe(false);
  });

  it("does not grant steering from disabled groups", () => {
    const op = {
      ...requestBodyOp("^http://disabled\\.example/"),
      groupId: "g-off",
    };
    const ops = [op];
    expect(requestBodyPacRoutes(ops, [])).toEqual([]);
    expect(
      policyAllowsAbsoluteHttp(
        ops,
        "http://disabled.example/secret",
        "disabled.example",
        [],
      ),
    ).toBe(false);
    expect(policyAllowsConnect(ops, "disabled.example", 443, [])).toBe(false);
    expect(
      policyAllowsAbsoluteHttp(
        ops,
        "http://disabled.example/secret",
        "disabled.example",
        ["g-off"],
      ),
    ).toBe(true);
  });
});
