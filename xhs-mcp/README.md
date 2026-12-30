# 小蓝书 XHS MCP

Standalone, read-only Xiaohongshu collection MCP server for the personal
小蓝书 fork (non-commercial use only, see `../LICENSE`). It ports the
extension's collection logic (`Plugin/src/background.js` extractors +
`Plugin/src/xhsBridge.js` response capture) to a zero-dependency
Node ≥ 22 stdio MCP server that drives an **isolated** Chrome profile
over CDP. No 小蓝书 desktop app or browser extension required for
collection; optionally saves into 小蓝书's token-protected knowledge API.

## Tools

| Tool | Description |
|---|---|
| `xhs_status` | Launch/reuse the MCP browser, open xiaohongshu.com/explore, report login state |
| `xhs_search` | Keyword search → visible note links (scrolls the real search page) |
| `xhs_get_note` | One note: title/text/author/tags, like/collect/comment stats, images, video URL, comments |
| `xhs_collect_keyword` | Search + visit each note (1.5–3.5s randomized throttle, max 50) |
| `xhs_collect_blogger` | Blogger profile feed → note details (throttled) |
| `xhs_hot` | Hot/trending notes by category (backend API: fashion/food/cosmetics/movie/career/love/home/gaming/travel/fitness) |
| `xhs_save_notes` | Ingest collected notes into 小蓝书 knowledge (`/api/knowledge/xhs/v2/entries`, token auto-read) |

## Backend API mode (default when `xhs` CLI is installed)

Search/read/hot/blogger collection can go through the
[xiaohongshu-cli](https://github.com/jackwener/xiaohongshu-cli) backend
(`uv tool install xiaohongshu-cli`) instead of page scraping: API
pagination, sort/type filters, full comment pagination, hot feeds.
This MCP only ever calls its **read-only** subcommands.

Login safety — read this before running any `xhs` command yourself:

- The CLI's default auth path **extracts cookies from your daily
  browser** (decrypting Chrome's cookie store pops a macOS Keychain
  prompt for "Chrome Safe Storage"). Verified live 2026-12-30: a bare
  `xhs status` with no saved cookies triggered that prompt.
- The only login flow this MCP supports is `xhs login --qrcode`
  (scan with the Xiaohongshu app; saves its own session to
  `~/.xiaohongshu-cli/cookies.json`, mode 0600, 7-day TTL).
- This MCP pre-checks that file and refuses backend calls when it is
  missing/stale, and always invokes the CLI with
  `--cookie-source xiaolanshu-none` so any extraction attempt (including the
  CLI's session-expired force-refresh) fails closed without touching
  the Keychain or your daily browser.
- Set `XIAOLANSHU_XHS_MCP_BACKEND=browser` to disable the backend entirely
  (page-based collection only), or `=api` to require it.
  `XIAOLANSHU_XHS_MCP_CLI` overrides the CLI path.

Read-only by design: no liking, commenting, following or posting.
Collection mirrors the extension: search-page scrolling for links,
`__INITIAL_STATE__.noteDetailMap` + DOM for note fields (like/collect
counts parsed from the page's 万/亿 display text), captured
comment-API responses merged with DOM comments.

## Setup

Requires Node ≥ 22 and Chrome/Chromium/Edge/Brave installed.

```jsonc
// MCP client config (e.g. Codex / Claude Code), adjust the path:
{
  "mcpServers": {
    "xiaolanshu-xhs": {
      "command": "node",
      "args": ["/absolute/path/to/xiaolanshu/xhs-mcp/server.mjs"],
      "env": {}
    }
  }
}
```

First use: call `xhs_status`. A Chrome window opens with a **separate
profile** (`~/Library/Application Support/小蓝书 XHS MCP/profile` on
macOS — not your daily Chrome profile). Scan the QR code to log in
once; the session persists there. Then call the collection tools.

Optional env:

- `XIAOLANSHU_XHS_MCP_PROFILE` — browser profile dir override
- `XIAOLANSHU_XHS_MCP_CHROME` — browser executable override
- `XIAOLANSHU_XHS_MCP_HEADLESS=1` — headless mode (login must be done headed first)
- `XIAOLANSHU_XHS_MCP_MIN_INTERVAL_MS` / `XIAOLANSHU_XHS_MCP_MAX_INTERVAL_MS` — throttle bounds (default 1500/3500)
- `XIAOLANSHU_API_BASE_URL` — 小蓝书 desktop API base (default `http://127.0.0.1:31937`); token read from the 小蓝书 store dir (`local-api-token`, same candidates as the native host) or `XIAOLANSHU_LOCAL_API_TOKEN`

## Safety notes

- Use a dedicated/test account and low frequency. Automated collection
  against Xiaohongshu can trigger platform risk controls or account
  penalties even at low rates; you are responsible for complying with
  the platform's terms and applicable law.
- The MCP browser profile is isolated from your daily browser, but it
  shares your IP. Keep limits small (≤10 per run to start).
- `xhs_save_notes` / `saveToXiaolanshu` only talk to the loopback 小蓝书 API
  with the per-install token; they fail cleanly when 小蓝书 is closed.

## Test

```sh
node tests/protocol.test.mjs   # headless smoke: handshake, tools/list, status, search
node tests/backend.test.mjs    # stub-CLI backend: mapping, read-only + cookie-source rails, throttle
```
