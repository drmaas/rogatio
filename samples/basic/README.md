# Sample Rules Project

A minimal `.rogatio.json` that exercises every Rogatio rule type so you can verify the
schema, compiler, CLI behavior, the Chrome extension, and each rule's live browser effect
end-to-end.

## Rule types covered

| Rule type         | Rule ID             | What it does                              |
| ----------------- | ------------------- | ------------------------------------------ |
| `redirect`        | `rule-redirect`     | Redirects `/old/` to `/new/`               |
| `query`           | `rule-query`        | Adds `ref=rogatio` param                  |
| `header`          | `rule-header-set`   | Sets `X-Rogatio-Sample` request header     |
| `header`          | `rule-header-remove`| Removes `X-Test-Header` response header    |
| `request-body`    | `rule-request-body` | Replaces the POST body (URL capture `$1`) |
| `response-body`   | `rule-response-body`| Replaces response body text             |
| `mock`            | `rule-mock-file`    | Serves `fixture.txt` for `/mock-file`   |

The shipped sample targets `https://example.com`. `example.com` is a real, publicly
reachable domain, which makes a few rules observable **live in the browser without any
setup** (redirect and query). The remaining rule types are best validated live
against a target you control — a tiny local server recipe is included below — or
deterministically offline with `rogatio test`.

## Prerequisites

- **Node.js 26.13.0** and **pnpm 12.10.1** (see the repository `README.md` for the exact
  toolchain; `node -v` and `pnpm -v` should report compatible versions).
- **Google Chrome** (the only supported browser).
- The Chrome extension is built locally from source in this repository — there is no
  browser-store install or auto-update.

## 1. Build from source

From the repository root, install dependencies and build every package (the CLI and the
Chrome extension `dist` are both build outputs):

```sh
pnpm install --frozen-lockfile
pnpm build
```

After a successful build:

- The `rogatio` CLI binary is available (run `node packages/cli/dist/node/index.js --help`
  or `pnpm --filter @rogatio/cli ...`), and
- the unpacked extension lives at `packages/extension/dist/` (it contains `manifest.json`,
  `background.js`, `extension-page.js`, `popup.js`, the HTML/JS/CSS entry points, and the
  bundled fonts).

## 2. Install the Chrome extension (load unpacked)

The extension is **unsigned** and manually loaded; you do not download a ZIP when building
from source — you point Chrome directly at the built `dist` directory.

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Choose **Load unpacked**.
4. Select the directory `packages/extension/dist` from this repository.

Chrome registers "Rogatio" and shows it as a loaded extension. Keep Developer mode on so
you can **Update** (reload) the extension after any future rebuild. Chrome sideloading may
require the organization's extension entitlement.

## 3. Import the sample project

1. Click the Rogatio toolbar icon to open the management page (or open
   `chrome-extension://<id>/index.html` directly).
2. On the **Dashboard**, choose the **Import Project** tile.
3. Select `samples/basic/.rogatio.json` from this repository.

The project is imported as **disabled** with every group off. Importing never enables
groups. The extension already has broad host access at install time (`*://*/*`); there is no
per-origin grant step.

## 4. Enable the group

1. Open **Workspace**, open **Sample Rules Group**, and click **Enable** on the group heading.
2. After the group is enabled, each rule shows a status in the management page and the toolbar popup:
   `active`, `disabled`, `needs runtime`, `unsupported`, or `error`. Redirect, query, and
   header rules should read `active` once installed; response-body, request-body, and
   mock rules read `needs runtime` until the native runtime is started. A response-body rule matches
   its URL regex in the browser and becomes `active` after start. A request-body rule
   becomes `active` when its regex names one literal host, like `^https://api.example.com/`,
   with escaped dots, a slash after the host, and no top-level `|`. The proxy then steers
   that host. A request-body regex that does not name one literal host stays `needs runtime`.

## 5. Start the runtime (response-body, request-body, mock)

Response-body, request-body, and mock rules use the unified native runtime. First, register the native-messaging host once:

First, register the native-messaging host once so Chrome can launch it. On macOS and other
capable platforms, this same install command also provisions and trusts the device-local
CA that request-body interception depends on, so Chrome can route eligible POST/PUT/PATCH
bodies through the runtime:

```sh
rogatio runtime install
# Release users never pass --extension-id.
# That flag is only for development (a local unpacked build without the
# release key) and for forks. The Workspace sidebar shows the loaded ID.
```

