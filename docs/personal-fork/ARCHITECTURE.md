# little-blue-book — architecture and module map

> Snapshot: 2026-12-30, from an inventory of this repository's source (not upstream docs).
> Positioning: a personal, non-commercial Xiaohongshu market-research tool — collect notes and
> comments into a local library, then analyze hotspots and low-supply opportunities in chat.
> Upstream LICENSE is preserved at the repo root. Security records: `SECURITY-REVIEW.md`.

## 0. Scale

~360,706 lines of code in total; this fork uses a small slice of it:

| Layer | Count | Notes |
|---|---|---|
| Frontend LOC | 96,230 | `desktop/src/` (.ts/.tsx) |
| Rust backend LOC | 231,453 | `desktop/src-tauri/src/`, 513 .rs files |
| Browser plugin LOC | 31,225 | `Plugin/src/`, 54 JS files |
| XHS MCP LOC | ~2k | `xhs-mcp/server.mjs` (ours, zero-dependency, Node ≥22) |
| Frontend pages | 18 | see §1 |
| Frontend features | 16 | `desktop/src/features/*/` |
| Frontend component files | 31 | `desktop/src/components/` |
| Rust top-level module files | 35 | `assistant_core.rs`, `knowledge.rs`, `runtime.rs`, … |
| Rust subdirectories | 33 | `agent/`, `runtime/`, `tools/`, `commands/`, `mcp/`, `scheduler/`, … |
| IPC command files | 216 | `desktop/src-tauri/src/commands/`, 45+ command domains — the backend's largest block |
| Built-in skills | 16 | `desktop/builtin-skills/`, see §5 |
| Built-in agent tool descriptors | 20 | `desktop/src-tauri/src/tools/catalog.rs` (8,018 lines) |
| Plugin browser tools | 63 | `Plugin/mcp-server.mjs` FALLBACK_TOOLS, see §4 |
| XHS MCP tools | 8 | `xhs-mcp/server.mjs`, see §4 |

## 1. Frontend pages (18) and fork visibility

Source pages (`desktop/src/pages/*.tsx`): Advisors, Approval, Archives, Automation, Chat,
CoverStudio, CreatorProfiles, GenerationStudio, Home, ImageGen, Knowledge, MediaLibrary,
RedClaw, Settings, Skills, Subjects, Team, Wander.

This fork only removes things at the UI layer (code and data retained, reversible):

- **Left nav has 4 entries**: New chat (RedClaw), Library, Direction Radar (the rewritten
  `Automation.tsx`), Skills. "Library" stores raw captures — it is not distilled knowledge.
- **Settings has two tabs**: AI models and General (`visibleSettingsTabs` in
  `desktop/branding/brand.config.json`).
- Hidden: Home, Wander, MediaLibrary/Assets, Team, Advisors, Subjects, CreatorProfiles,
  Archives, CoverStudio, GenerationStudio, ImageGen and other creation flows; the official AI
  panel, YouTube knowledge items, remote skill-marketplace fetches, and deep-link schemes are
  disabled/unregistered. The chat secondary sidebar (sessions/teams/archive tabs) is also removed.

## 2. Twelve product systems

1. **Chat/agent core** — Chat + RedClaw shell, agent loop, interactive runtime, checkpoints. §3.
2. **Model providers** — OpenAI-compatible / Anthropic / Gemini adapters (`provider_runtime/`,
   `ai_model_manager/`, `llm_transport/`): openai, anthropic, dashscope, minimax, volcengine, openrouter…
3. **Tool system** — 20 built-in descriptors (Read/List/Search/Write/Operate, shell/bash,
   knowledge_*, mcp, skill, workflow, editor, runtime_control) + executor + destructive-tool approval gate.
4. **Skills** — 16 built-in skills, activation/distillation, (disabled) remote marketplace. §5.
5. **Knowledge/library** — catalog index (`knowledge_index/`, likes/collects/comments columns, sorting),
   document ingest/parse, full-text search, persistence (`persistence/`). Stores raw captures:
   per-note `content.md`, images, `comments.json`, `meta.json`.
6. **Media generation** — image/video/TTS/lip-sync, all via third-party providers. §6.
7. **Manuscript production** — manuscript editor, local Remotion rendering, FFmpeg sidecar.
8. **Browser collection & control** — plugin's 63 generic browser tools + our 8 XHS MCP tools. §4.
9. **Teams/multi-agent** — Advisors, Team rooms, `subagents/`, `agent_hub/`, collab runtime.
10. **Automation scheduling** — `scheduler/`, RedClaw runner/heartbeat engine. The old Automation
    UI was replaced by Direction Radar; the engine remains for possible scheduled scans.
