# Personal fork security review

This fork is for personal, non-commercial research under the upstream LICENSE. The upstream source snapshot is not the same as the current released installer.

## First change

Usage analytics and automatic diagnostic uploads default to off when consent is missing or unrecognized. Previously saved explicit approval is preserved; users may still opt in through settings. This does not disable explicit uploads, remote AI providers, collection services, updates, or other network requests.

## Remaining work before use with real accounts or sensitive material

- Review and reduce the browser extension's `<all_urls>`, history, bookmarks, clipboard, debugger, native messaging, and scripting permissions. Its features depend on some of these capabilities; changing the manifest alone may break them.
- Audit which scripts execute automatically, message authentication, browser-control approval enforcement, and trust boundaries of local HTTP services and native messaging.
- Inventory network endpoints, updates, AI providers, collection services, logs, credentials, and data retention; audit their default settings and paths.
- Review dependency and build supply chains and third-party licenses.
- Build and test on an isolated account and browser profile, and verify data flows and explicit consent at runtime. Do not claim a security guarantee based solely on this review.

The current branch is an initial hardening change, not a completed audit or a ready-to-install product. No account or browser profile has been connected during this work.

## Second hardening pass

- The browser extension no longer requests browser history, bookmarks, top sites, reading list, or sessions. The corresponding browser context methods explicitly report that access is disabled. This removes these browser-context features; it does not remove the workbench's own material library.
- Requests to the local assistant API with a remote web origin or opaque `null` origin are rejected before routing, including preflights. Local web origins, syntactically valid Chrome extension origins, and clients that omit Origin remain permitted. This is an origin filter, not authentication: another local process or an installed Chrome extension can still access any unauthenticated routes. LAN/browser clients from remote origins may no longer work.
- The extension still requests all-site access, debugger, tabs, scripting, clipboard, and native messaging; these grant broad powers and are not yet audited. Do not install it in a daily-use browser or connect sensitive accounts pending a detailed review.
- This source-only prototype is not a verified safe product. AI, updates, collection and external services can still send data out. The current installer's behavior has not been tested.

## Dependency audit (2026-12-30)

`pnpm audit --prod` reported 42 advisories (1 critical, 28 high, 10 moderate, 3 low) for the desktop frontend dependency graph. These are dependency-level findings and have not been individually evaluated for runtime reachability. Examples include cross-spawn, markdown-it, linkify-it, parse5, and extract-zip; the audit reports no patched extract-zip release. Upgrade or replace affected dependencies and retest before treating builds as suitable for sensitive use.

Follow-up: upgraded markdown-it within its major version and pinned cross-spawn 7.x to a patched range. The same production dependency audit now reports 32 advisories (0 critical, 22 high, 8 moderate, 2 low). Frontend builds pass after the updates, but media generation and the rest of the application still need runtime regression tests. The audit is not a measure of exploitability or a complete security assessment.

## Isolated macOS test (2026-12-30)

The personal test uses the separate application identifier `com.carl.beav-personal-test`, store `~/Library/Application Support/Beav Personal Test`, and workspace beneath that directory. The fork does not automatically select the legacy RedBox workspace. Upstream desktop update check/install entry points are disabled; extension update checks default off but can still be enabled explicitly. This is not an offline guarantee: startup can contact official services and configured AI/collection services can send requests.

The debug test app was built with `pnpm exec tauri build --debug --bundles app --config personal-tauri.json` and installed as `/Applications/Beav Personal Test.app`. It is ad-hoc signed, not notarized, and uses local Homebrew FFmpeg binaries as development sidecars; it is not a redistributable release. The upstream documented static binaries could not be downloaded due to DNS failure. A dummy local API configuration (`127.0.0.1:9`, test-only credential) was used for UI smoke testing; AI requests cannot succeed with it. The app opened and the empty knowledge and assets views rendered. The browser extension and real accounts were not connected.

