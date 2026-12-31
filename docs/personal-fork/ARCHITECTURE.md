# 小蓝书（Beav 个人 fork）架构与模块地图

> 记录日期：2026-12-30。基于对本仓库源码的实际盘点（非上游文档转述）。
> 本 fork 定位：个人、非商业的小红书市场调研工具——采集笔记/评论存入本地知识库，
> 用对话与技能做热点与低供给方向分析。上游 LICENSE 保留在仓库根目录。
> 安全审查记录见同目录 `SECURITY-REVIEW.md`。

## 0. 总览数

全仓约 **360,706 行代码**，我们实际只用其中一小部分：

| 层 | 数量 | 说明 |
|---|---|---|
| 前端 LOC | 96,230 | `desktop/src/`（.ts/.tsx） |
| Rust 后端 LOC | 231,453 | `desktop/src-tauri/src/`，513 个 .rs 文件 |
| 浏览器插件 LOC | 31,225 | `Plugin/src/`，54 个 JS 文件 |
| XHS MCP LOC | 1,798 | `xhs-mcp/server.mjs`（我们自加，零依赖 Node ≥22） |
| 前端页面 | 18 | 见 §1 |
| 前端 features | 16 | `desktop/src/features/*/` |
| 前端组件文件 | 31 | `desktop/src/components/`（顶层 16 + 子目录 15） |
| Rust 顶层模块文件 | 35 | `assistant_core.rs`、`knowledge.rs`、`runtime.rs` 等平铺文件 |
| Rust 子目录模块 | 33 | `agent/`、`runtime/`、`tools/`、`commands/`、`mcp/`、`scheduler/` 等 |
| IPC 命令文件 | 216 | `desktop/src-tauri/src/commands/`，45+ 个命令域，是后端最大一块 |
| 内置 Skills | 16 | `desktop/builtin-skills/`，见 §5 |
| Agent 内置工具描述符 | 20 | `desktop/src-tauri/src/tools/catalog.rs`（8018 行） |
| 插件浏览器工具 | 63 | `Plugin/mcp-server.mjs` 的 FALLBACK_TOOLS，见 §4 |
| XHS MCP 工具 | 7 | `xhs-mcp/server.mjs`，见 §4 |

## 1. 前端页面（18）与本 fork 的可见性

源码里有 18 个页面（`desktop/src/pages/*.tsx`）：Advisors、Approval、Archives、
Automation、Chat、CoverStudio、CreatorProfiles、GenerationStudio、Home、ImageGen、
Knowledge、MediaLibrary、RedClaw、Settings、Skills、Subjects、Team、Wander。

本 fork 只做 UI 层摘除（代码与数据保留，可逆）：

- **左侧导航只剩 4 个入口**：New chat（RedClaw）、Knowledge、Direction Radar
  （复用 `Automation.tsx` 文件重写的方向雷达页）、Skills。
- **设置只剩 AI 与通用两页**（`brand.config.json` 的 `visibleSettingsTabs`）。
- 隐藏的有：Home、Wander、MediaLibrary（素材库）、Team、Advisors、Subjects、
  CreatorProfiles、Archives、CoverStudio、GenerationStudio、ImageGen 等创作生产页；
  官方 AI 面板、YouTube 知识项、技能市场远程拉取、deep-link  schemes 均已停用/注销。

## 2. 按产品功能归并的 12 大系统

1. **对话/Agent 内核** — Chat + RedClaw 外壳、agent loop、runtime 交互式循环、会话检查点。详见 §3。
2. **模型供应商层** — OpenAI 兼容 / Anthropic / Gemini 等协议适配（`provider_runtime/`、
   `ai_model_manager/`、`llm_transport/`），供应商包括 openai、anthropic、dashscope、
   minimax、volcengine、openrouter 等。
3. **工具系统** — `tools/catalog.rs` 20 个内置工具描述符（Read/List/Search/Write/Operate、
   shell/bash、knowledge_*、mcp、skill、workflow、editor、runtime_control 等）+ 执行器 +
   破坏性工具审批门。
4. **Skills 技能系统** — 16 个内置技能、技能激活/蒸馏、（已停用的）远程市场。详见 §5。
5. **知识库** — catalog 索引（`knowledge_index/`，含 likes/collects/comments_count 列与排序）、
   文档解析（`document_ingest/`、`document_parse/`）、全文检索、持久化（`persistence/`）。
