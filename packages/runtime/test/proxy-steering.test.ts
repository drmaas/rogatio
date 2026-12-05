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

function requestBodyHostOp(hostRegex: string): RogatioOperation {
  return {
    kind: "request-body",
    ruleId: `rule-host-${hostRegex}`,
    matcher: {
      source: { key: "host", operator: "regex", value: hostRegex },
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

  describe("http prefix steer host guard", () => {
    const ops = [requestBodyOp("^http://example\\.com/")];

    it("denies absolute HTTP when the URL shares a prefix but the host differs", () => {
      expect(
        policyAllowsAbsoluteHttp(ops, "http://example.com/path", "example.com"),
      ).toBe(true);
      expect(
        policyAllowsAbsoluteHttp(
          ops,
          "http://example.com.evil.test/path",
          "example.com.evil.test",
        ),
      ).toBe(false);
    });
  });

  describe("literal hostname PAC routes", () => {
    const ops = [
      requestBodyHostOp("^example\\.com$"),
      requestBodyOp("^https://example\\.com/"),
    ];

    it("authorizes only the pinned hostname and rejects lookalikes", () => {
      expect(
        policyAllowsAbsoluteHttp(ops, "http://example.com/path", "example.com"),
      ).toBe(true);
      expect(policyAllowsConnect(ops, "example.com", 443)).toBe(true);

      expect(
        policyAllowsAbsoluteHttp(
          ops,
          "http://sub.example.com/path",
          "sub.example.com",
        ),
      ).toBe(false);
      expect(policyAllowsConnect(ops, "sub.example.com", 443)).toBe(false);
      expect(
        policyAllowsAbsoluteHttp(
          ops,
          "http://badexample.com/path",
          "badexample.com",
        ),
      ).toBe(false);
      expect(policyAllowsConnect(ops, "badexample.com", 443)).toBe(false);
      expect(
        policyAllowsAbsoluteHttp(
          ops,
          "http://example.com.evil.test/path",
          "example.com.evil.test",
        ),
      ).toBe(false);
      expect(policyAllowsConnect(ops, "example.com.evil.test", 443)).toBe(
        false,
      );
    });

    it("authorizes a subdomain host when the rule pins that host", () => {
      const subdomainOps = [requestBodyHostOp("^sub\\.example\\.com$")];
      expect(
        policyAllowsAbsoluteHttp(
          subdomainOps,
          "http://sub.example.com/api",
          "sub.example.com",
        ),
      ).toBe(true);
      expect(policyAllowsConnect(subdomainOps, "sub.example.com", 443)).toBe(
        true,
      );
      expect(
        policyAllowsAbsoluteHttp(
          subdomainOps,
          "http://example.com/api",
          "example.com",
        ),
      ).toBe(false);
    });
  });

  it("allows CONNECT only for https-steered hosts", () => {
    const httpSteer = [requestBodyOp("^http://allowed\\.example/")];
    expect(
      policyAllowsAbsoluteHttp(
        httpSteer,
        "http://allowed.example/pinned",
        "allowed.example",
      ),
    ).toBe(true);
    expect(policyAllowsConnect(httpSteer, "allowed.example", 443)).toBe(false);

    const httpsSteer = [requestBodyOp("^https://allowed\\.example/")];
    expect(policyAllowsConnect(httpsSteer, "allowed.example", 443)).toBe(true);
    expect(
      policyAllowsAbsoluteHttp(
        httpsSteer,
        "https://allowed.example/pinned",
        "allowed.example",
      ),
    ).toBe(false);
  });
});
