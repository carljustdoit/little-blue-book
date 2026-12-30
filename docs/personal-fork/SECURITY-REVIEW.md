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