6. **媒体生成** — 图片/视频/TTS/对口合成，全部走第三方供应商接口。详见 §6。
7. **稿件生产链** — manuscript 编辑器、Remotion 本地渲染、FFmpeg 侧车。
8. **浏览器采集与控制** — 插件 63 个通用浏览器工具 + 自加 XHS MCP 7 个专用工具。详见 §4。
9. **团队/多 Agent** — Advisors、Team 房间、`subagents/`、`agent_hub/`、collab runtime。
10. **自动化调度** — `scheduler/`、RedClaw 的 runner/heartbeat 定时引擎。原 Automation UI
    已被方向雷达替换；调度引擎本身保留，未来可复用做定时巡检。
11. **官方生态** — 账号绑定（`official/`、`accounts.rs`、`auth.rs`）、会员（`membership/`）、
    微信公众号、电商平台（`features/ecommerce-platforms/`）、ACP 网关、deep-link。
    改名后官方路径已失效，本 fork 不用。
12. **系统层** — 通知、诊断（默认不上传，见 SECURITY-REVIEW）、分析统计、日志、事件、
    工作区（`workspace/`）、本地 API（127.0.0.1:31937，令牌鉴权）。

对调研目标的实际用图：

- **在用**：知识库、采集（XHS MCP）、对话 + 技能、方向雷达。
- **可复用底座**：调度引擎（定时巡检）、子 Agent、文档解析。
- **纯生产链/无关**：媒体生成、稿件渲染、团队协作、官方账号会员、电商微信。

## 3. New chat（RedClaw）的逻辑链路

New chat 是三层套娃：`RedClaw.tsx`（2542 行，外壳）→ `Chat.tsx`（5389 行，对话本体）
→ Rust 命令层 → agent/provider → 模型与工具循环。

```
RedClaw.tsx（侧栏：技能管理、团队房间、历史抽屉、文件预览、runner/heartbeat 状态）
  └─ Chat.tsx（消息列表、输入框、@成员/#知识库/技能/素材 提及）
       │  IPC: chat:send-message        （desktop/src-tauri/src/commands/chat.rs）
       ▼
build_chat_send_turn（agent/chat.rs，按 session_id 前缀判断 RedClaw 会话）
       │
       ▼
execute_prepared_session_agent_turn（agent/loop.rs）
  1. resolve_chat_exchange_context（agent/session.rs）：定 runtime_mode
     （chat/redclaw/wander/team/稿件编辑器…由会话元数据推导）、工作会话 ID
  2. RedClaw 首轮 → handle_redclaw_onboarding_turn：本地 onboarding 劫持首轮，
     不调模型（定位 + 文风定义，隐藏技能自动激活）
  3. 正常轮次 → resolve_chat_exchange_response_stage（agent/provider.rs）：
     按 runtime_mode 收敛模型配置 → 解析最终配置（未配置则报"当前未配置可用模型"）
     → 按协议进交互运行时（runtime/interactive_loop.rs）
  4. 工具循环：模型可调动作工具、MCP 工具（§4）、资源工具（查知识库、激活技能）；
     破坏性 MCP 工具先走审批（界面确认 → chat:confirm-tool 放行；令牌由调用方铸造，
     不是界面用户确认——见 SECURITY-REVIEW 残余风险）
  5. 收尾：消息落盘、检查点、自动标题；RedClaw 会话额外后处理
     （agent/chat.rs 的 save_redclaw_outputs：检测回复意图，产物自动存为稿件文件；
      图片生成等媒体任务挂到会话上显示进度）
```

前端 `sendMessage`（Chat.tsx）把正文 + 附件 + `@成员` + `#知识库引用` + 技能提及 +
素材引用拼成带标签的 `displayText` 发给后端。

RedClaw 外壳比普通 Chat 多的：技能管理、团队房间与成员蒸馏、历史抽屉、文件预览、
Runner/Heartbeat（默认约 20 分钟一 tick、每 tick 最多 2 个自动任务；心跳 30 分钟——
即原 Automation 的后台引擎，页面状态仍嵌在 RedClaw 内）。

