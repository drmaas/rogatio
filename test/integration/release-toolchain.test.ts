import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { MINIMUM_NODE_VERSION } from "../../packages/runtime/src/doctor.js";

const MIN_PUBLISH_CLI_NPM_VERSION = "11.5.1";
const MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION = "12.0.0";
/** Must match scripts/release-toolchain-limits.mjs */
const RAISE_PUBLISH_CLI_NPM_ENV =
  "ROGATIO_ASSERT_RELEASE_TOOLCHAIN_RAISE_PUBLISH_CLI_NPM";
const RAISE_BUNDLED_NPM_ENV =
  "ROGATIO_ASSERT_RELEASE_TOOLCHAIN_RAISE_BUNDLED_NPM";

async function semanticReleaseNpmPluginRoot(repoRoot: string): Promise<string> {
  const require = createRequire(join(repoRoot, "package.json"));
  const semanticReleaseRoot = join(require.resolve("semantic-release"), "..");
  return join(
    require.resolve("@semantic-release/npm", { paths: [semanticReleaseRoot] }),
    "..",
  );
}

async function bundledNpmVersion(repoRoot: string): Promise<string> {
  const npmPluginRoot = await semanticReleaseNpmPluginRoot(repoRoot);
  const require = createRequire(join(repoRoot, "package.json"));
  const npmPkg = require.resolve("npm/package.json", {
    paths: [npmPluginRoot],
  });
  return (require(npmPkg) as { version: string }).version;
}

const root = resolve(import.meta.dirname, "../..");
const require = createRequire(join(root, "package.json"));
const semanticReleaseCli = require.resolve(
  "semantic-release/bin/semantic-release.js",
);

