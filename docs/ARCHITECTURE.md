# 技术实现细节

给想改代码/排查问题的人看的，日常使用不需要读这份文档。

## 数据流

```
~/.claude/projects/*.jsonl（本地扫描）+ api.anthropic.com/api/oauth/usage ─┐
~/.codex/sessions/**/rollout-*.jsonl + chatgpt.com/backend-api/wham/usage ─┤
~/.kimi-code/{credentials,sessions,session_index.jsonl} + coding/v1/usages ─┤
api.deepseek.com/user/balance + ~/.dsh/sessions/**.zstd ────────────────────┤
openrouter.ai /credits + /analytics/query（management key）─────────────────┤
cli-chat-proxy.grok.com/v1/billing + ~/.grok/{sessions,logs} ───────────────┤   server/adapters/*.mjs
Cursor state.vscdb + api2.cursor.sh DashboardService ───────────────────────┤   （TTL 缓存 + stale 降级，
Antigravity 本地 hub（daemon/hub_*.json）RetrieveUserQuotaSummary ──────────┘    单渠道失败不拖垮整包）
        ↓
server/server.mjs —— 127.0.0.1:8177：静态托管 + /api/{health,quota,status,token-series,by-project,cost-summary}
        ↓
real-source.js createHttpSource('/api')  ←→  与 MockSource 同接口
        ↓
usage-board.js（store + 轮询 + 告警推导 + localStorage 历史 + 渲染）
```

前端默认走 HttpSource。`window.__board = { state, refresh, switchTab, setTheme, setPanelCollapsed, openShare, drawShareCard }` 供调试。

## 九渠道来源与字段对照