**对调研的结论**：能用的只有内核——普通对话 + `#` 引用知识库 + 技能激活
（`xhs-comment-insight`、`xhs-opportunity-miner` 走这条）。onboarding 劫持、团队房间、
定时 runner、产物自动落盘、媒体进度全是创作生产链，对调研零价值。本 fork 保持其隐藏，
只用对话内核。

> 注意：当前 app 里的模型配置是假的 `http://127.0.0.1:9/v1` + `test-only` 密钥，
> 不是可用配置。配真模型前对话/技能都会在供应商请求处失败，不要当可用 AI 配置对待。

## 4. 浏览器采集与控制：插件 63 工具 vs XHS MCP 7 工具

一句话：**插件 63 工具 = 通用浏览器遥控器**（任何网站、能点能打字）；
**XHS MCP 7 工具 = 小红书专用只读采集器**。

### 4.1 插件的 63 个浏览器工具

`Plugin/mcp-server.mjs` 是 MCP 转发壳：LLM 经 stdio MCP 调用它 → Unix socket
（端点状态文件在 `~/Library/Application Support/RedBox/native-host/`，旧名残留）
→ app agent → Native Messaging 原生宿主（`Plugin/native-host/host.mjs`）→ 扩展
background → `chrome.debugger` CDP 操作真实标签页。拿不到实时清单时用静态
FALLBACK_TOOLS 兜底，也就是下面这 63 个：

| 组 | 数量 | 工具举例 |
|---|---|---|
| 上下文与会话 | 15 | `browser.capabilities/info/context/events/events.summary/sessionEvents`、`browser.visibility.get/set`、`windows.list`、`history.search`、`tabs.list`、`tab.info`、`tabs.finalize`、`session.name`、`turn.ended` |
| 标签页操作 | 7 | `tab.claim/create/navigate/back/forward/reload/close` |
| 页面读取与等待 | 15 | `page.frames/waitForLoadState/waitForURL/waitForTimeout/domSnapshot/waitForSelector/queryElements`、`page.isVisible/getValue/getValues/getAttribute/isChecked`、`page.consoleLogs/assets/screenshot` |
| 页面交互 | 10 | `page.click/doubleClick/hover`、`node.click`、`page.scroll/node.scroll`、`page.type`、`page.check/setChecked/select` |
| 剪贴板 | 4 | `clipboard.read/readText/write/writeText` |
| 底层输入 | 7 | `input.mouseMove/mouseClick/mouseDrag/mouseWheel`、`input.keyboardType/keyboardPress/keyboardCombo` |
| 视口 | 3 | `viewport.state/set/reset` |
| 逃生舱 | 2 | `page.evaluate`（页面执行任意 JS）、`cdp.send`（任意 CDP 命令） |

**策略门**（`Plugin/src/background/browserPolicy.js`，contract v2）：动作分
OBSERVE / NAVIGATE / READ_ONLY_REVEAL / READ_ONLY_EXPORT / LOCAL_FILTER /
STATE_CHANGING 六级。`page.evaluate` 与未知/改状态类 CDP 方法默认 STATE_CHANGING，
必须带 approval token；`Browser.close`、删 Cookie、崩溃类方法在黑名单直接拒绝
（fail-closed）。残余风险：扩展持有 `<all_urls>` + `debugger`，LLM 在里面跑时理论上
能碰日常浏览器任意标签页；approval token 由调用方铸造，并非界面用户确认。

现状：只在一次性 Chrome for Testing 配置验证过（徽章显示"小蓝书 控制中"），
调研采集不用它。它是留给未来通用网页调研的遥控器，当前闲置。

### 4.2 XHS MCP 的 7 个工具

`xhs-mcp/server.mjs`（1583 行，零依赖，Node ≥22）。采集逻辑从插件的
`Plugin/src/background.js` 提取器（extractXhsVisibleNoteLinksPayload /
extractXhsNotePayload / extractXhsCommentsPayload / scrollXhsSearchTab）与
`Plugin/src/xhsBridge.js` 的响应捕获移植而来，执行环境换成自管的隔离浏览器：

