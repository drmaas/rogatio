/** Shared floors for release-time Node/npm checks (assert script + integration tests). */

/** npm CLI `npm publish` runs via execa preferLocal from the repo root. */
export const MIN_PUBLISH_CLI_NPM_VERSION = "11.5.1";

/**
 * npm package version declared on @semantic-release/npm (lockfile dependency `npm`).
 * Trusted publishing expectations for semantic-release 26 track this bundle, not only
 * the Node-shipped npm when no local `npm` binary is on the publish path.
 */
export const MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION = "12.0.0";

function parseTriple(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return { major, minor, patch };
}

export const MIN_PUBLISH_CLI_NPM = parseTriple(MIN_PUBLISH_CLI_NPM_VERSION);
export const MIN_BUNDLED_NPM = parseTriple(
  MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION,
);