| 渠道 | 配额 | Token 序列 |
|---|---|---|
| Claude Code | **官方直连（主）**：`GET https://api.anthropic.com/api/oauth/usage`（需 `anthropic-beta: oauth-2025-04-20` 头；未公开接口，可能漂移）。凭证：env `CLAUDE_CODE_OAUTH_TOKEN` → `~/.claude/.credentials.json` → Keychain（`Claude Code-credentials`，hex 先解码）。**回退**：本地加权估算（`server/claude-quota.mjs`，见下）。都不通 → offline。不做 token 刷新写回（与 CLI 并发写回有 refresh_token 轮换冲突风险），仅 401 重读凭证重试一次 | **本地增量扫描** `~/.claude/projects/*/*.jsonl` 及子智能体日志 `~/.claude/projects/*/<会话id>/subagents/agent-*.jsonl`（Explore/搜网页等后台小模型的独立消耗，不在主会话文件里，message.id 不重叠）：`type=="assistant"` 记录的 `message.usage`，按 `message.id` 去重，过滤 `model=="<synthetic>"`，cwd 取记录的 `cwd` 字段；扫描同时累计 UTC 小时桶供配额兜底使用。**可选历史回补**：本地 jsonl 会被 Claude Code 自身的清理策略删掉早期记录；`claude.mjs` 支持从 `server/data/claude-feb-backfill.json`（文件名/路径硬编码，不进 git）合入补充行，标 `bf:1` 免于扫描窗口裁剪，读不到文件时静默跳过；`{ rows: [{date, model, input, output, cacheRead, cacheWrite}] }` 格式，字段含义见文件自带的 `_comment` |
| Codex | **官方直连（主）**：`GET https://chatgpt.com/backend-api/wham/usage`（headers：`originator: Codex Desktop`、`OAI-Product-Sku: CODEX`）。凭证：`~/.codex/auth.json` 的 `tokens.access_token`。窗口 ≤12h→5小时，否则→7天。**回退**：rollout jsonl 尾部 `rate_limits` | rollout jsonl 的 `token_count` 事件 `payload.info.last_token_usage`（turn 增量；权威量=input−cached+output）；model/cwd 取 `turn_context` 事件。Codex 会把不活跃的老会话压成 `.jsonl.zst`，也会在你恢复这些会话时解压回 `.jsonl` 继续追加：压缩副本整份读一次并记下解压后字节数，之后同名 `.jsonl` 重新出现就从该偏移接着读（既不重读也不跳过） |
| Kimi Code | `GET https://api.kimi.com/coding/v1/usages`（复数，单数 404）。Bearer 读 `~/.kimi-code/credentials/kimi-code.json`。token 15 分钟过期：401 重读凭证重试一次，失败走 stale；offline 必带原因（未安装/未登录/凭证过期，`offlineNote()`） | `session_index.jsonl` → `agents/*/wire.jsonl` 里 `usage.record` + `usageScope=="turn"`；cwd 取 session 的 `workDir` |
| DeepSeek | `GET https://api.deepseek.com/user/balance`，key 手解 `~/.dsh/.credentials.yaml` | `~/.dsh/sessions/**/session.jsonl.zstd`（`zstd -dc`），`chunk.type=="usage"` |
| OpenRouter | `GET /api/v1/credits` + `GET /api/v1/auth/key`（key 类型检测）。key 配置：`server/.env` 或环境变量 | **需 management key**（Settings → Management Keys）。序列用 `POST /api/v1/analytics/query`（一次拿 45 天）。花费为真实 USD。无项目维度 |
| Grok | **双凭证识别（`pickGrokCredentials`，cursor 优先、跳过过期项）**：① `cursor::session`（Grok Build 桌面客户端与 2.x 新版 CLI 共用 `~/.grok/auth.json`，issuer=cursor.com，约 60 天）→ `POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus` 读 SuperGrok 7 天池（旧 billing 接口不认此 key，会 401）；② `https://auth.x.ai::*`（约 6 小时）→ `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits`。请求带 `x-xai-token-auth: xai-grok-cli`（CLI 自己的头）。**注意**：账单对 0 用量**省略** `creditUsagePercent`（proto3 隐式存在），所以「字段缺省」不等于免费档——用 `GET /v1/settings` 的 `subscription_tier_display` 区分：付费档（如 SuperGrok）且 `currentPeriod` 正在进行 → 缺省按 0%；周期已结束 → 暂缺（旧回复不代表新周期）。免费档才走另一条：额度信号来自推理 429 报错文本（`subscription:free-usage-exhausted`），从 `unified.jsonl` 尾部解析。付费套餐的周额度池是**账号级**的（Grok Build 与其他 Grok 产品共用，账单里的 `productUsage` 是池内分摊；有用量时才出现，且百分比为整数）。`expires_at` 已过的凭证跳过直连请求，走日志兜底（周期已结束的日志记录不可信）；offline 同样必带原因 | `~/.grok/sessions/*/*/updates.jsonl`：每轮结束记录的 `params.update.usage`（逐轮、按模型；`inputTokens` 含缓存读写）。整个会话没有这种记录时才退回 `params._meta.totalTokens`（上下文体积快照，按回落分轮取峰值求和，明显偏低）。以上为终端版；桌面版另读 `~/.grok/agent-host-daemon/daemon.log` 的 `Setting token details for client token ring` 行（每次请求一行，`inputTokens` 含缓存），记录按内容去重存 `server/.cache/grok-desktop.json` |
| Grok Bot | **配额**：优先 Cursor 凭证调 `api2.cursor.sh`（Sand 协议），网络失败或 401 时回退读取桌面客户端本地切片（`~/Library/Application Support/Grok Bot/sand-client-persistence/` 下的 `weekly-usage.cache`，Base32 编码，过期标 stale/离线；远端套餐不含直接抛出）。均无记录则 `unconfigured` | **会话切片真增量扫描**：扫描 `sand-client-persistence/` 下的 `transcript.replicas.*` 会话切片，按 role 分类并按 entry id / requestId 双重去重，持久化累计缓存至 `server/.cache/grokbot-scan.json` 防止切片滚动截断丢失历史；在 Coding Agent 面板标明「会话文本估算（仅本地可见部分）」，暂不进费用估值与订阅回报 |
| Cursor | `POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage`。凭证：`state.vscdb`（复制到临时目录只读打开）| 无本地干净日志，`tokenData:false`，不进 Token tab |
| Antigravity | **配额**：① 桌面版（及以 hub 方式运行的 agy）在 `~/.gemini/<产品>/daemon/hub_*.json` 写本地服务端口与 CSRF 令牌，带 `x-codeium-csrf-token` POST `RetrieveUserQuotaSummary`（body 带 `{"forceRefresh":true}` 实时回源，否则 hub 返回内存缓存的旧配额，会与客户端 Usage 弹窗不一致），毫秒级（不带令牌返回 401，旧版从 `cli-*.log` 正则端口的做法因此失效）；② 没有 hub、只有命令行 agy 时退回 `agy -p /usage --output-format json`（只读、不发 prompt，每次约 9 秒并新增一个 `cli-*.log`），至少隔 10 分钟才真正跑一次，失败也计入，中间复用上次结果重算倒计时。都不在跑则 `dormant`；在跑但读取失败，有 24 小时内旧快照为 `stale`，否则 `offline`（不依赖 Token 序列，两条数据源独立）。hub 文件的思路参考 Antigravity 插件 Usage & Speed Monitor（GPL，只借鉴思路，未拷贝代码） | **本地增量扫描**（不依赖 agy 运行）：`~/.gemini/antigravity-cli/conversations/*.db` 的 `gen_metadata` 表，手写 varint 解码器解 protobuf（`node:sqlite` 优先，无该模块时回退 `sqlite3` CLI），严格走 `field 1(Response)→field 4(Usage)→field 1/3/5(in/out/cache)` 路径，非该路径或单值超 `MAX_TOKENS_PER_STEP`（5,000,000，防止误读到时间戳等无关字段）一律判为非法丢弃；cwd/日期从 `brain/<cid>/.system_generated/logs/transcript.jsonl` 里的 `step_index`/`created_at` 关联；增量缓存 `server/.cache/antigravity-scan.json`（该表混有非生成事件，是社区贡献 PR 反复调试后才收敛到这条严格路径，见 repo PR #1） |
| Gemini API | 无配额/余额接口（Gemini API 官方不提供用量查询，只有 AI Studio 网页），`kind:'usage'` 卡只显示今日 token/次数，不伪造配额条。**与 Antigravity 的分界**：Antigravity 只能 Google 账号登录、耗订阅额度；Gemini CLI 的 Google 登录已于 2026-06-18 停服，剩下的是付费 API key 用户——所以本渠道 = 按 token 付费的 Gemini，两渠道不重叠。判定 `unconfigured` 看是否真扫到会话文件，**不能看 `~/.gemini` 目录**（Antigravity 也会建） | **Gemini CLI**：`$GEMINI_CLI_HOME`（缺省 `~`）`/.gemini/tmp/<项目短名>/chats/**/*.jsonl`（旧版 `.json` 整文件；sandbox-exec 下在 `~/.cache/.gemini`）。追加式，同一消息更新会整条重写（同 `id`）→ 按 id 后写覆盖；`$rewindTo` 回退不剔除（token 已花）；文件变小 = 被原子重写 → 整份重扫。`tokens` 直取 API `usageMetadata`：`input` **含** `cached`，`thoughts`/`tool` 独立 → 新鲜输入 = input+tool−cached，输出 = output+thoughts。cwd 由 `projects.json` 反查短名。**OpenCode**：`$XDG_DATA_HOME`（缺省 `~/.local/share`）`/opencode/opencode*.db` 的 `message` 表，只取 `role=assistant` 且 `providerID ∈ {google, google-vertex}`（走 OpenRouter 的已算在 OpenRouter 渠道）；OpenCode 存的 tokens 已归一化（input **不含** cache、output **不含** reasoning）→ 直接相加，**口径与 Gemini CLI 相反**。cwd 取 `session.directory`。旧版 `storage/message/*.json` 不读（已迁入 SQLite，同读会重复）。格式均按两者官方源码实现（`chatRecordingService.ts` / `session.ts getUsage`） |

