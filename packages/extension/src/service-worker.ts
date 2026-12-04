import {
  computeBadge,
  computeRuleStatuses,
  isAbsoluteMockFileRoot,
  type NativeRuntimePhase,
  ProjectRepository,
  type RuleInstallerAdapter,
  type StorageAdapter,
} from "@rogatio/browser-core";
import { compileProject, type RogatioOperation } from "@rogatio/compiler";
import {
  buildAssistSystemPrompt,
  defaultAssistGroupId,
  MAX_AI_ASSIST_ENVELOPE_BYTES,
  mergeProposalIntoProject,
  parseAIProposal,
  repairProposalIntoProject,
} from "./ai-assist.js";
import {
  HTTP_METHODS,
  PROJECT_VERSION,
  RESOURCE_TYPES,
  validateProjectDetailed,
} from "./browser-schema.js";
import type { ChromeApi } from "./chrome.js";
import {
  type ExtensionDiagnostic,
  extensionDiagnostic,
} from "./diagnostics.js";
import type { DnrInstallError, DnrInstallerWithMatchIndex } from "./dnr.js";
import {
  buildDoctorRequestMetadata,
  doctorReportFromReply,
} from "./doctor-report.js";
import { runExtensionDryRun } from "./dry-run-command.js";
import {
  isNativeHostOriginForbiddenMessage,
  nativeHostOriginMismatchMessage,
} from "./extension-id.js";
import type { NativeEnvelope, NativeEnvelopeInput } from "./native-session.js";
import {
  type NativeRuntimeConfig,
  requestAIComplete,
  requestAIStatus,
  startNativeSession,
  stopNativeSession,
} from "./native-session.js";
import { type ExtensionRequest, parseRequest } from "./protocol.js";
import {
  isRequestBodySteerable,
  projectSourceCondition,
} from "./source-projection.js";
import {
  classifyNativeFailure,
  cliVersionFromMetadata,
  combinedDiagnosticsValue,
  type NativeConnectCode,
} from "./ui-doctor.js";
import { collectExtensionDoctor } from "./ui-doctor-browser.js";

function installerWithMatchIndex(
  installer: RuleInstallerAdapter,
): DnrInstallerWithMatchIndex | undefined {
  const candidate = installer as DnrInstallerWithMatchIndex;
  return typeof candidate.hydrateInstalled === "function"
    ? candidate
    : undefined;
}

function takeDnrInstallErrors(
  installer: RuleInstallerAdapter,
): readonly DnrInstallError[] {
  const candidate = installer as DnrInstallerWithMatchIndex;
  return typeof candidate.takeInstallErrors === "function"
    ? candidate.takeInstallErrors()
    : [];
}

export interface ExtensionApplicationOptions {
  readonly storage: StorageAdapter;
  readonly installer: RuleInstallerAdapter;
  readonly badge?: (value: {
    readonly text: string;
    readonly attention: boolean;
  }) => Promise<void>;
  readonly generateId?: () => string;
  readonly now?: () => number;
  readonly extensionId?: string;
  /**
   * Chrome adapter for session body-marker install (match logging).
   * When set, native-session start/stop owns markers + index merge.
   * Strip path is not claimed by production. Markers install only when
   * `runtimeStripPathAvailable` is explicitly true (fail-closed; no F17
   * capability mint).
   */
  readonly chromeApi?: ChromeApi;
  /**
   * Opt-in: must be explicitly `true` to install markers.
   * Default / omit → no install (fail-closed until live strip routing exists).
   */
  readonly runtimeStripPathAvailable?: boolean;
  readonly nativeRuntime?: {
    start(config: NativeRuntimeConfig): Promise<{
      readonly state: NativeRuntimePhase | "unsupported";
      readonly message?: string;
      readonly proxy?: {
        readonly host: string;
        readonly port: number;
        readonly responseBodyToken?: string;
      };
    }>;
    stop(): Promise<{ readonly state: NativeRuntimePhase | "unsupported" }>;
    status(): Promise<{ readonly state: NativeRuntimePhase | "unsupported" }>;
    sendPolicy(frames: Uint8Array[]): Promise<void>;
    /** Envelope protocol to the consolidated native host (spec REQ-001). */
    send?(
      envelope: NativeEnvelopeInput,
      timeoutMs?: number,
    ): Promise<NativeEnvelope>;
    /** Chrome's last connectNative error message, if any. */
    lastConnectError?(): string | null;
  };
}

type StateProjection = {
  readonly statuses: readonly Record<string, unknown>[];
  readonly badge: { readonly text: string; readonly attention: boolean };
};

type Success = { readonly ok: true; readonly value?: unknown };
type Failure = {
  readonly ok: false;
  readonly diagnostic: ExtensionDiagnostic;
  readonly kind?: "conflict";
  readonly current?: unknown;
  readonly diagnostics?: readonly {
    readonly code: string;
    readonly severity: "error";
    readonly path: string;
    readonly message: string;
  }[];
};
export type ApplicationResponse = Success | Failure;

function failure(
  code: ExtensionDiagnostic["code"],
  params: Readonly<Record<string, unknown>> = {},
): Failure {
  return { ok: false, diagnostic: extensionDiagnostic(code, params) };
}

