import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MIN_BUNDLED_NPM,
  MIN_PUBLISH_CLI_NPM,
  MIN_PUBLISH_CLI_NPM_VERSION,
  MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION,
} from "./release-toolchain-limits.mjs";

const MIN_NODE_MAJOR = 26;
const MIN_NODE_MINOR = 13;
const MIN_NODE_PATCH = 0;

function meetsFloor(version, { major, minor, patch }) {
  const [leftMajor, leftMinor, leftPatch] = version.split(".").map(Number);
  return (
    leftMajor > major ||
    (leftMajor === major &&
      (leftMinor > minor || (leftMinor === minor && leftPatch >= patch)))
  );
}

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

if (!meetsFloor(publishCliNpm, MIN_PUBLISH_CLI_NPM)) {
  console.error(
    `npm publish CLI ${publishCliNpm} is below ${MIN_PUBLISH_CLI_NPM_VERSION}`,
  );
  process.exit(1);
}

const bundledNpmVersion = require(
  require.resolve("npm/package.json", { paths: [npmPluginRoot] }),
).version;
if (!meetsFloor(bundledNpmVersion, MIN_BUNDLED_NPM)) {
  console.error(
    `@semantic-release/npm bundled npm ${bundledNpmVersion} is below ${MIN_SEMANTIC_RELEASE_BUNDLED_NPM_VERSION}`,
  );
  process.exit(1);
}

console.log(
  `node ${process.version} publish npm ${publishCliNpm} (preferLocal from repo root); @semantic-release/npm bundled npm ${bundledNpmVersion}`,
);