**`unconfigured` vs `offline`**：Kimi/Grok/Cursor/DeepSeek 四个适配器在请求前先判凭证目录
是否存在——目录都不存在（从没跑过这个工具）直接返 `unconfigured`（灰色，不进告警横幅）；
目录存在但请求失败才是真的 `offline`（红色，进告警横幅，且必带原因）。两者不能混，
否则没装的工具会被误报成"服务离线"。

## Claude 本地加权配额估算（`server/claude-quota.mjs`）

官方 OAuth 直连不可用时，不再起 `npx ccusage` 子进程，而是复用 `claude.mjs` 增量扫描出的
UTC 小时桶（`claude-scan.json` 的 `hours`，与按日 Token 行同一次扫描、1 分钟 TTL）：

- **统一权重**：按 `config.json` 的 `modelPrices` 刊例价折算等效美元，同时体现模型价差
  （Opus / Sonnet / Haiku）与 token 类型价差（output ≈ 5×input，cacheWrite ≈ 1.25×，
  cacheRead ≈ 0.05~0.1×），避免原始 token 计数把缓存读和输出等权、或被历史高用量周稀释到不动。
- **窗口重建**：5 小时块按「首个消息所在 UTC 整点起 5 小时」重建；7 天窗口用双指针求滚动
  7×24h 加权成本。