The running service bound to loopback port 31937, and requests to `/api/knowledge` and `/api/ipc/health` with a foreign web Origin returned 403. No test establishes security against other local processes, installed extensions, DNS rebinding, all endpoints, or data exfiltration. Workbench functionality beyond the empty screens remains untested.

Additional smoke test: clicking the knowledge-library "添加文件" control launched macOS osascript file-picker processes, but no chooser appeared during the test; import was not verified. The two stuck test picker processes were stopped. Do not assume document import works. The UI's "下载浏览器插件" points to the upstream distribution; it is not the hardened extension bundled in this fork.

## Third hardening pass (2026-12-30, commits dc73d51..f0b1eeb)

Scope decision for the personal fork: keep the material library, knowledge base and Xiaohongshu collection chain; treat creation/media-generation/browser-control surfaces as secondary. Only personal non-commercial use; upstream LICENSE and copyright retained.

### File picker fix (verified)

Root cause reproduced by screenshot: `osascript` JXA, classic AppleScript and ObjC `NSOpenPanel` variants launched from a background process all stayed invisible (the child process cannot activate itself). All pick/save dialogs now use `tauri-plugin-dialog` (in-process native panel), removing osascript/PowerShell script interpolation. Verified live on the rebuilt test app: invoking `knowledge:docs:add-files` showed a modal "选择要导入的文档或视频文件" panel over the app window, and Escape cancelled it cleanly. Cancel semantics: empty selection; picker branches return `用户已取消选择`, which the frontend already suppresses. Save dialogs and folder pickers use the same plugin but were not individually screenshot-verified; Windows/Linux paths are untested.

### Local API authentication (verified live)

Previously the loopback listener accepted unauthenticated POSTs to the full-power `/api/ipc` bridge (any internal channel), knowledge ingest and account import from any local process or installed extension. Now, for the device-local APIs only (`/api/ipc`, `/api/knowledge`, `/api/accounts`):

- Source must be loopback, even if the listener is bound to a non-loopback host for webhooks.
- `Host` header must be `localhost`/`127.0.0.1`/`::1` when bound to loopback (DNS-rebinding defense).
- POSTs require the per-install token in `<store>/local-api-token` (mode 0600; `BEAV_LOCAL_API_TOKEN` env override for dev tooling), sent as `X-Local-Api-Token` or `Authorization: Bearer`. Health and OPTIONS remain open. Webhook routes (feishu/relay/weixin) and the ACP gateway are unchanged except ACP fresh installs now default `require_token=true` (gateway still disabled by default).

Live results against the rebuilt test app: no-token POST knowledge/ipc/accounts → 401; foreign Origin → 403; valid token + `Host: evil.example.com` → 403; valid token IPC `app:get-version` → 200. The extension obtains the token from its pinned native messaging host (new `getLocalApiToken` method in `Plugin/native-host/host.mjs`; transport cached in `nativeTransport.js`; attached by the centralized knowledge/accounts fetch helpers). Covered by Rust unit tests and `Plugin/tests/local-api-token.test.mjs` (real framed native-host protocol + mocked Chrome transport). **Not verified in a real Chrome profile**: if the native host is not installed, extension saves now fail with 401 instead of succeeding — install the native host before relying on extension capture, and re-test in an isolated browser profile first. The dev-only browser-host fallback (`desktop/src/bridge/browserHost.ts`) needs `VITE_BEAV_LOCAL_API_TOKEN`; the Tauri desktop path is unaffected. `redbox_runtime_probe` and other raw-HTTP dev probes need the token header/file access.

### Extension permissions and browser-control policy

Removed with zero-use evidence (`grep` over `Plugin/src`): `clipboardRead`, `clipboardWrite` (page clipboard uses scripting + CDP grants), `notifications`, `favicon` (badges use tabs/content script, not `chrome.favicon`), `downloads.ui`. Still requested because features depend on them — **residual broad risk, not audited safe**: `<all_urls>` host access and content script, `debugger`, `scripting`, `tabs`, `nativeMessaging`, `downloads`, `tabGroups`. Do not install in a daily-use browser until these are runtime-tested in an isolated profile.