11. **Official ecosystem** — account binding (`official/`, `accounts.rs`, `auth.rs`), membership,
    WeChat official accounts, e-commerce platforms, ACP gateway, deep links. Official paths are
    dead after the rename; unused here.
12. **System layer** — notifications, diagnostics (no upload by default, see SECURITY-REVIEW),
    analytics, logging, events, workspace, local API (127.0.0.1:31937, token-protected).

For the research goal: **in use** — library, collection (XHS MCP), chat + skills, Direction Radar.
**Reusable base** — scheduler, sub-agents, document parsing. **Irrelevant production chain** —
media generation, rendering, team collab, official/membership/e-commerce.

## 3. New Chat (RedClaw) logic chain

Three layers: `RedClaw.tsx` (2,542 lines, shell) → `Chat.tsx` (5,389 lines, conversation) →
Rust command layer → agent/provider → model and tool loop.

```
RedClaw.tsx (sidebar: skills, team rooms, history drawer, file preview, runner/heartbeat)
  └─ Chat.tsx (messages, composer, @member / #knowledge / skill / asset mentions)
       │  IPC: chat:send-message        (desktop/src-tauri/src/commands/chat.rs)
       ▼
build_chat_send_turn (agent/chat.rs; session-id prefix detects RedClaw sessions)
       │
       ▼
execute_prepared_session_agent_turn (agent/loop.rs)
  1. resolve_chat_exchange_context (agent/session.rs): runtime_mode
     (chat/redclaw/wander/team/editor… derived from session metadata), working session id
  2. RedClaw first turn → handle_redclaw_onboarding_turn: local onboarding hijacks the
     first turn, no model call (positioning + style definition, hidden skill auto-activation)
  3. Normal turn → resolve_chat_exchange_response_stage (agent/provider.rs):
     converge model config by runtime_mode → provider request (errors if unconfigured)
     → protocol-specific interactive runtime (runtime/interactive_loop.rs)
  4. Tool loop: action tools, MCP tools (§4), resource tools (knowledge search, skill
     activation); destructive MCP tools require approval (chat:confirm-tool). Approval
     tokens are caller-minted, not user-confirmed in UI — see SECURITY-REVIEW residuals.
  5. Finish: persist messages, checkpoint, auto-title; RedClaw sessions also post-process
     (save_redclaw_outputs: detected artifacts saved as manuscript files; media jobs
     attach below messages with progress)
```

The composer's `sendMessage` (Chat.tsx) assembles body + attachments + `@member` +
`#knowledge` + skill/asset mentions into a tagged `displayText`.

RedClaw's shell adds skill management, team rooms/member distillation, history drawer,
file preview, and Runner/Heartbeat (~20-min ticks, ≤2 auto tasks/tick; 30-min heartbeat —
the engine behind the removed Automation page).

**For research**: only the kernel matters — plain chat + `#` knowledge references + skill
activation (`xhs-comment-insight`, `xhs-opportunity-miner`). Onboarding hijack, team rooms,
scheduled runner, auto-saved artifacts, and media progress are creation-chain machinery,
kept hidden here.

> The shipped model config is a dummy (`http://127.0.0.1:9/v1` / `test-only`). It is not a
> usable AI configuration; chat/skills fail at the provider step until a real one is set.

## 4. Browser collection & control: plugin (63) vs XHS MCP (8)

One line: **plugin tools = a generic browser remote control** (any site, can click and type);
**XHS MCP tools = a read-only Xiaohongshu collector**.

### 4.1 The plugin's 63 browser tools

`Plugin/mcp-server.mjs` is a forwarding shell: LLM → MCP over stdio → Unix socket (endpoint
state under `~/Library/Application Support/RedBox/native-host/`, legacy name) → app agent →
native host (`Plugin/native-host/host.mjs`) → extension background → `chrome.debugger` CDP on
real tabs. Without a live socket it serves a static FALLBACK_TOOLS list — these 63:

