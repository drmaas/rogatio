import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  effectiveFloorTriple,
  MIN_BUNDLED_NPM,
  MIN_PUBLISH_CLI_NPM,
  MIN_PUBLISH_CLI_NPM_VERSION,
  MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION,
  meetsFloor,
  RAISE_BUNDLED_NPM_ENV,
  RAISE_PUBLISH_CLI_NPM_ENV,
} from "./release-toolchain-limits.mjs";

const MIN_NODE_MAJOR = 26;
const MIN_NODE_MINOR = 13;
const MIN_NODE_PATCH = 0;

const [nodeMajor, nodeMinor, nodePatch] = process.versions.node
  .split(".")
  .map(Number);
const nodeOk =
  nodeMajor > MIN_NODE_MAJOR ||
  (nodeMajor === MIN_NODE_MAJOR &&
    (nodeMinor > MIN_NODE_MINOR ||
      (nodeMinor === MIN_NODE_MINOR && nodePatch >= MIN_NODE_PATCH)));
if (!nodeOk) {
  console.error(
    `Node ${process.version} is below ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}`,
  );
  process.exit(1);
}

const require = createRequire(import.meta.url);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const semanticReleaseRoot = path.dirname(
  require.resolve("semantic-release", { paths: [repoRoot] }),
);
const npmPluginRoot = path.dirname(
  require.resolve("@semantic-release/npm", { paths: [semanticReleaseRoot] }),
);
const execaPath = require.resolve("execa", { paths: [npmPluginRoot] });
const { execaSync } = await import(pathToFileURL(execaPath).href);

const { stdout } = execaSync("npm", ["--version"], {
  cwd: repoRoot,
  preferLocal: true,
});
const publishCliNpm = stdout.trim();

const publishFloor = effectiveFloorTriple(
  MIN_PUBLISH_CLI_NPM,
  MIN_PUBLISH_CLI_NPM_VERSION,
  RAISE_PUBLISH_CLI_NPM_ENV,
);
if (!meetsFloor(publishCliNpm, publishFloor.triple)) {
  console.error(
    `npm publish CLI ${publishCliNpm} is below ${publishFloor.versionLabel}`,
  );
  process.exit(1);
}

const bundledNpmVersion = require(
  require.resolve("npm/package.json", { paths: [npmPluginRoot] }),
).version;
const bundledFloor = effectiveFloorTriple(
  MIN_BUNDLED_NPM,
  MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION,
  RAISE_BUNDLED_NPM_ENV,
);
if (!meetsFloor(bundledNpmVersion, bundledFloor.triple)) {
  console.error(
    `@semantic-release/npm bundled npm ${bundledNpmVersion} is below ${bundledFloor.versionLabel}`,
  );
  process.exit(1);
}

console.log(
  `node ${process.version} publish npm ${publishCliNpm} (preferLocal from repo root); @semantic-release/npm bundled npm ${bundledNpmVersion}`,
);