Browser policy fail-open bug fixed: `cdp.send` classified `Runtime.evaluate`, `Input.*` and every unknown CDP method as OBSERVE, bypassing the approval token required for equivalent `page.evaluate`/`page.click`. Unknown/mutating methods are now STATE_CHANGING (approval token required), dangerous methods remain denied outright, and the dangerous-action text check covers `cdp.send` params. Note the approval token is still minted by the calling agent client, not by a trusted user-confirmation path, so this is a consistency/no-bypass fix, not user consent enforcement. Covered by `Plugin/tests/browser-policy.test.mjs`. Browser control (Codex/MCP) end-to-end remains unverified and may now deny actions that previously slipped through as OBSERVE.

### Dependency audit: 42 → 32 → 2

Same-major pnpm overrides (`desktop/package.json`): fast-uri ^3.1.9, nanoid ^3.3.18, postcss ^8.5.23, ws ^8.23.0, zod ^4.6.6, browserslist ^4.28.7, baseline-browser-mapping ^2.11.0, semver ^7.8.6, terser ^5.51.3, source-map-js ^1.2.2; parse5 forced 7→^8.1.1 (patched; markdown-preview runtime with parse5 v8 **not** verified, production build passes). Triage: 30 of the original 32 arrived via `@remotion/*` (bundler/studio/renderer), 1–2 via `@uiw/react-md-editor` (parse5, runtime in webview). Remaining 2 high: `extract-zip` symlink path-traversal advisories with **no patched release**, reached only via `@remotion/renderer` Chromium zip extraction. Do not render untrusted Remotion compositions; revisit when Remotion drops extract-zip. Frontend production build passes. Full (dev-inclusive) audit was not re-run; build-time dev tooling likely still carries advisories.

### Skills

Builtin skills are prompt packs injected into agent sessions (15 upstream + new `xhs-opportunity-miner` for cross-note hotspot/low-supply analysis over provided samples; it forbids fabricating statistics). Relevant to XHS research: `xhs-comment-insight`, `content-topic-miner`, `wander-synthesis`, `xhs-title`. Security note: member/advisor skills are distilled from knowledge files, so crafted collected content could steer later prompts (prompt-injection surface), and the Skills marketplace installs remote git skills — both need review before trusting distilled/marketplace skills with sensitive data. No skill was runtime-verified this pass (the test profile has only the dummy `127.0.0.1:9` model config, which cannot serve AI requests).

### Functional verification performed (test app, dummy data only)

- Rebuilt debug test app (`--config personal-tauri.json`) and relaunched: `/api/ipc/health` OK; picker modal verified by screenshot (above); plugin `build` + `verify` pass and the built manifest lacks the removed permissions.
- Ingest: POST a fictional XHS v2 note + 2 comments with token → `persisted:true`; files (`meta.json`, `comments.json/md`, author record, catalog) on disk under the isolated test store; after app restart files remain. A fictional account import-session also succeeded with token. Dummy test note/account remain in the isolated test profile workspace — delete them before any real use if a clean profile is wanted.
- Rust tests: 1171 passed, 22 failed. The identical 22 failures reproduce at baseline `01eefd6` (verified in a clean worktree): pre-existing upstream-snapshot test rot (custom knowledge endpoint path stub, prompt-string assertions, remotion scene defaults, scheduler/subagent fixtures, store-path rename). **Zero new failures** from this pass; new tests added for token/host helpers, builtin-skill discovery (incl. the new skill), and the three Plugin test files all pass.
- Frontend `pnpm build` passes after dependency overrides.

### Still unverified / remaining risk