| 工具 | 行为 |
|---|---|
| `xhs_status` | 报告浏览器模式隔离配置的登录态，后端模式下还有 CLI 登录态 |
| `xhs_search` | 关键词搜索（1–100 条，默认 20），sort=general/popular/latest/likes/collects，noteType=all/video/image；只读（浏览器模式下 popular/likes/collects 按捕获卡的互动数本地排序） |
| `xhs_hot` | 按分类（fashion/food/cosmetics/movie/career/love/home/gaming/travel/fitness）刷热门 feed，可选逐篇取详情 |
| `xhs_get_note` | 单篇全文：标题/正文/作者/标签/赞藏评/图片/视频URL/评论（默认带评论，上限 50） |
| `xhs_collect_keyword` | 搜索 + 逐篇访问，1.5–3.5s 随机节流（与扩展同节奏），上限 100，可选 `saveToXiaolanshu=true` 直接入库 |
| `xhs_collect_blogger` | 滚博主主页 feed + 逐篇访问，上限 100，可选入库 |
| `xhs_save_notes` | 把已采的笔记对象 POST 到本地知识库 API（`/api/knowledge/xhs/v2/entries`，读 store 目录里的 per-install 令牌）；需桌面 app 在运行 |

两种模式：

- **浏览器模式（默认，在用）**：拉起隔离稳定版 Chrome 配置
  `~/Library/Application Support/小蓝书 XHS MCP/profile`，CDP WebSocket 驱动；
  注入桥接捕获页面自身带签名的 API 响应，DOM 提取兜底；
  `www.rednote.com` 优先、`www.xiaohongshu.com` 兜底（按网络区域自动切换）；
  关闭走 `Browser.close` 优雅退出保住登录态。**不碰日常浏览器**。
- **后端模式（`XIAOLANSHU_XHS_MCP_BACKEND`，默认关）**：包装 `xiaohongshu-cli`
  的只读命令，每次调用强制 `--cookie-source xiaolanshu-none`（绝不裸跑 `xhs login`，
  那会抽取日常浏览器 Cookie 并弹 Keychain）。rednote 区域扫码会话被国内接口拒绝
  （`Session expired`），待有国内网络再启用。

### 4.3 两者对比

| | 插件 63 工具 | XHS MCP 7 工具 |
|---|---|---|
| 定位 | 通用网页遥控 | 小红书专用采集 |
| 运行位置 | 日常浏览器扩展（`<all_urls>`+`debugger`） | 隔离 Chrome 配置，自拉自关 |
| 能写吗 | 能（点击/输入/evaluate/CDP，审批门拦截） | 不能，工具层无点赞/评论/发布 |
| 调用方式 | LLM 逐步调原语自己拼流程 | LLM 调一个高层工具，服务端内部完成滚动/访问/提取 |
| 入库 | 经原生宿主取本地令牌写本地 API | 采完可选直接 POST 入库（同一令牌机制） |
| 现状 | 已验证可运行，调研不用，闲置 | 实际采集在用（库内笔记均由此采入） |

## 5. 技能（Skills）

`desktop/builtin-skills/` 共 16 个：content-topic-miner、cosyvoice-ssml、
image-director、image-prompt-optimizer、member-skill-distiller、
redclaw-style-definition、skill-creator、social-cover-director、tts-director、
video-director、wander-synthesis、writing-style、wwud，加上我们自加的
`xhs-comment-insight`、`xhs-opportunity-miner`、`xhs-title`。

对调研有用的只有 xhs-* 三件套（走 §3 的对话内核触发）；其余多为创作生产技能。
技能页 UI 保留，但远程市场拉取已停用（供应链风险）；要用市场技能需逐个隔离审查。

## 6. 视频生产链：第三方服务为主，本地只做合成

"聊天模型自己会做视频"是误解——模型只写脚本/分镜，真正的生成全是外部服务：

强制流程（`video-director` 技能编排）：写脚本 + 分镜表 → 生成分镜预览图
（`image.generate`）→ **必须等用户确认脚本+分镜** → 调视频生成或本地渲染 →
口播类先 TTS 后对口型。技能明文规定确认前不许调视频生成。

| 环节 | 实现 | 第三方？ |
|---|---|---|
| 文生/图生视频 | 外部视频模型接口：Kling（可灵）、Veo、Seedance、Hailuo（海螺）、Runway，走 OpenAI 兼容异步路由（建任务 `…/videos/generations/async` → 轮询 → 取成片） | 是，端点可填官方或聚合商 |
| 分镜图 | 外部图片模型（OpenAI Images 等同类接口） | 是 |
| 配音 TTS | MiniMax、CosyVoice（阿里 DashScope）等 | 是 |
| 对口型 retalk | 外部接口建任务再轮询（`/ai/video-retalk/jobs`） | 是 |
| 本地合成 | Remotion 本地渲染（`@remotion/renderer`，`manuscripts:render-remotion-video`）+ FFmpeg 转码裁剪拼接 | 否（但 Remotion 首次渲染需联网下载无头浏览器，不是纯离线） |