function conflict(current: unknown): Failure {
  return {
    ok: false,
    kind: "conflict",
    current,
    diagnostic: extensionDiagnostic("extension.conflict"),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nativeHostMissingMessage(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return (
    message.includes("extension.native-host-missing") ||
    message.includes("Specified native messaging host not found")
  );
}

const MAX_AI_PROMPT_LENGTH = 4000;
const AI_GENERATION_EXAMPLE = {
  version: 2,
  name: "Docs redirect",
  groups: [
    {
      id: "grp-docs",
      name: "Docs",
      rules: [
        {
          id: "rule-docs",
          name: "Redirect docs",
          source: {
            key: "url",
            operator: "regex",
            value: "^https://example\\.com/docs",
          },
          resourceTypes: ["main_frame"],
          priority: 100,
          type: "redirect",
          redirect: { destination: "https://example.com/guide" },
        },
      ],
    },
  ],
} as const;
const AI_GENERATION_SYSTEM_PROMPT = [
  "You are an expert Rogatio rule author.",
  "Return ONLY one JSON object: a complete Rogatio version-2 project. No markdown, no wrapper key, no commentary.",
  "Required project keys: version (integer 2), name (non-empty string), groups (array). Optional: description. No other project keys.",
  "Do not put a rules array on the project root. Rules belong inside groups.",
  "Each group requires id, name, and rules. No other group keys. Do not include origins.",
  "Each rule requires id, name, source, resourceTypes, priority, and type.",
  "id matches ^[A-Za-z0-9][A-Za-z0-9._-]*$ and is at most 64 characters. name is at most 100 characters.",
  'source is {"key":"url"|"host","operator":"regex","value":"<ECMAScript regex, no flags, max 2048 characters>"}.',
  `resourceTypes is a non-empty array containing only these values: ${RESOURCE_TYPES.join(", ")}. Prefer ["main_frame"] for page navigations and ["xmlhttprequest"] for API calls. Do not emit fetch, manifest, or any type outside that list.`,
  "priority is an integer from 1 to 1000. Use 100 unless the user asks otherwise.",
  'type is "redirect", "query", "header", "response-body", or "request-body".',
  "redirect rules also require redirect: {destination: absolute http or https URL with no credentials}.",
  'query rules require action: {"type":"query","params":[{"name":"...","value":"..."}]}.',
  'header rules require headerDirection "request" or "response", headerOperation "set", "append", or "remove", headerName, and headerValue when the operation is set or append.',
  'response-body rules require responseBody: {"mode":"replace","body":"..."} or {"mode":"regex","replacements":[{"pattern":"...","replacement":"..."}]}.',
  `request-body rules require method (${HTTP_METHODS.join(", ")}), resourceTypes, and requestBody: {"mode":"replace","body":"..."} or {"mode":"regex","pattern":"...","replacement":"..."}.`,
  "Do not emit urlRegex, origins, kind, explanation, match, or credentials.",
  `Example: ${JSON.stringify(AI_GENERATION_EXAMPLE)}`,
].join(" ");

const MOCK_FILE_DIAGNOSTICS = {
  "runtime.file-denied": "extension.mock-file-denied",
  "runtime.file-race-rejected": "extension.mock-file-race",
  "runtime.size-limit": "extension.mock-size-limit",
  "runtime.platform-unsupported": "extension.mock-platform-unsupported",
} as const;

function operationStatuses(
  operations: readonly RogatioOperation[],
  installedRuleIds: readonly string[],
  enabledGroupIds: readonly string[],
  nativePhase: NativeRuntimePhase | "unsupported",
  dnrInstallErrors: readonly DnrInstallError[] = [],
  mockFileErrors: ReadonlyMap<string, string> = new Map(),
  hasMockFileRoot = false,
): readonly Record<string, unknown>[] {
  const statuses = computeRuleStatuses({
    operations,
    enabledGroupIds,
    installedRuleIds,
  });
  return statuses.map((status): Record<string, unknown> => {
    const operation = operations.find(
      (candidate) =>
        candidate.ruleId === status.ruleId &&
        candidate.groupId === status.groupId,
    );
    if (!operation) return { ...status };

    if (
      operation.kind === "redirect" ||
      operation.kind === "query" ||
      operation.kind === "header" ||
      operation.kind === "request-body" ||
      operation.kind === "response-body"
    ) {
      if (!projectSourceCondition(operation.matcher).projectable) {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "error",
          diagnostics: [extensionDiagnostic("extension.source-unprojectable")],
        };
      }
    }

    const dnrInstallError = dnrInstallErrors.find(
      (error) => error.ruleId === status.ruleId,
    );
    if (dnrInstallError && status.status === "error") {
      return {
        ...status,
        diagnostics: [
          extensionDiagnostic("extension.dnr-error", {
            ruleId: dnrInstallError.ruleId,
            reason: dnrInstallError.message,
          }),
        ],
      };
    }
    if (operation.kind === "matcher") {
      if (status.status === "active" || status.status === "error") {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "unsupported",
          diagnostics: [extensionDiagnostic("extension.unsupported")],
        };
      }
      return { ...status };
    }
    if (
      operation.kind === "request-body" ||
      operation.kind === "response-body"
    ) {
      if (status.status === "disabled") return { ...status };
      if (nativePhase === "unsupported") {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "unsupported",
          diagnostics: [extensionDiagnostic("extension.unsupported")],
        };
      }
      if (
        operation.kind === "request-body" &&
        !isRequestBodySteerable(operation.matcher)
      ) {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "needs runtime",
          diagnostics: [extensionDiagnostic("runtime.pac-unroutable")],
        };
      }
      if (nativePhase !== "started") {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "needs runtime",
        };
      }
      return {
        groupId: status.groupId,
        ruleId: status.ruleId,
        status: "active",
      };
    }
    if (operation.kind === "mock") {
      if (status.status === "disabled") return { ...status };
      if (
        nativePhase === "unsupported" ||
        !projectSourceCondition(operation.matcher).projectable
      ) {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "unsupported",
          diagnostics: [extensionDiagnostic("extension.unsupported")],
        };
      }
      if (
        typeof operation.mock.file === "string" &&
        operation.mock.file.length > 0 &&
        !hasMockFileRoot
      ) {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "needs root directory",
        };
      }
      const fileCode = mockFileErrors.get(operation.ruleId);
      const fileDiagnostic =
        fileCode !== undefined
          ? MOCK_FILE_DIAGNOSTICS[
              fileCode as keyof typeof MOCK_FILE_DIAGNOSTICS
            ]
          : undefined;
      if (fileDiagnostic !== undefined) {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "error",
          diagnostics: [extensionDiagnostic(fileDiagnostic)],
        };
      }
      if (nativePhase === "failed" || nativePhase === "stop-failed") {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "error",
          diagnostics: [extensionDiagnostic("extension.install-failed")],
        };
      }
      if (nativePhase !== "started") {
        return {
          groupId: status.groupId,
          ruleId: status.ruleId,
          status: "needs runtime",
        };
      }
      return {
        groupId: status.groupId,
        ruleId: status.ruleId,
        status: "active",
      };
    }
    if (operation.kind === "header" && status.status === "active") {
      return {
        groupId: status.groupId,
        ruleId: status.ruleId,
        status: "active",
      };
    }
    return { ...status };
  });
}

export interface ExtensionApplication {
  handle(value: unknown): Promise<ApplicationResponse>;
  /** Resolves when serialized native lifecycle commands have finished. */
  whenNativeLifecycleIdle(): Promise<void>;
}