- Extension in a real (isolated) Chrome profile, native-host token flow in-browser, XHS collection against any real account, Codex/MCP browser control, AI chat/skills with a real model, media generation and Remotion rendering, Windows/Linux builds.
- The app still contacts official/marketplace/AI services when those features are used; this is not an offline build. The test app remains ad-hoc signed, unnotarized debug, with Homebrew FFmpeg sidecars and the known llhttp compatibility-link fragility.
- Local same-user processes can still read the token file and app data; the token stops browsers, other extensions and other OS users, not same-user malware. Treat the whole local API as trusted-machine-only.
- No real accounts, daily browser, or sensitive material were connected during this pass.

## XHS MCP collector (2026-12-30)

The extension collection logic was ported to a standalone zero-dependency MCP server (`xhs-mcp/server.mjs`, Node ≥22, built-in WebSocket CDP): search-page scrolling for visible note links, `__INITIAL_STATE__.noteDetailMap` + DOM for note fields (like/collect counts parsed from 万/亿 display text), captured comment-API responses merged with DOM comments, and the extension's 1.5–3.5s randomized per-note throttle. It drives an isolated Chrome profile (separate from the daily browser) and is read-only.

Verified: MCP handshake/tools, headless browser launch + navigation, logged-out search returns 0 links gracefully, and `xhs_save_notes` ingested a fictional note into the test Beav profile via the token-protected API (200, token auto-read from the store dir). Not verified: real logged-in collection (requires a one-time QR login in the MCP profile by the user), note-detail extraction against live XHS layout, and comment scrolling depth. Respect platform terms; use a test account at low frequency — automated collection can trigger risk controls regardless of throttling.

### Backend mode via xiaohongshu-cli (2026-12-30)

Compared with jackwener/xiaohongshu-cli (PyPI 0.6.4, reverse-engineered signed API): it is far more capable (paginated search with sort/type, hot-category feeds, full comment pagination, user-posts cursors) and its anti-detection handling is more elaborate. Its default auth also extracts cookies from the daily browser — verified live: bare `xhs status` with no saved cookies popped a macOS Keychain prompt for Chrome Safe Storage (process stopped by the operator; no password entered, no extraction completed). The repo declares Apache-2.0 in pyproject but ships no LICENSE file; treat reuse as license-ambiguous and prefer invoking the installed tool over copying code.

The MCP backend mode therefore wraps only its read-only subcommands (`search`, `read`, `comments`, `hot`, `user-posts`, `status`), invoked with `--cookie-source beav-none` (unknown browser → extraction fails closed, including the session-expired force-refresh retry), and pre-checks the QR-login saved cookies (`~/.xiaohongshu-cli/cookies.json`, 0600, 7-day TTL) so missing/stale sessions fail locally with QR guidance and never invoke the CLI. The only supported login is `xhs login --qrcode` (verified in source to bypass browser extraction entirely). Installed locally via `uv tool install xiaohongshu-cli` (0.6.4; brings httpx/click/rich/browser-cookie3/pycryptodome/xhshow/camoufox — supply-chain noted).

