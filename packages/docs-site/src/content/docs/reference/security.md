---
title: Security & privacy
description: Rogatio's local-first, no-telemetry security and privacy model.
---

Rogatio is local-first by design.

## What Rogatio does not do

- No accounts, hosted Rogatio runtime, cloud sync, or telemetry.
- No retained traffic history. The only exception is an ephemeral match feed: at most 100 redacted rule hits kept in `chrome.storage.session` for the current browser session. It is not a traffic archive, it is not exported, and it does not survive the session.
- No general-purpose forward proxy, open file server, or traffic archive.
- Persistent product state is the version-controlled `.rogatio.json` project file
  (plus optional local AI provider config configured via `rogatio ai`).

## What body rules may use (still local)

When you start the local runtime for response-body or request-body rules, Rogatio may use
Chrome native messaging, a loopback-only proxy, and a device-local CA that gates
request-body PAC routing. The proxy does not decrypt TLS: it rewrites cleartext HTTP
absolute-form request bodies, and HTTPS `CONNECT` is tunneled without decryption. The
listener defaults to deny for absolute-form HTTP and `CONNECT`: only hosts steered by
installed request-body PAC routes are forwarded (the requests Chrome sends while the
session is active). Other traffic to the proxy port receives `403` without dialing
out. Those capabilities are confined to `127.0.0.1`, capability/digest pairing, exact
rule authorization, and the extension Start/Stop session — they are not a general network
middlebox. Co-resident local software that can open `127.0.0.1:<proxy-port>` remains
outside the extension session boundary.

## Boundaries

- The **repository file is canonical**; moving changes between it and the browser requires
  explicit import or export.
- The **browser grant is not a security boundary**. Every native-messaging transformation is
  re-validated against the canonical `.rogatio.json` (rule existence, URL regex match, origin
  membership, method, resource type, initiator scope, target origin).
- The **native runtime** binds only `127.0.0.1`, pairs through a random capability and
  preset digest, authorizes the exact rule, confines file access, and enforces SSRF,
  DNS-rebinding, redirect, credential, method, timeout, and size controls.
- The **local runtime** independently revalidates project, rule, URL, method, initiator,
  target, permission, and grant authority.
- **Console match logging** writes one bounded, redacted line to the matched page's
  DevTools Console. The same match also appends one row to **Match history** (see
  [Chrome extension](/guides/extension/#match-history)). That feed lives only in
  `chrome.storage.session`, holds at most 100 rows, and is cleared when Match logging is
  turned off, when you choose Clear, or when the browser session ends. It is not written
  to the project file, `storage.local`, sync, export, or the native host. Request and
  response bodies and wire-applied header values are never included.

## Body confidentiality

Observed request/response bodies are processed in-process only. The native-messaging envelope
carries bounded metadata and transform instructions, never body bytes, credentials, sensitive
header values, or file contents. Observed bodies are never persisted, logged, exported, or
transferred through native messaging.

## Forbidden headers

Request/response header rules are subject to immutable forbidden-header lists owned by the
schema package and matched case-insensitively; these cannot be overridden by a rule.
