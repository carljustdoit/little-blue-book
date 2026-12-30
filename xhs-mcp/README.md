# Beav XHS MCP

Standalone, read-only Xiaohongshu collection MCP server for the personal
Beav fork (non-commercial use only, see `../LICENSE`). It ports the
extension's collection logic (`Plugin/src/background.js` extractors +
`Plugin/src/xhsBridge.js` response capture) to a zero-dependency
Node ≥ 22 stdio MCP server that drives an **isolated** Chrome profile
over CDP. No Beav desktop app or browser extension required for
collection; optionally saves into Beav's token-protected knowledge API.

## Tools

| Tool | Description |
|---|---|
| `xhs_status` | Launch/reuse the MCP browser, open xiaohongshu.com/explore, report login state |
| `xhs_search` | Keyword search → visible note links (scrolls the real search page) |
| `xhs_get_note` | One note: title/text/author/tags, like/collect/comment stats, images, video URL, comments |
| `xhs_collect_keyword` | Search + visit each note (1.5–3.5s randomized throttle, max 50) |
| `xhs_collect_blogger` | Blogger profile feed → note details (throttled) |
| `xhs_save_notes` | Ingest collected notes into Beav knowledge (`/api/knowledge/xhs/v2/entries`, token auto-read) |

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
    "beav-xhs": {
      "command": "node",
      "args": ["/absolute/path/to/Beav/xhs-mcp/server.mjs"],
      "env": {}
    }
  }
}
```

First use: call `xhs_status`. A Chrome window opens with a **separate
profile** (`~/Library/Application Support/Beav XHS MCP/profile` on
macOS — not your daily Chrome profile). Scan the QR code to log in
once; the session persists there. Then call the collection tools.

Optional env:

- `BEAV_XHS_MCP_PROFILE` — browser profile dir override
- `BEAV_XHS_MCP_CHROME` — browser executable override
- `BEAV_XHS_MCP_HEADLESS=1` — headless mode (login must be done headed first)
- `BEAV_XHS_MCP_MIN_INTERVAL_MS` / `BEAV_XHS_MCP_MAX_INTERVAL_MS` — throttle bounds (default 1500/3500)
- `BEAV_API_BASE_URL` — Beav desktop API base (default `http://127.0.0.1:31937`); token read from the Beav store dir (`local-api-token`, same candidates as the native host) or `BEAV_LOCAL_API_TOKEN`

## Safety notes

- Use a dedicated/test account and low frequency. Automated collection
  against Xiaohongshu can trigger platform risk controls or account
  penalties even at low rates; you are responsible for complying with
  the platform's terms and applicable law.
- The MCP browser profile is isolated from your daily browser, but it
  shares your IP. Keep limits small (≤10 per run to start).
- `xhs_save_notes` / `saveToBeav` only talk to the loopback Beav API
  with the per-install token; they fail cleanly when Beav is closed.

## Test

```sh
node tests/protocol.test.mjs   # headless smoke: handshake, tools/list, status, search
```
