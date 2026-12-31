# little-blue-book

A personal research workbench for Xiaohongshu: collect notes and comments locally, and find directions worth pursuing.

A personal, non-commercial fork of the open-source [Beav](https://github.com/Jamailar/Beav) (2.6.0). Only the research surface is kept — Library, Direction Radar, chat and skills. Upstream creation/production flows, the official account system, and multi-platform publishing are hidden in the UI (code retained, reversible).

> Personal, non-commercial use only. The upstream LICENSE and copyright notices are preserved in `LICENSE` at the repo root.

## What it does

**Direction Radar** is the home page, and its logic has two layers:

1. **What is hot right now** — a local topic ranking (topics with 3+ posts, ranked by typical engagement); plus **One-click Find**, which scans the platform as-is without a keyword: hot-search terms plus the hottest posts from a 100–1000 card explore-feed sample. Save any post (comments included) into the library in one click.
2. **Inside one topic** — click a topic to see **what is posted** (format split, representative posts, co-occurring topics, who posts), **what gets viewed** (most-engaged posts plus typical likes/collects/comments), and **what people say** (comment category counts plus top question/action quotes).

Two collection actions sit next to the search box:

- **Find this term** — type a keyword (or press Enter) and collect it from Xiaohongshu with the chosen count/sort. Only posts with comments are stored.
- **Deep Dive** — dig one domain end-to-end: the term itself, then its two strongest related topics and one related blogger, collected in sequence.

Supporting pieces: a **research profile** (pillars / benchmark bloggers / exclude list — exclusions always win), collect settings (per-run count, scan sample size, sort: general / hottest / most-liked / most-collected), and a tracked-directions list whose stats refresh with the corpus.

**Library** is where collected material lands: each note's original text, images, comments, and metadata under `workspace/knowledge/redbook/<noteId>/`. There is no background sync; content only grows through deliberate collection.

**Chat** works once a real model is configured: reference library items with `#` and use the built-in skills `xhs-comment-insight` (single-note comment mining), `xhs-opportunity-miner` (cross-note opportunity analysis), and `xhs-title`. Page statistics work without any model.

## How collection works

The repo ships a zero-dependency XHS MCP server (`xhs-mcp/server.mjs`, Node ≥ 22):

- Register it in Settings → MCP as `xiaolanshu-xhs` (command `node`, args pointing at the file), or point any MCP client at it.
- Browser mode drives an **isolated Chrome profile** (`~/Library/Application Support/小蓝书 XHS MCP/profile`), capturing the page's own signed API responses with DOM extraction as fallback; rednote.com and xiaohongshu.com are tried in region order.
- Tools: `xhs_status`, `xhs_search`, `xhs_explore_hot`, `xhs_get_note`, `xhs_collect_keyword`, `xhs_collect_blogger`, `xhs_save_notes`.
- Guardrails: read-only (no like/comment/post), 1.5–3.5s randomized throttling, at most 100 notes per collect (explore scanning up to 1000 summary cards), comments required for storage.

First use: call `xhs_status`, scan the QR code once in the isolated browser window; the session persists in that profile.

## Safety red lines (read first)

- The MCP profile must only be opened by **stable Google Chrome** (Chrome for Testing cannot decrypt its cookies and corrupts the session), and only closed gracefully (`Browser.close` / SIGTERM to the main process) — never force-killed.
- Never run bare `xhs login` / `xhs status` (they extract cookies from your daily browser and trigger Keychain prompts). The CLI backend mode is off by default and always invoked with `--cookie-source xiaolanshu-none`.
- Do not connect your daily browser, a real account you care about, or sensitive material casually. The local API (127.0.0.1:31937) is protected by a per-install token.

See [`docs/personal-fork/SECURITY-REVIEW.md`](docs/personal-fork/SECURITY-REVIEW.md) and [`docs/personal-fork/ARCHITECTURE.md`](docs/personal-fork/ARCHITECTURE.md) (module map, browser-tool comparison, operational red lines).

## Build

```bash
cd desktop
pnpm install
pnpm exec tauri build --debug --bundles app --config personal-tauri.json
# output: src-tauri/target/debug/bundle/macos/小蓝书.app
```

## Documentation

- `docs/personal-fork/` — this fork's architecture and security records
- `xhs-mcp/README.md` — XHS MCP setup, login, and environment variables
- `docs/features/` — upstream feature docs (much of it describes hidden creation flows)