Then, in the Rogatio management page's **Workspace** view, click **Start runtime**. Click **Stop runtime** to stop the session.

If `install` reports `unsupported` on your platform, request-body interception cannot
activate there — you can still verify, edit, import, export, and dry-run the rule.
Stop the runtime from the extension; remove the host and CA trust with
`rogatio runtime uninstall`.

## 7. Validate each rule

There are two complementary paths:

- **Offline matcher check (`rogatio test`)** — deterministic, never touches the network or
  your browser, and confirms every rule's regex/origin/method/resource-type match. Run this
  first.
- **Live browser check** — proves the rule actually changes a request or response in Chrome.
  Redirect and query are observable against `https://example.com` with no extra
  setup. Header checks use a small local server you control (recipe below).
  Response-body and request-body rules have stricter live limits (described below); use
  `rogatio test` (section 7a) to validate the shipped body rules deterministically.

### 7a. Offline validation with `rogatio test`

Run a dry run per rule. The sample rules use different resource types and methods, so pass
the matching `--resource-type` and `--method` for each. `--urls` is a comma-separated batch;
`--json` gives machine-readable diagnostics.

```sh
# redirect (main_frame, GET)
rogatio test samples/basic/.rogatio.json --urls "https://example.com/old/foo" --resource-type main_frame --method GET --json

# query (main_frame, GET) — matches /page and /page?...
rogatio test samples/basic/.rogatio.json --urls "https://example.com/page,https://example.com/page?x=1" --resource-type main_frame --method GET --json

# header — set request (xmlhttprequest, GET)
rogatio test samples/basic/.rogatio.json --urls "https://example.com/api/users" --resource-type xmlhttprequest --method GET --json

# header — remove response (main_frame)
rogatio test samples/basic/.rogatio.json --urls "https://example.com/api/page" --resource-type main_frame --method GET --json

# response-body (main_frame, GET)
rogatio test samples/basic/.rogatio.json --urls "https://example.com/data.json" --resource-type main_frame --method GET --json

# request-body (xmlhttprequest, POST)
rogatio test samples/basic/.rogatio.json --urls "https://example.com/submit" --resource-type xmlhttprequest --method POST --json

# file mock (main_frame, GET) — preview only; the file is read when the runtime serves it
rogatio test samples/basic/.rogatio.json --urls "https://example.com/mock-file" --resource-type main_frame --method GET --json
```

Each run should report the corresponding rule as a match. A mismatch (wrong resource type or
method, or a URL that does not satisfy the regex) reports no match for that rule. Use a
`--urls-file` (JSON array) or `-` for stdin when you prefer a file-driven batch.

You can also confirm the whole file compiles and validates:

```sh
rogatio verify samples/basic/.rogatio.json
```

### 7b. Live browser validation

#### Automated Selenium journey (repo root)

From the monorepo root, after `pnpm install` and a successful `pnpm build` (or let
`test:browser` build as needed):

```sh
# DNR rules live: redirect, query, header-set, header-remove
# (rewrites sample source hosts to http://127.0.0.1:8080,
# asserts network effects + match-debug events)
pnpm test:browser -- test/browser/sample-basic-live.test.ts

# Body rules (response-body + request-body): needs `LIVE_E2E=1` and
# passwordless sudo for `rogatio runtime install` (CA trust on Linux).
# Uses the same rewriteSampleToValidateOrigin() helper as the DNR journey:
# import a sample whose sources target http://127.0.0.1:8080, start the
# in-process validate server from the test, run `rogatio runtime install`,
# seed the native-messaging host, **Start runtime** from the extension, then
# assert live response-body on /data.json and request-body on POST /submit.
# Without `LIVE_E2E` (or sudo), body cases skip; offline dry-run + runtime
# activation still covered in the default path.
LIVE_E2E=1 pnpm test:browser -- test/browser/sample-basic-live.test.ts -t "body"
```

Without `LIVE_E2E`, body rules still dry-run and move to `active` after **Start
runtime** in the management UI; live network rewrite is not asserted.

#### Manual checks in Chrome

Open DevTools (**F12**) on the tab you test in and keep the **Network** panel open. For
redirect, query, and header checks on an unpacked load with **Match logging** on, also
watch the **Console** for one bounded `[rogatio]` line when Chrome reports a match (intended
action, not proof of success). Body-rule matches are not logged.

**Redirect** (`rule-redirect`) — no setup needed:

