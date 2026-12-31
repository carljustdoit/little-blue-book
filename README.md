# 小蓝书 · little-blue-book

个人用的小红书调研工作台：采集笔记和评论存到本地，找出值得做的方向。

基于 [Beav](https://github.com/Jamailar/Beav) 开源源码（2.6.0）的个人 fork，只保留调研需要的部分：
资料库、方向雷达、对话与技能。创作生产、官方账号体系、多平台发布等上游功能在界面上已摘除（代码保留，可逆）。

> 个人、非商业使用。上游 LICENSE 与版权声明保留在根目录 `LICENSE`。

## 它能做什么

**方向雷达**是主页，逻辑只有两层：

1. **什么最热** — 本地话题榜（至少 3 篇帖子的话题按典型互动排名）；点「一键找」直接扫平台当下：
   热搜词排名 + 推荐流样本（100–1000 条帖子摘要）里最热的帖子，点「存」带评论进库。
2. **一个话题里面在发生什么** — 点话题展开：**发什么**（图文/视频构成、代表作、一起出现的话题、谁在发）、
   **看什么**（最热的帖子与典型赞藏评）、**说什么**（评论语义分布 + 追问/行动类原句）。

两个采集动作都在搜索框旁：

- **找这个词**：输入关键词（或回车），按所选篇数/排序直接去小红书采，带评论才入库
- **深挖**：选一个领域，连环采——领域词 + 最相关的 2 个话题 + 1 个相关博主主页

辅助：**档案**（方向 / 对标 / 不做，黑名单优先过滤一切结果）、采集设置（每轮篇数、排序、扫描样本量，
排序分综合/最热/点赞/收藏——找爆款用最热，找需求信号用收藏）、追踪列表（方向存着，随语料自动刷新统计）。

**资料库**是落点：每篇帖子的正文、图片、评论原文和元数据存在本地工作区（`workspace/knowledge/redbook/<noteId>/`），
没有评论的帖子不入库——评论区才是需求信号。资料只经手动采集增加，没有后台同步。

**对话**配上真模型后可用：`#` 引用资料库条目，配合自带技能 `xhs-comment-insight`（单篇评论洞察）、
`xhs-opportunity-miner`（跨笔记机会分析）、`xhs-title` 做分析。未配置模型时页面统计功能照常可用。

## 采集是怎么工作的

仓库自带一个零依赖的 XHS MCP 服务器（`xhs-mcp/server.mjs`，Node ≥ 22）：

- 在设置里注册为 MCP 服务器 `xiaolanshu-xhs`（command 为 `node`，args 指向该文件）
- 浏览器模式驱动一个**隔离的 Chrome 配置**（`~/Library/Application Support/小蓝书 XHS MCP/profile`），
  捕获页面自身的签名接口响应，DOM 提取兜底；双域名（rednote / xiaohongshu）按区域自动切换
- 工具：`xhs_status`、`xhs_search`、`xhs_explore_hot`、`xhs_get_note`、`xhs_collect_keyword`、`xhs_collect_blogger`、`xhs_save_notes`
- 红线：只读（不点赞/评论/发布）、1.5–3.5 秒随机节流、每轮上限 100 篇、评论必带才入库

首次使用先调 `xhs_status`，在弹出的隔离浏览器窗口扫码登录一次，会话保存在该配置里。

## 安全红线（必读）

- MCP 配置目录只能用**稳定版 Google Chrome** 打开（Chrome for Testing 解不开其 Cookie，会损坏登录态），
  且只能优雅关闭（`Browser.close` / SIGTERM 主进程），禁止强杀。
- 绝不裸跑 `xhs login` / `xhs status`（会抽取日常浏览器 Cookie 并弹 Keychain）；后端 CLI 模式默认关闭，
  启用时一律 `--cookie-source xiaolanshu-none`。
- 不要把日常浏览器、真实账号和敏感资料接入；本地 API（127.0.0.1:31937）有 per-install 令牌鉴权。

详见 [`docs/personal-fork/SECURITY-REVIEW.md`](docs/personal-fork/SECURITY-REVIEW.md) 与
[`docs/personal-fork/ARCHITECTURE.md`](docs/personal-fork/ARCHITECTURE.md)（模块地图、浏览器工具对比、操作红线）。

## 构建

```bash
cd desktop
pnpm install
pnpm exec tauri build --debug --bundles app --config personal-tauri.json
# 产物：src-tauri/target/debug/bundle/macos/小蓝书.app
```

## 文档

- `docs/personal-fork/` — 本 fork 的架构与安全审查记录
- `xhs-mcp/README.md` — XHS MCP 的设置、登录与环境变量
- `docs/features/` — 上游功能文档（大量内容对应已隐藏的创作动线）
