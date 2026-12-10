/** Shared floors for release-time Node/npm checks (assert script + integration tests). */

/** npm CLI `npm publish` runs via execa preferLocal from the repo root. */
export const MIN_PUBLISH_CLI_NPM_VERSION = "11.5.1";

/**
 * Floor for the `npm` package version that @semantic-release/npm depends on (lockfile).
 * The `>=12` check reads that dependency's `package.json` version, not the preferLocal CLI.
 * Trusted publishing (OIDC) uses the preferLocal npm CLI from the repo root (Node's npm when
 * no root `.bin/npm`; currently npm 11.20.0, floor {@link MIN_PUBLISH_CLI_NPM_VERSION}).
 */
export const MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION = "12.0.0";

/**
 * Test-only: raises the publish-CLI npm floor for {@link scripts/assert-release-toolchain.mjs}.
 * Values below the real floor are ignored (never weakens the release check).
 */
export const RAISE_PUBLISH_CLI_NPM_ENV =
  "ROGATIO_ASSERT_RELEASE_TOOLCHAIN_RAISE_PUBLISH_CLI_NPM";

/**
 * Test-only: raises the bundled-npm floor for {@link scripts/assert-release-toolchain.mjs}.
 * Values below the real floor are ignored (never weakens the release check).
 */
export const RAISE_BUNDLED_NPM_ENV =
  "ROGATIO_ASSERT_RELEASE_TOOLCHAIN_RAISE_BUNDLED_NPM";

function parseTriple(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return { major, minor, patch };
}

export function meetsFloor(version, { major, minor, patch }) {
  const [leftMajor, leftMinor, leftPatch] = version.split(".").map(Number);
  return (
    leftMajor > major ||
    (leftMajor === major &&
      (leftMinor > minor || (leftMinor === minor && leftPatch >= patch)))
  );
}

export function effectiveFloorTriple(baseTriple, baseVersionLabel, envVarName) {
  const override = process.env[envVarName]?.trim();
  if (!override) {
    return { triple: baseTriple, versionLabel: baseVersionLabel };
  }
  const overrideTriple = parseTriple(override);
  if (!meetsFloor(override, baseTriple)) {
    return { triple: baseTriple, versionLabel: baseVersionLabel };
  }
  return { triple: overrideTriple, versionLabel: override };
}

export const MIN_PUBLISH_CLI_NPM = parseTriple(MIN_PUBLISH_CLI_NPM_VERSION);
export const MIN_BUNDLED_NPM = parseTriple(
  MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION,
);