1. In Chrome, visit `https://example.com/old/anything`.
2. The address bar changes to `https://example.com/new/`. The rule redirected the
   request before it left the browser (absolute destination; path after `/old/`
   is not preserved unless the rule uses regex capture substitution).

**Query** (`rule-query`) — no setup needed:

1. Visit `https://example.com/page`.
2. The address bar becomes `https://example.com/page?ref=rogatio` (the param is added only
   when missing; an existing `ref` value is replaced).

**Header — set request** (`rule-header-set`) and **Header — remove response**
(`rule-header-remove`) are simplest to verify against a target you control. Use the local
server recipe below, then re-point the sample at `http://localhost:8080` (instructions
follow) and repeat the import and enable steps.

**Response-body** (`rule-response-body`) and **Request-body** (`rule-request-body`) are
not live-tested against `http://localhost:8080` in this README. Live limits:

- **Response-body** — only public `http` on port **80** or `https` on port **443**; GET
  only; no credentials in the URL. Loopback and non-default ports are rejected by the
  runtime.
- **Request-body** — only cleartext **HTTP on port 80**; HTTPS `CONNECT` is a blind tunnel
  (no TLS decryption), so the shipped `https://example.com/(submit)` rule cannot rewrite
  the body live in the browser. A loopback origin must be listed in
  `requestBodyPolicy.localOrigins` in the project file; the sample does not set that.

Use **section 7a** (`rogatio test`) to confirm the shipped response-body and request-body
rules match and preview their rewrites offline.

#### Local validation server

Save this as `samples/basic/validate-server.mjs` (Node 26.13.0+, no dependencies) and run it with
`node samples/basic/validate-server.mjs`. It serves endpoints that expose the headers,
body, and content the Rogatio rules act on:

```js
import { createServer } from "node:http";

const PORT = 8080;
const server = createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (req.method === "POST" && url.pathname === "/submit") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ receivedBody: body }));
    });
    return;
  }
  if (url.pathname === "/api/users") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ seenRequestHeaders: req.headers }));
    return;
  }
  if (url.pathname === "/api/page") {
    res.writeHead(200, { "x-test-header": "should-be-removed" });
    res.end("ok");
    return;
  }
  if (url.pathname === "/data.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ value: "oldValue" }));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
});
server.listen(PORT, () => console.log(`validation server on http://localhost:${PORT}`));
```

#### Point the sample at the local server

Edit `samples/basic/.rogatio.json` (or use `rogatio edit`) so each rule's
`source.value` targets `localhost:8080` instead of `example.com`. For example:

- `"^https://example\\.com/old/"` → `"^http://localhost:8080/old/"`
- `"^https://example\\.com/page"` → `"^http://localhost:8080/page"`
- and so on for `/api/`, `/data\.json`, `/submit`.

Re-import the modified file (or **Update** the project in the extension) and enable
the group again. Then:

**Header — set request** (`rule-header-set`):

1. With DevTools open on a `http://localhost:8080` tab, run
   `fetch("http://localhost:8080/api/users")` from the Console.
2. The `/api/users` response JSON includes `"x-rogatio-sample": "enabled"` among
   `seenRequestHeaders` — proving the request header was injected.

**Header — remove response** (`rule-header-remove`):

1. Visit `http://localhost:8080/api/page`.
2. In the Network panel, select the `/api/page` response. The `X-Test-Header` response
   header is absent (the server sent it; Rogatio removed it).

**File mock** (`rule-mock-file`):

The rule reads `samples/basic/fixture.txt`. That path is relative to a folder you choose.
It is not stored in the project file.

1. In **Workspace**, set the mock file root to the `samples/basic` directory
   (the folder that contains `fixture.txt`).
2. Start the runtime (step 5). If you change the mock file folder while the runtime is running, Rogatio stops the session; click **Start runtime** again for file mocks to apply.
3. Visit `https://example.com/mock-file`.

The page shows `rogatio file mock`. The browser does not contact example.com.
If you open this project with `rogatio edit samples/basic/.rogatio.json` and no
root is saved yet, the root defaults to that same directory.

## File layout

```
samples/basic/
├── .rogatio.json          # canonical source of truth (every rule type)
├── fixture.txt            # body served by rule-mock-file
├── README.md              # this file
└── validate-server.mjs    # optional local target for live header checks
```

Edit the project with `rogatio edit`, verify with `rogatio verify`, dry-run with
`rogatio test`, and import/export it through the Chrome extension's management page. The
`.rogatio.json` file remains the single source of truth; browser-side edits replace the
repository file only when you explicitly export.
