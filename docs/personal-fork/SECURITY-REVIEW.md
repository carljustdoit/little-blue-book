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