- **预算校准**：套餐真实上限并非固定常数。官方直连成功时自动用「当前窗口加权成本 ÷ 官方
  usedPct」反推预算，写入 `server/data/claude-quota-calibration.json`（不进 git，30 天过期；
  同一周窗口内沿用官方重置倒计时，跨周退化为滚动 7×24h 并沿用预算）。也可在 Claude Code 里
  输入 `/usage` 查看百分比后手动校准：`node server/tools/claude-calibrate.mjs --5h 12 --7d 34`
  （`--show` 查看、`--clear` 清除，运行中的看板 ≤1 分钟热加载）。无有效锚点时退回「加权历史
  峰值」先验，副标注明「待官方校准」。

## 项目维度（GET /api/by-project）

按工作目录聚合 token 用量。各渠道 cwd 来源见上表。扫描缓存结构 v2（rows 带 cwd）。

**项目别名归并**：`server/config.json` 的 `projectAliases: { 被归并路径: 目标路径 }`，
server 端合并 tokens/byChannel，被合并的行带 `mergedFrom`，前端显示"已合并 N 个目录"标记。

## 费用预估与套餐回报（GET /api/cost-summary?days=N）

按 模型×token类型 用刊例价折算等效 API 费用，与订阅月付对比出 ROI。

口径：input（未命中缓存部分）× input 价 + cacheRead × cacheRead 价 + cacheWrite × cacheWrite 价
+ output（含 reasoning）× output 价；ROI = 等效费用 ÷（月付折算 × days/30）。OpenRouter 用真实
花费（非估算）；DeepSeek 按量计费；Grok 含终端版与桌面版的本地记录。免费档 ROI 显示 ∞。
Gemini 价格取自官方定价页（`config.json` 里 `_gemini_comment` 注明取价日期）：3.6/3.7/3.8 Flash
是 2026-12-31 前的优惠价，之后翻倍需手动更新；Pro 取 ≤200k 上下文档，超长上下文会低估。
Antigravity 里的 `gemini-*` 模型也按同一张表折算等效费用。

`subscriptions` 现在优先通过 Token 用量 tab 的下拉选择器写回（`POST /api/config/subscription`），
也可以直接改 `server/config.json`，两种方式等效。

## 调研备忘：社区共识

为 Coding Agent 补监控面板的同路数项目不少，结论一致：这些"未公开接口"是事实标准做法——
QuotaDot（Claude/Codex 直连的出处）、CodexIsland、aiquokka、llmquota 等都是读本地凭证 + 调
客户端同款端点。Grok 的 billing 接口与 Cursor 的 DashboardService 亦出自该圈子的抓包/逆向共享。
共同风险：接口随时漂移，所以每个渠道都必须有降级链。