代码侧证据：`desktop/src-tauri/src/media_runtime/mod.rs` 内含上述模型名与路由；
`desktop/package.json` 有 `remotion:render` 脚本与 `@remotion/renderer` 依赖。

对调研无用：这是下游创作环节，且需逐项配供应商密钥（我们现在只有假模型地址，
一跑就在供应商处失败）。等方向结论出来、真开始做内容时再配。

## 7. 方向雷达（原 Automation 的改造）

原 Automation 是通用定时任务面板（cron 计划/运行历史/参数），没模型时纯空转。
已推倒重写为方向雷达（`desktop/src/pages/Automation.tsx`，导航名"方向雷达"）：

种子词 → 在本地知识库样本中子串匹配 → 扩展共现标签（覆盖过半样本的平台标签如
"小红书"自动排除）与相关博主 → 候选卡片（样本量、均赞、均藏、收藏比、代表作）→
一键追踪（localStorage）→ 卡片"采集"按钮复制一段可粘贴指令，交给 Agent 用
`xhs_collect_keyword` 补样本。调度引擎（scheduler/runner）未动，日后做定时巡检时复用。

页面顶部有「档案」区（借 Creator Studio 的 Channel Profile）：方向（最多 5）、对标（最多 10）、不做——
不做优先于一切：命中的候选直接过滤，并从追踪/方向/对标里摘掉；命中方向的候选标「方向内」。
档案存 localStorage（`xiaolanshu.direction-radar.profile`）。状态行只报本地真实量（样本篇数、上次更新时间）。
「一键找」调 MCP 的 `xhs_explore_hot`：浏览器模式打开平台探索页，合并服务端渲染的推荐流与
querytrending 热搜词（账号/区域个性化信号），返回热搜词排名 + 推荐流笔记摘要；点词条可直接展开或采集。
「热门话题」区只收 ≥3 篇的话题（单篇标签不算话题），按话题典型互动（赞+藏+评中位数）排名，热度分用平方根压缩：篇数、发帖日期跨度（笔记 ID 内嵌时间戳，缺失时回退入库日期并标注）、
赞/藏/评中位数、以及评论语义粗分（追问/行动/反驳/补充/情绪/作者，本地规则分类，只作信号）。平台级标签自动排除。
候选卡与追踪行的「采集」是真一键：经 app 的 `mcp:call` 通道（tools/call）直调
`xhs_collect_keyword`（带评论、直接入库），不走聊天、不需要模型；
篇数（10/20/30/50/100，默认 20）与排序（综合/最热/点赞/收藏）由页面选择器决定并持久化：
最热/点赞面向找爆款，收藏偏向找值得囤的高价值内容；
服务器在设置 MCP 里注册为 `xiaolanshu-xhs`，未注册时用同 id 的内联定义兜底。
为此 xhs-mcp 的 stdio 支持双分帧：标准客户端 NDJSON，app 内 Content-Length 分帧，回复跟随请求分帧。

## 8. 操作红线（MCP 与浏览器）

- MCP 配置目录只能用**稳定版 Google Chrome** 打开，绝不能用 Chrome for Testing
  （解不开稳定版 Cookie，会损坏登录会话），且只能优雅关闭（`Browser.close`/
  SIGTERM 到主进程），禁止 SIGKILL/`pkill -f` 连坐杀子进程。
- 绝不裸跑 `xhs login` / `xhs status`（会抽日常浏览器 Cookie 并弹 macOS Keychain）；
  后端模式一律 `--cookie-source xiaolanshu-none`，且该模式默认关闭。
- 采集只读：不点赞、不评论、不发布；节流 1.5–3.5s；单次上限 100（页面可选 10/20/30/50/100，默认 20；100 篇带评论约需 8–15 分钟）。
- 日常浏览器与真实小红书账号不要随意接入；用隔离配置与测试数据。