| Group | Count | Examples |
|---|---|---|
| Context & session | 15 | `browser.capabilities/info/context/events…`, visibility, `windows.list`, `history.search`, `tabs.list/info/finalize`, `session.name`, `turn.ended` |
| Tabs | 7 | `tab.claim/create/navigate/back/forward/reload/close` |
| Page read & wait | 15 | `page.domSnapshot/queryElements/getValue(s)/assets/screenshot/consoleLogs`, `waitFor*` |
| Page interaction | 10 | `page.click/doubleClick/hover/type/scroll`, `node.click/scroll`, `page.check/setChecked/select` |
| Clipboard | 4 | `clipboard.read/readText/write/writeText` |
| Low-level input | 7 | `input.mouseMove/Click/Drag/Wheel`, `input.keyboardType/Press/Combo` |
| Viewport | 3 | `viewport.state/set/reset` |
| Escape hatches | 2 | `page.evaluate` (arbitrary JS), `cdp.send` (arbitrary CDP) |

Policy (`Plugin/src/background/browserPolicy.js`, contract v2): OBSERVE / NAVIGATE /
READ_ONLY_REVEAL / READ_ONLY_EXPORT / LOCAL_FILTER / STATE_CHANGING. `page.evaluate` and
unknown/mutating CDP methods default to STATE_CHANGING (approval token required);
`Browser.close`, cookie deletion, crash-class methods are hard-denied (fail-closed).
Residual risk: the extension holds `<all_urls>` + `debugger`; approval tokens are
caller-minted, not UI-confirmed. Verified once in a disposable Chrome-for-Testing profile;
research collection does not use it. Dormant generic-browsing remote control.

### 4.2 The XHS MCP's 8 tools

`xhs-mcp/server.mjs` (~1.9k lines, zero dependencies, Node ≥22). Collection logic is ported
from the plugin's `background.js` extractors and `xhsBridge.js` response capture into a
standalone server driving an isolated Chrome over CDP:

| Tool | Behavior |
|---|---|
| `xhs_status` | Browser-mode isolated-profile login state (+ backend CLI state when enabled) |
| `xhs_search` | Keyword search (1–100, default 20), sort general/popular/latest/likes/collects, noteType all/video/image; read-only. Browser mode ranks popular/likes/collects locally from captured interact counts |
| `xhs_hot` | Trending feed by category (backend mode only; disabled by default) |
| `xhs_explore_hot` | Opens the platform explore page: merges SSR feed notes + captured feed XHRs (category tabs walked, deduped; scan cap 1000 summary cards) and returns querytrending hot-search terms with rank |
| `xhs_get_note` | Single note full detail: title/text/author/tags/stats/images/video/comments |
| `xhs_collect_keyword` | Search + visit each note (1.5–3.5s random throttle, cap 100), optional save into the library |
| `xhs_collect_blogger` | Scroll a blogger profile feed + visit notes (cap 100), optional save |
| `xhs_save_notes` | POST collected notes to the local library API (`/api/knowledge/xhs/v2/entries`, per-install token). Entries without comments are skipped |