## 缓存与性能

- 每渠道 SWR 缓存：quota 60s；token 序列 1–10min（Claude 与配额兜底共用 1 分钟增量扫描）。过期先返旧数据、后台异步刷新
- codex/kimi/claude/grok 日志做**增量扫描**：按 path+size 记录解析 offset，持久化到
  `server/.cache/*.json`（不进 git），按各渠道的扫描窗口（95～110 天，`AUB_SCAN_DAYS` 可覆盖）滚动。codex 单文件最大 500M+，分块（16MB）读取；
  `.jsonl.zst`（Codex 压缩的老会话）流式解压读取，解压总字节数必须等于 zstd 帧头声明的大小（Node 对被截断的 zstd 输入不报错、只少吐数据）
- **历史归档** `server/history-archive.mjs`：窗口只管增量扫描，累计历史由归档保证只增不减。server 取行统一经 `channelRows()`，
  对「归档 ∪ 当前扫描」按（日期，模型，目录…）逐字段取 max（幂等、不重复计数），仅早于今天 2 天的日期入档。
  首次创建时同步把升级前的 `.cache/*-scan.json` 历史行收进来（必须在渠道改写缓存之前，所以 `createArchive` 在渠道创建前执行）
- **缓存读写保护** `server/cache-util.mjs`：原子写、每日备份（留 7 份）、缩水过半先另存、读失败回退备份且不覆盖旧文件
- 已知妥协：增量扫描是同步 fs，首轮会短暂阻塞 server 事件循环（秒级~十几秒，仅首次）

## 主题机制（dark / light）

- 视觉语言为 Aurora（漂移渐变光斑背景 `.aurora` 四团 + 玻璃拟态面板 `backdrop-filter: blur()`），
  深色=深靛夜空、浅色=淡薰衣草极光，同一套 CSS 变量在两个主题下取不同值
- 所有随主题变的颜色都是 CSS 变量，`:root` 定义 dark（默认），`[data-theme="light"]` 覆盖浅色一套
- 切换持久化在 localStorage `aub:theme`，首次访问跟随 `prefers-color-scheme`
- 首帧防闪烁：`index.html` 内联脚本在 CSS 加载前写 `data-theme`；切主题需重绘 canvas 图表
  （网格/坐标轴色从 CSS 变量读取）

## 一键分享卡

`drawShareCard()`（`usage-board.js`）用 canvas 手绘固定尺寸卡面（2x 输出），不走 DOM 截图——
玻璃拟态的 `backdrop-filter` 无法被 DOM 序列化捕获，手绘反而像素级可控。内容 = 今日概览四数值
+ 一年热力图 + 渠道图标行 + 版权页脚，配色跟随当前主题（深/浅两套调色板）。`openShare()`
弹出预览层，提供保存 PNG / 复制剪贴板 / `navigator.share` 系统分享（不支持时按钮自动隐藏）。

## 面板折叠

Token 用量 tab 每个面板可折叠（面板头 chevron 按钮，`.panel-body` 的 grid-rows 动画），
折叠态持久化在 localStorage `aub:panel-collapsed`，跨会话保持；`setPanelCollapsed(id, bool)`
展开时会重绘该面板内的 canvas（折叠期间尺寸为 0，重绘前的图表内容不可信）。

## 验证（probe）

```bash
node _probe/shots.mjs
```

服务策略：先探测 8177（`serve.command` 常驻端口）——已在跑就复用且跑完不停；8177 空闲才自起
临时 server（PORT=8179），跑完自动停。

probe 断言覆盖：8 渠道配额真实性、unconfigured/dormant/NO KEY 合法态、by-project 非空+别名归并、
cost-summary 数值合法、模型/项目抽屉展开收起、时间刻度平滑推进、stale 降级、面板折叠持久化、
分享卡绘制（像素断言）、里程碑数值非占位、无密钥泄露（页面/console 不出现
`sk-`/`sk-or-`/`sk-ant-`/`eyJ` 前缀）、canvas 已绘制、控制台无报错。