Verified with a stub CLI (`xhs-mcp/tests/backend.test.mjs`): field mapping (incl. 万/亿 counts), search/hot/collect/blogger flows, all invocations carry `--cookie-source beav-none --json`, no write subcommands, and the no-cookies path refuses without invoking the CLI at all. Not verified: live signed-API responses against real XHS (needs the user's one-time QR login), signature longevity across platform changes, and rate-limit/captcha behavior under the CLI's hotter paths. Keep using QR-saved cookies only; never run bare `xhs login`/`xhs status` on this machine.

### Rename to 小蓝书 (2026-12-30)

The personal product is renamed from Beav/Beav Personal Test to 小蓝书: brand variant (source of truth in `desktop/branding/brand.config.json`, propagated by sync-brand to Cargo package `xiaolanshu`, tauri identifier `com.carl.xiaolanshu`, product/window/HTML titles, icons), deep-link scheme `xiaolanshu`, asset-protocol scopes, env vars (`XIAOLANSHU_*`), MCP server name, native-host token candidates, onboarding/storage-key strings, and CSS brand selectors. Intentional exceptions: the one-time store migration constants (previous dir/file names), legacy-settings test fixtures that simulate pre-rename data, and the upstream official API path segment.

Store migration verified live: on first launch the previous `Beav Personal Test` directory (incl. `local-api-token` and workspace) moves to `小蓝书`, the state file renames to `xiaolanshu-state.json`, absolute paths inside it are rewritten (0 old-path refs after), and the knowledge list returns the existing dummy notes with likes/collects intact. The previous `/Applications/Beav Personal Test.app` was replaced by `/Applications/小蓝书.app`. Note the bundle identifier changed, so macOS treats the renamed app as a different app for permissions/Keychain purposes; data continuity is via the store migration above, not the identifier.

### Network egress audit (2026-12-30)

Question: has unrelated local data left this machine? Evidence gathered (live snapshots + code audit; no historical packet capture exists, so this is not a traffic recording):

- Idle app: fresh launch sampled twice with `lsof` — only `127.0.0.1:31937 (LISTEN)`, zero outbound connections.
- Usage analytics: gated on `analytics_consent == "approved"`; unset in the test store → never sent (unit tests cover missing/prompt values). Endpoint exists (`redbox.ziz.hk/api/v1/telemetry/capture`) but is consent-gated.
- Diagnostics: upload requires `diagnostics_upload_consent == "approved"` (unset here) and the endpoint comes only from a build-time env var that our build does not set. Six locally generated reports sit in `diagnostic-reports/pending/`; `uploaded/` is empty — nothing was sent. Bundles do apply redaction (authorization/api-key/cookie removed, paths redacted, bodies truncated) and contain local logs (host/renderer ndjson, runtime summary) — sensitive-adjacent metadata stays on disk under the store dir.
- App updates: `check_app_update` short-circuits when the personal-fork kill switch is on; the native updater is unreachable in this build. Extension update checks default off (extension not installed anywhere regardless).
- Skills marketplace: opening the Skills page fetches `api.ziz.hk/api/v1/skill-market`, a community-skills JSON from raw.githubusercontent.com, and avatar CDN objects (cache dir present from earlier manual use). Requests are GETs with a product User-Agent; no knowledge content is sent. This is the one routine phone-home-adjacent behavior left; disable by not opening the page (a marketplace-off switch is a possible follow-up).
- Official/auth services (`api.ziz.hk`): only reachable via explicit official login/use, which has never been performed (dummy local model config, no successful AI request possible).
- XHS backend CLI: hard-coded hosts are exclusively xiaohongshu.com subdomains (plus the signing library, same set). No cookies file exists yet (QR login not done); the one accidental browser-extraction attempt via bare `xhs status` was stopped at the Keychain prompt with no password entered and no cookies saved.
- MCP browser mode: test Chrome instances only visited xiaohongshu/rednote; leftover headless test browsers from protocol tests were found and killed, and the server now terminates its browser child on stdin close/SIGTERM/SIGINT (verified 13→0 processes).

Residual: same-user local processes can still read everything on disk (OS-level, not app egress); historical traffic cannot be reconstructed without a capture tool; opening Skills still contacts the author's servers with minimal request metadata.

### Browser-control path verification (2026-12-30)

The agent-driven browser-control stack (extension + native host + socket transport, 63 tools) was exercised end-to-end with the upstream smoke test in a disposable Chrome-for-Testing profile: native-connect, session naming, tab creation, title/DOM reads and the on-page control badge all pass (badge now reads 小蓝书 控制中）. Two findings worth recording: (1) stable Google Chrome ignores `--load-extension`, so unpacked-extension testing requires Chrome for Testing/Chromium — the smoke script's `--allow-stable-chrome` fallback cannot load the extension; (2) the smoke installs the native-host manifest into the shared NativeMessagingHosts directory with backup/restore (verified clean afterwards; pre-existing Claude/Codex/Meta hosts untouched). This verifies the control plumbing only — it does not change the trust assessment in the third-pass section: approval tokens are still caller-minted, and the extension still holds broad permissions. Keep it confined to disposable/isolated profiles.