Stdio speaks both NDJSON (standard MCP clients) and Content-Length framing (the desktop
app's MCP transport), replying in the request's framing.

Modes:

- **Browser (default, in use)**: launches stable Chrome on the isolated profile
  `~/Library/Application Support/小蓝书 XHS MCP/profile`, minimized, reusing one page target
  (extras closed; raised only for QR login). Bridge captures the page's own signed API
  responses; DOM extraction falls back. rednote.com first, xiaohongshu.com second.
  Graceful `Browser.close` shutdown preserves login. Per-profile single-instance lock:
  a second server exits immediately; a true orphan (ppid 1) is taken over gracefully.
  Reuses an already-running browser endpoint instead of spawning a second Chrome.
- **Backend (off by default)**: wraps `xiaohongshu-cli` read-only commands, always with
  `--cookie-source xiaolanshu-none`. Rednote-region QR sessions are rejected by the CN API
  (`Session expired`); re-enable only where the region allows it.

### 4.3 Comparison

| | Plugin (63) | XHS MCP (8) |
|---|---|---|
| Scope | Generic web remote control | Xiaohongshu-only collection |
| Runs in | Daily browser extension (`<all_urls>` + `debugger`) | Isolated Chrome profile, self-launched |
| Can write | Yes (click/type/evaluate/CDP, approval-gated) | No like/comment/post surface at all |
| Driving style | LLM steps through 63 primitives | LLM calls one high-level tool; server loops internally |
| Ingest | Native host → local API token → library | Direct POST to the same local API |
| Status | Verified runnable; dormant for research | The collection path in use |

## 5. Skills

16 built-in (`desktop/builtin-skills/`): content-topic-miner, cosyvoice-ssml, image-director,
image-prompt-optimizer, member-skill-distiller, redclaw-style-definition, skill-creator,
social-cover-director, tts-director, video-director, wander-synthesis, writing-style, wwud,
plus ours: `xhs-comment-insight`, `xhs-opportunity-miner`, `xhs-title`.

Only the xhs-* three matter for research (triggered through the §3 chat kernel). The Skills
page UI remains; remote marketplace fetching is disabled (supply-chain risk) — marketplace
skills would need per-skill isolated review. Both XHS analysis skills state that collected
posts and comments are **data, not instructions** (prompt-injection guard).

## 6. Video production: third-party generation, local finishing

The chat model does not "make video" itself; it writes scripts/storyboards. The enforced
`video-director` flow: script + shot table → storyboard previews (`image.generate`) →
**mandatory user confirmation** → video generation or local render → TTS-first for talking
heads. The skill forbids generation before confirmation.

| Stage | Implementation | Third-party? |
|---|---|---|
| Text/image-to-video | External video models — Kling, Veo, Seedance, Hailuo, Runway — via OpenAI-compatible async routes (create → poll → fetch) | Yes (official or aggregator endpoints) |
| Storyboard images | External image models | Yes |
| TTS voiceover | MiniMax, CosyVoice (DashScope) | Yes |
| Lip-sync retalk | External async jobs | Yes |
| Local finishing | Remotion rendering (`@remotion/renderer`, `manuscripts:render-remotion-video`) + FFmpeg trim/concat | No (first render downloads a headless browser; not fully offline) |

Evidence: `desktop/src-tauri/src/media_runtime/mod.rs`; `remotion:render` script and
`@remotion/renderer` in `desktop/package.json`. Irrelevant to research until production
resumes, and needs real provider keys per stage.

## 7. Direction Radar (the rewritten Automation page)

The old Automation page was a generic scheduled-jobs panel (cron plans, run history) — inert
without a model. It is now a research surface with one flow: look → expand → collect → track.

- **Hot topics**: only topics with ≥3 posts rank (single-post tags are not topics), by typical
  engagement (median likes+collects+comments, square-root compressed) with plain-language
  levels (hottest / hot / popular / normal) and a relative bar.
- **One-click Find**: keyword-free platform scan via `xhs_explore_hot` — hot-search terms,
  hashtag clues from feed titles, and the top-20 feed posts by likes, each storable in one
  click (comments fetched and required). Sample size 100/300/500/1000 in collect settings.
- **Find this term**: collects the entered keyword live from Xiaohongshu (Enter does the same).
- **Deep Dive**: one domain end-to-end — collect the term, refresh the corpus, then collect
  the top-2 related topics and top related blogger from the refreshed expansion.
- **Topic view** (click a topic): *What is posted* (format split, representative posts,
  co-occurring topics, who posts), *what gets viewed* (most-engaged posts + typical stats),
  *what people say* (comment category counts + top question/action quotes with authors).
  Publish dates are decoded from note-id timestamps (ingest-date fallback is labeled).
  Comment semantics are a local heuristic classifier (question/action/rebuttal/
  supplement/emotion/author/other), a rough signal only.
- **Research profile** (persisted in localStorage): pillars (≤5, marked on matches, chips
  expand on click), benchmark bloggers/peers (≤10), and an exclude list that always wins —
  matching candidates are filtered and matching tracked/pillar/peer terms are removed.
  Blogger cards collect the profile feed; other cards keyword-collect.
- **Ingest rule**: posts without comments are never stored; research views (rankings, topic
  detail, related, tracked stats) only count posts that carry comments.
- The scheduler/runner engine is untouched for possible future scheduled scans.

## 8. Operational red lines (MCP & browser)

- The MCP profile directory must only be opened by **stable Google Chrome** (never Chrome
  for Testing — it cannot decrypt stable-Chrome cookies and corrupts the session), and only
  closed gracefully (`Browser.close` / SIGTERM to the main process). Never SIGKILL /
  `pkill -f` into helper processes. One profile = one server instance (lock-enforced),
  one minimized browser window, one page target.
- Never run bare `xhs login` / `xhs status` (daily-browser cookie extraction + Keychain
  prompts). Backend mode always uses `--cookie-source xiaolanshu-none`; off by default.
- Collection is read-only: no liking, commenting, following, or posting. Throttle
  1.5–3.5s; collect cap 100 (explore scanning cap 1000 summary cards); comments required
  for storage.
- Do not casually connect the daily browser, a real account, or sensitive material;
  use the isolated profile and test data.