export function createExtensionApplication(
  options: ExtensionApplicationOptions,
): ExtensionApplication {
  const repository = new ProjectRepository({
    storage: options.storage,
    generateId: options.generateId,
    now: options.now,
  });
  let nativePhase: NativeRuntimePhase | "unsupported" = options.nativeRuntime
    ? "stopped"
    : "unsupported";
  let nativeRuntimeError: string | null = null;
  /** Bumped on active-project mutations so in-flight starts abort after completion. */
  let nativeStartGeneration = 0;
  const serializedNativeLifecycleCommands = new Set<string>([
    "start-native-runtime",
    "stop-native-runtime",
    "import-project",
    "create-project",
    "save-project",
    "set-group-enabled",
    "set-mock-file-root",
    "switch-project",
    "remove-project",
  ]);
  let nativeLifecycleMutex: Promise<void> = Promise.resolve();
  let nativeLifecycleMutexRelease: (() => void) | undefined;

  async function acquireNativeLifecycle(): Promise<void> {
    const waitFor = nativeLifecycleMutex;
    let release!: () => void;
    nativeLifecycleMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await waitFor;
    nativeLifecycleMutexRelease = release;
  }

  function releaseNativeLifecycle(): void {
    const release = nativeLifecycleMutexRelease;
    nativeLifecycleMutexRelease = undefined;
    release?.();
  }

  function withNativeLifecycle<T>(task: () => Promise<T>): Promise<T> {
    return (async () => {
      await acquireNativeLifecycle();
      try {
        return await task();
      } finally {
        releaseNativeLifecycle();
      }
    })();
  }
  /** True after `startNativeSession` succeeds until teardown completes. */
  let nativeSessionLive = false;
  let pendingProjectId: string | null = null;
  const mockFileErrors = new Map<string, string>();
  /** Save clears the overlay until the next host start or stop. */
  let ignoreHostMockFileErrors = false;

  async function getActiveProjectForNativeSession(): Promise<{
    data: unknown;
    enabledGroupIds: readonly string[];
    fileRoot?: string;
  } | null> {
    const current = await repository.state();
    if (!current.ok) return null;
    const projectId = current.value.activeProjectId;
    if (!projectId) return null;
    const project = current.value.projects[projectId];
    if (!project) return null;
    return {
      data: project.data,
      enabledGroupIds: project.enabledGroupIds,
      ...(typeof project.mockFileRoot === "string"
        ? { fileRoot: project.mockFileRoot }
        : {}),
    };
  }

  type ActiveProjectNativeFingerprint = {
    readonly projectId: string;
    readonly revision: number;
    readonly enabledGroupIds: readonly string[];
  };

  function enabledGroupIdsEqual(
    left: readonly string[],
    right: readonly string[],
  ): boolean {
    if (left.length !== right.length) return false;
    const a = [...left].sort();
    const b = [...right].sort();
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
    return true;
  }

  async function fingerprintActiveProject(): Promise<ActiveProjectNativeFingerprint | null> {
    const current = await repository.state();
    if (!current.ok) return null;
    const projectId = current.value.activeProjectId;
    if (!projectId) return null;
    const project = current.value.projects[projectId];
    if (!project) return null;
    return {
      projectId,
      revision: project.revision,
      enabledGroupIds: project.enabledGroupIds,
    };
  }

  function activeProjectNativeFingerprintChanged(
    before: ActiveProjectNativeFingerprint,
    after: ActiveProjectNativeFingerprint | null,
  ): boolean {
    if (after === null) return true;
    if (before.projectId !== after.projectId) return true;
    if (before.revision !== after.revision) return true;
    return !enabledGroupIdsEqual(before.enabledGroupIds, after.enabledGroupIds);
  }

  /**
   * After a storage mutation, tear down a live native session when the active
   * project's revision or enablement changed. Also invalidates in-flight starts.
   */
  async function afterActiveProjectMutation(
    before: ActiveProjectNativeFingerprint | null,
    options?: { readonly clearMockOverlay?: boolean },
  ): Promise<void> {
    if (before === null) return;
    const after = await fingerprintActiveProject();
    if (!activeProjectNativeFingerprintChanged(before, after)) return;
    nativeStartGeneration += 1;
    if (options?.clearMockOverlay === true) {
      ignoreHostMockFileErrors = true;
      mockFileErrors.clear();
    }
    await tearDownLiveNativeSession();
  }

  /** Immutable session: stop PAC, proxy listener, and response-body redirects. */
  async function tearDownLiveNativeSession(): Promise<void> {
    const needsTeardown =
      nativeSessionLive ||
      nativePhase === "started" ||
      nativePhase === "starting" ||
      nativePhase === "stop-failed";
    if (!needsTeardown || options.nativeRuntime === undefined) {
      return;
    }
    const result = await stopNativeSession({
      extensionId: options.extensionId ?? "",
      nativeRuntime: options.nativeRuntime,
      getProject: getActiveProjectForNativeSession,
      bodyMarkers:
        options.chromeApi === undefined
          ? undefined
          : {
              api: options.chromeApi,
              runtimeStripPathAvailable:
                options.runtimeStripPathAvailable === true,
            },
    });
    nativeSessionLive = false;
    if (!result.ok) {
      nativePhase = "stop-failed";
      nativeRuntimeError = result.reason;
      return;
    }
    nativePhase = "stopped";
    nativeRuntimeError = null;
    ignoreHostMockFileErrors = false;
    mockFileErrors.clear();
  }

  async function abandonStaleStart(
    startGeneration: number,
  ): Promise<ApplicationResponse> {
    if (startGeneration !== nativeStartGeneration) {
      await tearDownLiveNativeSession();
      return state();
    }
    return state();
  }

  async function tearDownStartAttempt(
    startGeneration: number,
  ): Promise<ApplicationResponse> {
    if (startGeneration !== nativeStartGeneration) {
      await tearDownLiveNativeSession();
      return state();
    }
    await tearDownLiveNativeSession();
    if (nativePhase === "stop-failed") {
      return failure("extension.native-runtime-transition", {
        reason:
          nativeRuntimeError ??
          "The native runtime could not be stopped; click Stop runtime and try again.",
      });
    }
    return state();
  }

  async function handleStartNativeRuntime(): Promise<ApplicationResponse> {
    const nativeRuntime = options.nativeRuntime;
    const extensionId = options.extensionId;
    if (nativeRuntime === undefined || extensionId === undefined) {
      return failure("extension.native-runtime-unavailable");
    }

    type StartPrep =
      | { readonly kind: "failure"; readonly response: ApplicationResponse }
      | {
          readonly kind: "ready";
          readonly startGeneration: number;
          readonly projectData: unknown;
          readonly enabledGroupIds: readonly string[];
          readonly mockFileRoot?: string;
        };

    let prep: StartPrep;
    await acquireNativeLifecycle();
    try {
      console.log("[rogatio] start-native-runtime invoked");
      const current = await repository.state();
      if (!current.ok) {
        console.log("[rogatio] storage failed");
        prep = {
          kind: "failure",
          response: failure("extension.storage-failed"),
        };
      } else {
        const projectId = current.value.activeProjectId;
        const project = projectId
          ? current.value.projects[projectId]
          : undefined;
        if (projectId && !project) {
          console.log("[rogatio] project not found:", projectId);
          prep = { kind: "failure", response: failure("extension.not-found") };
        } else {
          const projectData = project?.data ?? {
            version: PROJECT_VERSION,
            name: "Untitled project",
            groups: [],
          };
          const enabledGroupIds = project?.enabledGroupIds ?? [];
          console.log(
            "[rogatio] compiling project:",
            project ? project.data?.name : "(empty)",
          );
          const compileResult = compileProject(projectData);
          if (!compileResult.ok) {
            console.log("[rogatio] compile failed");
            prep = {
              kind: "failure",
              response: failure("extension.storage-failed"),
            };
          } else if (nativePhase === "starting") {
            prep = {
              kind: "failure",
              response: failure("extension.native-runtime-transition", {
                reason:
                  "The native runtime is already starting; wait for it to finish or stop it first.",
              }),
            };
          } else if (nativePhase === "stop-failed") {
            await tearDownLiveNativeSession();
            if (nativePhase === "stop-failed") {
              prep = {
                kind: "failure",
                response: failure("extension.native-runtime-transition", {
                  reason:
                    nativeRuntimeError ??
                    "The native runtime could not be stopped; click Stop runtime and try again.",
                }),
              };
            } else {
              nativeStartGeneration += 1;
              const startGeneration = nativeStartGeneration;
              nativePhase = "starting";
              nativeRuntimeError = null;
              prep = {
                kind: "ready",
                startGeneration,
                projectData,
                enabledGroupIds,
                ...(typeof project?.mockFileRoot === "string"
                  ? { mockFileRoot: project.mockFileRoot }
                  : {}),
              };
            }
          } else {
            nativeStartGeneration += 1;
            const startGeneration = nativeStartGeneration;
            nativePhase = "starting";
            nativeRuntimeError = null;
            prep = {
              kind: "ready",
              startGeneration,
              projectData,
              enabledGroupIds,
              ...(typeof project?.mockFileRoot === "string"
                ? { mockFileRoot: project.mockFileRoot }
                : {}),
            };
          }
        }
      }
    } finally {
      releaseNativeLifecycle();
    }

    if (prep.kind === "failure") return prep.response;

    const { startGeneration, projectData, enabledGroupIds, mockFileRoot } =
      prep;
    console.log("[rogatio] starting native session, extensionId:", extensionId);
    let sessionResult: Awaited<ReturnType<typeof startNativeSession>>;
    try {
      sessionResult = await startNativeSession({
        extensionId,
        nativeRuntime,
        getProject: async () => ({
          data: projectData,
          enabledGroupIds,
          ...(typeof mockFileRoot === "string"
            ? { fileRoot: mockFileRoot }
            : {}),
        }),
        bodyMarkers:
          options.chromeApi === undefined
            ? undefined
            : {
                api: options.chromeApi,
                runtimeStripPathAvailable:
                  options.runtimeStripPathAvailable === true,
              },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      await acquireNativeLifecycle();
      try {
        if (startGeneration !== nativeStartGeneration) {
          return await abandonStaleStart(startGeneration);
        }
        nativeSessionLive = false;
        await tearDownLiveNativeSession();
        if (startGeneration !== nativeStartGeneration) {
          return await abandonStaleStart(startGeneration);
        }
        if (nativePhase === "stop-failed") {
          return failure("extension.native-runtime-transition", {
            reason:
              nativeRuntimeError ??
              "The native runtime could not be stopped; click Stop runtime and try again.",
          });
        }
        if (nativePhase === "stopped") {
          return state();
        }
        if (isNativeHostOriginForbiddenMessage(message)) {
          nativePhase = "failed";
          nativeRuntimeError = nativeHostOriginMismatchMessage(extensionId);
          return failure("extension.native-host-origin-forbidden", {
            reason: nativeRuntimeError,
          });
        }
        nativePhase = "failed";
        nativeRuntimeError =
          nativeRuntime.lastConnectError?.() ??
          (error instanceof Error
            ? error.message
            : "The native runtime failed before it could start.");
        return failure("extension.native-runtime-transition", {
          reason: nativeRuntimeError,
        });
      } finally {
        releaseNativeLifecycle();
      }
    }

    await acquireNativeLifecycle();
    try {
      console.log("[rogatio] session result:", JSON.stringify(sessionResult));
      if (!sessionResult.ok) {
        nativeSessionLive = false;
        if (startGeneration !== nativeStartGeneration) {
          return await abandonStaleStart(startGeneration);
        }
        await tearDownLiveNativeSession();
        if (startGeneration !== nativeStartGeneration) {
          return await abandonStaleStart(startGeneration);
        }
        if (sessionResult.reason === "native-runtime-stop-failed") {
          nativePhase = "stop-failed";
          nativeRuntimeError = sessionResult.reason;
          return failure("extension.native-runtime-transition", {
            reason: nativeRuntimeError,
          });
        }
        nativePhase = "failed";
        if (sessionResult.reason === "extension.native-host-origin-forbidden") {
          nativeRuntimeError = nativeHostOriginMismatchMessage(extensionId);
          return failure("extension.native-host-origin-forbidden", {
            reason: nativeRuntimeError,
          });
        }
        nativeRuntimeError =
          nativeRuntime.lastConnectError?.() ?? sessionResult.reason;
        if (sessionResult.reason === "extension.native-host-missing") {
          return failure("extension.native-host-missing", {
            reason: nativeRuntimeError,
          });
        }
        if (sessionResult.reason === "extension.request-body-needs-trust") {
          return failure("extension.request-body-needs-trust", {
            reason: nativeRuntimeError,
          });
        }
        return failure("extension.native-runtime-transition", {
          reason: nativeRuntimeError,
        });
      }

      nativeSessionLive = true;
      if (startGeneration !== nativeStartGeneration) {
        return await tearDownStartAttempt(startGeneration);
      }
      nativePhase = "started";
      nativeRuntimeError = null;
      ignoreHostMockFileErrors = false;
      return state();
    } finally {
      releaseNativeLifecycle();
    }
  }

  async function refreshMockFileErrors(): Promise<void> {
    if (
      ignoreHostMockFileErrors ||
      nativePhase !== "started" ||
      options.nativeRuntime?.send === undefined
    ) {
      if (nativePhase !== "started") mockFileErrors.clear();
      return;
    }
    try {
      const reply = await options.nativeRuntime.send({
        protocol: "v1",
        type: "runtime.status",
        timestamp: options.now?.() ?? Date.now(),
        metadata: {},
      });
      const listed = reply.metadata.mockFileErrors;
      mockFileErrors.clear();
      if (!Array.isArray(listed)) return;
      for (const entry of listed) {
        if (
          typeof entry !== "object" ||
          entry === null ||
          Array.isArray(entry)
        ) {
          continue;
        }
        const record = entry as {
          ruleId?: unknown;
          code?: unknown;
          message?: unknown;
        };
        if (
          typeof record.ruleId !== "string" ||
          typeof record.code !== "string"
        ) {
          continue;
        }
        if (!(record.code in MOCK_FILE_DIAGNOSTICS)) continue;
        mockFileErrors.set(record.ruleId, record.code);
      }
    } catch {
      // Keep the last overlay when the host cannot answer.
    }
  }

  /**
   * The DNR-managed operation set for the active project. Browser-side
   * redirect/query/header rules stay installed across start and stop.
   */
  function dnrManagedOps(
    operations: readonly RogatioOperation[],
    enabledGroupIds: readonly string[],
  ): readonly RogatioOperation[] {
    const enabled = new Set(enabledGroupIds);
    return operations.filter((operation) => {
      if (
        operation.kind === "redirect" ||
        operation.kind === "query" ||
        operation.kind === "header"
      ) {
        return (
          enabled.has(operation.groupId) &&
          projectSourceCondition(operation.matcher).projectable
        );
      }
      return false;
    });
  }

  async function projectState(envelope: {
    readonly activeProjectId: string | null;
    readonly projects: Readonly<
      Record<
        string,
        {
          readonly data: unknown;
          readonly enabledGroupIds: readonly string[];
          readonly mockFileRoot?: string;
        }
      >
    >;
  }): Promise<StateProjection> {
    if (envelope.activeProjectId === null) {
      const badge = { text: "", attention: false };
      await options.badge?.(badge);
      return { statuses: [], badge };
    }
    const project = envelope.projects[envelope.activeProjectId];
    if (!project) {
      const badge = { text: "", attention: false };
      await options.badge?.(badge);
      return { statuses: [], badge };
    }
    const compiled = compileProject(project.data);
    if (!compiled.ok) {
      const badge = { text: "", attention: true };
      await options.badge?.(badge);
      return { statuses: [], badge };
    }
    const matchIndexInstaller = installerWithMatchIndex(options.installer);
    if (matchIndexInstaller !== undefined) {
      // ADR 0008: warm cold tracked before reporting installed ids.
      await matchIndexInstaller.hydrateInstalled(compiled.operations);
    }
    let installedRuleIds: string[] = [];
    try {
      const installed = await options.installer.current();
      installedRuleIds = installed.map((operation) => operation.ruleId);
    } catch {
      installedRuleIds = [];
    }
    // Keep redirect/query/header DNR in sync on every state projection (not
    // only on set-group-enabled), so import+enable and permission seed races
    // still land. Body rules never enter this installer path.
    let dnrInstallErrors: readonly DnrInstallError[] = [];
    try {
      const desiredDnrOps = dnrManagedOps(
        compiled.operations,
        project.enabledGroupIds,
      );
      const currentlyInstalled = await options.installer.current();
      const currentDnr = currentlyInstalled.filter(
        (operation) =>
          operation.kind === "redirect" ||
          operation.kind === "query" ||
          operation.kind === "header",
      );
      const desiredIds = new Set(
        desiredDnrOps.map((operation) => operation.ruleId),
      );
      const currentIds = new Set(
        currentDnr.map((operation) => operation.ruleId),
      );
      const sameSet =
        desiredIds.size === currentIds.size &&
        [...desiredIds].every((id) => currentIds.has(id));
      if (!sameSet) {
        await options.installer.install(desiredDnrOps);
        dnrInstallErrors = takeDnrInstallErrors(options.installer);
      }
      const installedAfter = await options.installer.current();
      installedRuleIds = [
        ...new Set([
          ...installedRuleIds,
          ...installedAfter.map((operation) => operation.ruleId),
        ]),
      ];
    } catch {
      // Install failure surfaces as rule-not-installed / error statuses below.
      dnrInstallErrors = takeDnrInstallErrors(options.installer);
    }
    await refreshMockFileErrors();
    const statuses = operationStatuses(
      compiled.operations,
      installedRuleIds,
      project.enabledGroupIds,
      nativePhase,
      dnrInstallErrors,
      mockFileErrors,
      typeof project.mockFileRoot === "string" &&
        project.mockFileRoot.length > 0,
    );
    const badgeStatuses = statuses.map((status) => ({
      groupId: String(status.groupId),
      ruleId: String(status.ruleId),
      status: status.status as
        | "active"
        | "disabled"
        | "needs runtime"
        | "needs root directory"
        | "unsupported"
        | "error",
    }));
    const badge = computeBadge(badgeStatuses);
    await options.badge?.(badge);
    return { statuses, badge };
  }

  async function state(): Promise<ApplicationResponse> {
    const result = await repository.state();
    if (!result.ok) return failure("extension.storage-failed");
    const projection = await projectState(result.value);
    return {
      ok: true,
      value: {
        ...result.value,
        ruleStatuses: projection.statuses,
        badge: projection.badge,
        nativeRuntimeState: { phase: nativePhase },
        nativeRuntimeError,
      },
    };
  }

  async function readDoctorRuleFacts(): Promise<{
    readonly active: boolean;
    readonly readable: boolean;
    readonly project: unknown | null;
    readonly enabledGroupIds: readonly string[];
    readonly statuses: readonly {
      readonly ruleId: string;
      readonly status: string;
    }[];
  }> {
    const empty = {
      active: false,
      readable: true,
      project: null,
      enabledGroupIds: [],
      statuses: [],
    };
    const current = await repository.state();
    if (!current.ok || current.value.activeProjectId === null) return empty;
    const project = current.value.projects[current.value.activeProjectId];
    if (!project) return empty;
    try {
      const enabledGroupIds = Array.isArray(project.enabledGroupIds)
        ? project.enabledGroupIds.map((id) => String(id))
        : [];
      const compiled = compileProject(project.data);
      if (!compiled.ok) {
        return {
          active: true,
          readable: false,
          project: project.data,
          enabledGroupIds,
          statuses: [],
        };
      }
      let installedRuleIds: string[] = [];
      try {
        const installed = await options.installer.current();
        installedRuleIds = installed.map((operation) => operation.ruleId);
      } catch {
        installedRuleIds = [];
      }
      const raw = operationStatuses(
        compiled.operations,
        installedRuleIds,
        enabledGroupIds,
        nativePhase,
        [],
        mockFileErrors,
        typeof project.mockFileRoot === "string" &&
          project.mockFileRoot.length > 0,
      );
      return {
        active: true,
        readable: true,
        project: project.data,
        enabledGroupIds,
        statuses: raw.map((status) => ({
          ruleId: typeof status.ruleId === "string" ? status.ruleId : "",
          status: typeof status.status === "string" ? status.status : "",
        })),
      };
    } catch {
      let data: unknown = null;
      try {
        data = project.data;
      } catch {
        data = null;
      }
      return {
        active: true,
        readable: false,
        project: data,
        enabledGroupIds: [],
        statuses: [],
      };
    }
  }

  async function handleRequest(
    request: ExtensionRequest,
  ): Promise<ApplicationResponse> {
    const data = request as Record<string, unknown>;
    if (request.command === "get-state" || request.command === "refresh") {
      return state();
    }
    if (request.command === "dry-run") {
      const project = data.project;
      if (
        typeof project !== "object" ||
        project === null ||
        Array.isArray(project) ||
        !Array.isArray(data.cases)
      ) {
        return failure("extension.invalid-message");
      }
      const outcome = runExtensionDryRun(project, data.cases, data.options);
      if (!outcome.ok) {
        return {
          ok: false,
          diagnostic: extensionDiagnostic("extension.project-invalid"),
          diagnostics: outcome.diagnostics,
        };
      }
      return { ok: true, value: outcome.result };
    }
    if (request.command === "check-ai-support") {
      if (
        !options.nativeRuntime ||
        !options.extensionId ||
        nativePhase !== "started" ||
        !options.nativeRuntime.send
      ) {
        return { ok: true, value: { supported: false, reported: false } };
      }
      const report = await requestAIStatus({
        extensionId: options.extensionId,
        nativeRuntime: options.nativeRuntime,
        getProject: async () => null,
      });
      if (report === null) {
        return { ok: true, value: { supported: false, reported: false } };
      }
      if (!report.configured) {
        return { ok: true, value: { supported: false, reported: true } };
      }
      return {
        ok: true,
        value: {
          supported: true,
          reported: true,
          providerUrl: report.providerUrl,
          model: report.model,
        },
      };
    }
    if (request.command === "generate-project") {
      const prompt = stringValue(data.prompt)?.trim();
      if (!prompt || prompt.length > MAX_AI_PROMPT_LENGTH) {
        return failure("extension.ai-invalid-prompt");
      }
      if (
        !options.nativeRuntime ||
        !options.extensionId ||
        nativePhase !== "started" ||
        !options.nativeRuntime.send
      ) {
        return failure("extension.ai-unavailable");
      }
      const aiResponse = await requestAIComplete(
        {
          extensionId: options.extensionId,
          nativeRuntime: options.nativeRuntime,
          getProject: async () => null,
        },
        [
          { role: "system", content: AI_GENERATION_SYSTEM_PROMPT },
          { role: "user", content: prompt },
        ],
        "",
        0.2,
        { type: "json_object" },
      );
      if (!aiResponse) return failure("extension.ai-generation-failed");
      let generated: unknown;
      try {
        generated = JSON.parse(aiResponse.metadata.content) as unknown;
      } catch {
        return failure("extension.ai-invalid-response");
      }
      const validation = validateProjectDetailed(generated);
      if (!validation.valid) return failure("extension.ai-invalid-project");
      const compiled = compileProject(validation.data);
      if (!compiled.ok) return failure("extension.ai-invalid-project");
      return { ok: true, value: structuredClone(validation.data) };
    }
    if (request.command === "ai-assist") {
      const kind = stringValue(data.kind);
      const prompt = stringValue(data.prompt)?.trim();
      if (
        (kind !== "generate" && kind !== "fix" && kind !== "explain") ||
        !prompt ||
        prompt.length > MAX_AI_PROMPT_LENGTH
      ) {
        return failure("extension.ai-invalid-prompt");
      }
      if (
        !options.nativeRuntime ||
        !options.extensionId ||
        nativePhase !== "started" ||
        !options.nativeRuntime.send
      ) {
        return failure("extension.ai-unavailable");
      }
      const context = data.context;
      if (
        typeof context !== "object" ||
        context === null ||
        Array.isArray(context) ||
        typeof (context as { project?: unknown }).project !== "object" ||
        (context as { project?: unknown }).project === null
      ) {
        return failure("extension.ai-invalid-prompt");
      }
      const project = (context as { project: Record<string, unknown> }).project;
      const contextRecord = context as Record<string, unknown>;
      const activeGroupId = Object.hasOwn(contextRecord, "activeGroupId")
        ? stringValue(contextRecord.activeGroupId)
        : undefined;
      const fallbackGroupId = defaultAssistGroupId(project, activeGroupId);
      const systemPrompt = buildAssistSystemPrompt(project, activeGroupId);
      const diagnostics = (context as { diagnostics?: unknown }).diagnostics;
      let userContent = prompt;
      if (kind === "fix" && Array.isArray(diagnostics)) {
        userContent = `Fix validation errors for this Assist request.\nPrompt: ${prompt}\nDiagnostics: ${JSON.stringify(diagnostics)}`;
      }
      const messages = [
        { role: "system" as const, content: systemPrompt },
        { role: "user" as const, content: userContent },
      ];
      const envelopeProbe = {
        protocol: "v1",
        type: "ai.complete",
        requestId: "size-probe",
        timestamp: Date.now(),
        metadata: {
          messages,
          model: "",
          temperature: 0.2,
          responseFormat: { type: "json_object" },
        },
      };
      const envelopeBytes = new TextEncoder().encode(
        JSON.stringify(envelopeProbe),
      ).length;
      if (envelopeBytes > MAX_AI_ASSIST_ENVELOPE_BYTES) {
        return failure("extension.ai-request-too-large");
      }
      const aiResponse = await requestAIComplete(
        {
          extensionId: options.extensionId,
          nativeRuntime: options.nativeRuntime,
          getProject: async () => null,
        },
        messages,
        "",
        0.2,
        { type: "json_object" },
      );
      if (!aiResponse) return failure("extension.ai-assist-failed");
      let parsed: unknown;
      try {
        parsed = JSON.parse(aiResponse.metadata.content) as unknown;
      } catch {
        return failure("extension.ai-invalid-response");
      }
      const proposal = parseAIProposal(parsed, fallbackGroupId);
      if (!proposal) return failure("extension.ai-invalid-response");
      // Fix requests validate the repaired project (the offending rules are
      // replaced by the proposal); other requests validate the append merge.
      const merged =
        kind === "fix" && Array.isArray(diagnostics)
          ? repairProposalIntoProject(project, diagnostics, proposal)
          : mergeProposalIntoProject(project, proposal);
      const validation = validateProjectDetailed(merged);
      if (!validation.valid) return failure("extension.ai-invalid-proposal");
      return { ok: true, value: { proposal } };
    }
    if (request.command === "select-project") {
      const projectId = stringValue(data.projectId);
      if (!projectId) return failure("extension.invalid-message");
      const current = await repository.state();
      if (!current.ok || !Object.hasOwn(current.value.projects, projectId)) {
        return failure("extension.not-found");
      }
      pendingProjectId = projectId;
      return {
        ok: true,
        value: {
          pendingProjectId,
          activeProjectId: current.value.activeProjectId,
        },
      };
    }
    if (request.command === "switch-project") {
      const projectId = stringValue(data.projectId) ?? pendingProjectId;
      if (!projectId) return failure("extension.invalid-message");
      const before = await fingerprintActiveProject();
      const result = await repository.switchProject(projectId);
      if (!result.ok) {
        return result.kind === "conflict"
          ? conflict(result.current)
          : failure("extension.not-found");
      }
      await afterActiveProjectMutation(before);
      pendingProjectId = projectId;
      const projection = await projectState(result.value);
      return {
        ok: true,
        value: {
          ...result.value,
          ruleStatuses: projection.statuses,
          badge: projection.badge,
          nativeRuntimeState: { phase: nativePhase },
        },
      };
    }
    if (
      request.command === "create-project" ||
      request.command === "import-project"
    ) {
      const before = await fingerprintActiveProject();
      const result =
        request.command === "create-project"
          ? await repository.createProject(data.data)
          : await repository.importProject(data.data, {
              id: stringValue(data.projectId),
              expectedRevision:
                typeof data.expectedRevision === "number"
                  ? data.expectedRevision
                  : undefined,
            });
      if (!result.ok) {
        return result.kind === "conflict"
          ? conflict(result.current)
          : failure("extension.storage-failed");
      }
      await afterActiveProjectMutation(before, { clearMockOverlay: true });
      await state();
      return { ok: true, value: result.value };
    }
    if (request.command === "save-project") {
      const projectId = stringValue(data.projectId);
      const revision = data.expectedRevision;
      if (!projectId || typeof revision !== "number") {
        return failure("extension.invalid-message");
      }
      const before = await fingerprintActiveProject();
      const result = await repository.saveProject(
        projectId,
        data.data,
        revision,
      );
      if (!result.ok) {
        return result.kind === "conflict"
          ? conflict(result.current)
          : failure("extension.storage-failed");
      }
      await afterActiveProjectMutation(before, { clearMockOverlay: true });
      await state();
      return { ok: true, value: result.value };
    }
    if (request.command === "set-mock-file-root") {
      const projectId = stringValue(data.projectId);
      if (!projectId || !Object.hasOwn(data, "root")) {
        return failure("extension.invalid-message");
      }
      let root = data.root;
      if (typeof root === "string" && root !== "") {
        const trimmed = root.trim();
        if (!isAbsoluteMockFileRoot(trimmed)) {
          return failure("extension.invalid-message", { reason: "relative" });
        }
        root = trimmed;
        const send = options.nativeRuntime?.send;
        if (send) {
          try {
            const checked = await send({
              protocol: "v1",
              type: "runtime.check-directory",
              timestamp: Date.now(),
              metadata: { path: trimmed },
            });
            if (checked.metadata.ok !== true) {
              const reason =
                typeof checked.metadata.error === "string"
                  ? checked.metadata.error
                  : "runtime.root-invalid";
              return failure("extension.invalid-message", { reason });
            }
            if (typeof checked.metadata.path === "string") {
              root = checked.metadata.path;
            }
          } catch (error) {
            if (!nativeHostMissingMessage(error)) {
              return failure("extension.invalid-message", {
                reason: "runtime.root-invalid",
              });
            }
          }
        }
      }
      const before = await fingerprintActiveProject();
      const result = await repository.setMockFileRoot(projectId, root);
      if (!result.ok) {
        if (result.kind === "conflict") return conflict(result.current);
        return result.diagnostics.some(
          (diagnostic) => diagnostic.code === "core.not-found",
        )
          ? failure("extension.not-found")
          : failure("extension.invalid-message");
      }
      await afterActiveProjectMutation(before);
      await state();
      return { ok: true, value: result.value };
    }
    if (request.command === "pick-mock-file-root") {
      const send = options.nativeRuntime?.send;
      if (!send) return failure("extension.native-runtime-unavailable");
      try {
        const response = await send(
          {
            protocol: "v1",
            type: "runtime.pick-directory",
            timestamp: Date.now(),
            metadata: {},
          },
          180_000,
        );
        if (response.metadata.ok !== true) {
          const error =
            typeof response.metadata.error === "string"
              ? response.metadata.error
              : "runtime.picker-unavailable";
          if (error === "runtime.picker-unavailable") {
            return failure("extension.picker-unavailable");
          }
          return failure("extension.invalid-message", { reason: error });
        }
        if (response.metadata.cancelled === true) {
          return { ok: true, value: { cancelled: true } };
        }
        const path = response.metadata.path;
        if (typeof path !== "string" || path.length === 0) {
          return failure("extension.invalid-message");
        }
        return { ok: true, value: { path } };
      } catch (error) {
        if (nativeHostMissingMessage(error)) {
          return failure("extension.native-host-missing");
        }
        return failure("extension.picker-unavailable");
      }
    }
    if (request.command === "remove-project") {
      const projectId = stringValue(data.projectId);
      if (!projectId || data.confirm !== true) {
        return failure("extension.invalid-message");
      }
      const before = await fingerprintActiveProject();
      const result = await repository.removeProject(projectId);
      if (!result.ok) return failure("extension.not-found");
      await afterActiveProjectMutation(before);
      await state();
      return { ok: true, value: result.value };
    }
    if (request.command === "export-project") {
      const projectId = stringValue(data.projectId);
      if (!projectId) return failure("extension.invalid-message");
      const result = await repository.exportProject(projectId);
      return result.ok
        ? { ok: true, value: result.value }
        : failure("extension.not-found");
    }
    if (request.command === "set-group-enabled") {
      const projectId = stringValue(data.projectId);
      const groupId = stringValue(data.groupId);
      if (!projectId || !groupId || typeof data.enabled !== "boolean") {
        return failure("extension.invalid-message");
      }
      const before = await fingerprintActiveProject();
      const result = await repository.setGroupEnabled(
        projectId,
        groupId,
        data.enabled,
      );
      if (!result.ok) return failure("extension.not-found");
      await afterActiveProjectMutation(before);
      // Unified install() replaces both Rogatio DNR bands (ADR 0009). Do not
      // pass a redirect/query-only subset here — that treats live headers as
      // orphans. projectState via state() installs the full desired set.
      await state();
      return { ok: true, value: result.value };
    }
    if (
      request.command === "start-native-runtime" ||
      request.command === "stop-native-runtime" ||
      request.command === "get-native-runtime-status"
    ) {
      if (!options.nativeRuntime || !options.extensionId) {
        nativePhase = "unsupported";
        nativeRuntimeError = "The native runtime adapter is unavailable.";
        return request.command === "get-native-runtime-status"
          ? { ok: true, value: { nativeRuntimeState: { phase: nativePhase } } }
          : failure("extension.native-runtime-unavailable");
      }
      if (request.command === "start-native-runtime") {
        return handleStartNativeRuntime();
      }
      if (request.command === "stop-native-runtime") {
        await tearDownLiveNativeSession();
        // DNR reconcile runs inside state() → projectState (full desired set).
        return state();
      }
      if (nativePhase === "started") {
        const result = await options.nativeRuntime.status();
        nativePhase = result.state;
        if (nativePhase === "started") nativeRuntimeError = null;
      }
      return {
        ok: true,
        value: { nativeRuntimeState: { phase: nativePhase } },
      };
    }
    if (request.command === "run-doctor") {
      const surface = request.surface === "popup" ? "popup" : "page";
      const ruleFacts = await readDoctorRuleFacts();
      let host: Awaited<ReturnType<typeof doctorReportFromReply>> = null;
      let cliVersion: string | null = null;
      let native: NativeConnectCode = "host-missing";
      if (options.nativeRuntime?.send) {
        const metadata = buildDoctorRequestMetadata(
          ruleFacts.project,
          options.extensionId ?? "",
        );
        try {
          const reply = await options.nativeRuntime.send(
            {
              protocol: "v1",
              type: "runtime.doctor",
              timestamp: Date.now(),
              metadata,
            },
            25_000,
          );
          const parsed = doctorReportFromReply(reply.metadata);
          cliVersion = cliVersionFromMetadata(reply.metadata);
          if (parsed !== null && parsed.checks.length === 6) {
            host = parsed;
            native = "ok";
          } else {
            native = "unreadable";
          }
        } catch (error) {
          native = classifyNativeFailure(
            error instanceof Error ? error.message : "",
            options.nativeRuntime.lastConnectError?.() ?? null,
          );
        }
      }
      const report = await collectExtensionDoctor({
        surface,
        extensionId: options.extensionId ?? "",
        phase: nativePhase,
        chrome: options.chromeApi,
        project: ruleFacts.project,
        enabledGroupIds: ruleFacts.enabledGroupIds,
        statuses: ruleFacts.statuses,
        rulesReadable: ruleFacts.readable,
        activeProject: ruleFacts.active,
        native,
        cliVersion,
        host,
      });
      return { ok: true, value: combinedDiagnosticsValue(report) };
    }
    if (request.command === "diagnose-native-runtime") {
      const chromeError = options.nativeRuntime?.lastConnectError?.() ?? null;
      const connectNativeAvailable =
        typeof chrome !== "undefined" &&
        typeof chrome.runtime?.connectNative === "function";
      return {
        ok: true,
        value: {
          phase: nativePhase,
          extensionId: options.extensionId ?? null,
          hostName: "com.rogatio.runtime",
          chromeError,
          runtimeError: nativeRuntimeError,
          connectNativeAvailable,
          timestamp: Date.now(),
        },
      };
    }
    return failure("extension.invalid-message");
  }

  return {
    async handle(value) {
      const parsed = parseRequest(value);
      if (!parsed.ok) return { ok: false, diagnostic: parsed.diagnostic };
      try {
        const command = parsed.value.command;
        if (command === "stop-native-runtime") {
          nativeStartGeneration += 1;
        }
        if (
          command !== "start-native-runtime" &&
          serializedNativeLifecycleCommands.has(command)
        ) {
          return await withNativeLifecycle(() => handleRequest(parsed.value));
        }
        return await handleRequest(parsed.value);
      } catch {
        return failure("extension.storage-failed");
      }
    },
    whenNativeLifecycleIdle(): Promise<void> {
      return nativeLifecycleMutex;
    },
  };
}