function compareVersions(version: string, minimum: string): number {
  const left = version.split(".").map(Number);
  const right = minimum.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function raisedFloorAbove(version: string): string {
  const [major] = version.split(".").map(Number);
  return `${major + 1}.0.0`;
}

function runAssertReleaseToolchain(
  env: Record<string, string | undefined> = {},
  npmShimDir?: string,
) {
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (npmShimDir) {
    mergedEnv.PATH = `${npmShimDir}${delimiter}${process.env.PATH ?? ""}`;
  }
  return spawnSync(process.execPath, ["scripts/assert-release-toolchain.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: mergedEnv,
  });
}

/** Fake npm CLI on PATH so floor tests do not depend on the host npm version. */
async function createNpmShim(version: string): Promise<{
  pathDir: string;
  cleanup: () => Promise<void>;
}> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid shimmed npm version: ${version}`);
  }
  const tempDir = await mkdtemp(join(tmpdir(), "rogatio-npm-shim-"));
  try {
    const posixShim = join(tempDir, "npm");
    await writeFile(posixShim, `#!/bin/sh\necho ${version}\n`);
    if (process.platform !== "win32") {
      await chmod(posixShim, 0o755);
    }
    await writeFile(join(tempDir, "npm.cmd"), `@echo ${version}\r\n`);
    return {
      pathDir: tempDir,
      cleanup: () => rm(tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

const RELEASE_BRANCH = "main";
/** verifyConditions plugin used by the tokenless dry-run below; the others need registry tokens. */
const TOKENLESS_VERIFY_CONDITIONS_PLUGIN = "@semantic-release/changelog";
const TOKEN_REQUIRED_VERIFY_CONDITIONS_PLUGINS = [
  "@semantic-release/npm",
  "@semantic-release/github",
] as const;

/** Local bare remote so semantic-release 26 verifyAuth (git push --dry-run) needs no GitHub credentials. */
async function createBareReleaseRemote(): Promise<{
  repositoryUrl: string;
  cleanup: () => Promise<void>;
}> {
  const tempDir = await mkdtemp(join(tmpdir(), "rogatio-sr-remote-"));
  try {
    const barePath = join(tempDir, "origin.git");
    const init = spawnSync("git", ["init", "--bare", barePath], {
      encoding: "utf8",
    });
    expect(init.status, init.stderr || init.stdout).toBe(0);

    const shallowUpdate = spawnSync(
      "git",
      ["config", "receive.shallowUpdate", "true"],
      { cwd: barePath, encoding: "utf8" },
    );
    expect(
      shallowUpdate.status,
      shallowUpdate.stderr || shallowUpdate.stdout,
    ).toBe(0);

    const push = spawnSync(
      "git",
      ["push", barePath, `HEAD:refs/heads/${RELEASE_BRANCH}`],
      { cwd: root, encoding: "utf8" },
    );
    expect(push.status, push.stderr || push.stdout).toBe(0);

    const setHead = spawnSync(
      "git",
      ["symbolic-ref", "HEAD", `refs/heads/${RELEASE_BRANCH}`],
      { cwd: barePath, encoding: "utf8" },
    );
    expect(setHead.status, setHead.stderr || setHead.stdout).toBe(0);

    return {
      repositoryUrl: pathToFileURL(barePath).href,
      cleanup: () => rm(tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

const nodeOk =
  compareVersions(process.versions.node, MINIMUM_NODE_VERSION) >= 0;

describe("semantic-release 26 release toolchain", () => {
  it("does not pin a global npm CLI in release.yml", async () => {
    const release = await readFile(
      join(root, ".github/workflows/release.yml"),
      "utf8",
    );
    expect(release).not.toMatch(/NPM_VERSION:/);
    expect(release).not.toMatch(/npm install -g/);
    expect(release).toContain("assert-release-toolchain.mjs");
  });

  it("locks publish CLI and bundled npm floors in release-toolchain-limits.mjs", async () => {
    const limits = await readFile(
      join(root, "scripts/release-toolchain-limits.mjs"),
      "utf8",
    );
    expect(limits).toContain(
      `MIN_PUBLISH_CLI_NPM_VERSION = "${MIN_PUBLISH_CLI_NPM_VERSION}"`,
    );
    expect(limits).toContain(
      `MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION = "${MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION}"`,
    );
  });

  it("routes assert-release-toolchain npm floors through release-toolchain-limits.mjs", async () => {
    const assertScript = await readFile(
      join(root, "scripts/assert-release-toolchain.mjs"),
      "utf8",
    );
    expect(assertScript).toContain('from "./release-toolchain-limits.mjs"');
    expect(assertScript).not.toMatch(/MIN_NPM_MAJOR\s*=\s*11/);
    expect(assertScript).toContain("bundledNpmVersion");
  });

  it.skipIf(!nodeOk)(
    "assert-release-toolchain exits 0 when resolved npm versions meet real floors",
    async () => {
      const npmVersion = MIN_PUBLISH_CLI_NPM_VERSION;
      const { pathDir, cleanup } = await createNpmShim(npmVersion);
      try {
        const bundledNpm = await bundledNpmVersion(root);
        const result = runAssertReleaseToolchain({}, pathDir);
        expect(result.status, result.stderr || result.stdout).toBe(0);
        expect(result.stdout).toContain(`publish npm ${npmVersion}`);
        expect(result.stdout).toContain(`bundled npm ${bundledNpm}`);
      } finally {
        await cleanup();
      }
    },
  );

  it.skipIf(!nodeOk)(
    "assert-release-toolchain exits 1 when publish CLI npm is below a raised floor",
    async () => {
      const npmVersion = MIN_PUBLISH_CLI_NPM_VERSION;
      const raised = raisedFloorAbove(npmVersion);
      const { pathDir, cleanup } = await createNpmShim(npmVersion);
      try {
        const result = runAssertReleaseToolchain(
          { [RAISE_PUBLISH_CLI_NPM_ENV]: raised },
          pathDir,
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          `npm publish CLI ${npmVersion} is below ${raised}`,
        );
      } finally {
        await cleanup();
      }
    },
  );

  it.skipIf(!nodeOk)(
    "assert-release-toolchain exits 1 when bundled npm is below a raised floor",
    async () => {
      const npmVersion = MIN_PUBLISH_CLI_NPM_VERSION;
      const { pathDir, cleanup } = await createNpmShim(npmVersion);
      try {
        const bundledNpm = await bundledNpmVersion(root);
        const raised = raisedFloorAbove(bundledNpm);
        const result = runAssertReleaseToolchain(
          { [RAISE_BUNDLED_NPM_ENV]: raised },
          pathDir,
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          `@semantic-release/npm bundled npm ${bundledNpm} is below ${raised}`,
        );
      } finally {
        await cleanup();
      }
    },
  );

  it.skipIf(!nodeOk)(
    "assert-release-toolchain ignores floor env overrides that would lower the real floors",
    async () => {
      const { pathDir, cleanup } = await createNpmShim(
        MIN_PUBLISH_CLI_NPM_VERSION,
      );
      try {
        const result = runAssertReleaseToolchain(
          {
            [RAISE_PUBLISH_CLI_NPM_ENV]: "1.0.0",
            [RAISE_BUNDLED_NPM_ENV]: "1.0.0",
          },
          pathDir,
        );
        expect(result.status, result.stderr || result.stdout).toBe(0);
      } finally {
        await cleanup();
      }
    },
  );

  it("keeps npm and github verifyConditions plugins configured in .releaserc.json", async () => {
    const config: unknown = JSON.parse(
      await readFile(join(root, ".releaserc.json"), "utf8"),
    );
    expect(config).toBeTypeOf("object");
    expect(config).not.toBeNull();
    const plugins = (config as { plugins?: unknown }).plugins;
    expect(Array.isArray(plugins)).toBe(true);
    const pluginNames = (plugins as unknown[]).map((entry) =>
      Array.isArray(entry) ? entry[0] : entry,
    );
    expect(pluginNames).toContain(TOKENLESS_VERIFY_CONDITIONS_PLUGIN);
    for (const plugin of TOKEN_REQUIRED_VERIFY_CONDITIONS_PLUGINS) {
      expect(pluginNames).toContain(plugin);
    }
  });

  it.skipIf(!nodeOk)(
    "semantic-release --dry-run --no-ci loads custom prepare and generateNotes plugins without tokens",
    async () => {
      const { repositoryUrl, cleanup } = await createBareReleaseRemote();
      try {
        const env = { ...process.env };
        delete env.GITHUB_TOKEN;
        delete env.GH_TOKEN;
        delete env.NPM_TOKEN;
        const result = spawnSync(
          process.execPath,
          [
            semanticReleaseCli,
            "--dry-run",
            "--no-ci",
            "--repository-url",
            repositoryUrl,
            // npm/github verifyConditions need registry tokens; changelog does not.
            "--verify-conditions",
            TOKENLESS_VERIFY_CONDITIONS_PLUGIN,
          ],
          { cwd: root, encoding: "utf8", env },
        );
        const combined = `${result.stdout}\n${result.stderr}`;
        expect(result.status, combined).toBe(0);
        expect(combined).toContain(
          'Loaded plugin "prepare" from "./scripts/release-extension-plugin.mjs"',
        );
        expect(combined).toContain(
          'Loaded plugin "generateNotes" from "./scripts/release-notes-plugin.mjs"',
        );
      } finally {
        await cleanup();
      }
    },
    60_000,
  );
});
