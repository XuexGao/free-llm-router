# 第二轮质量攻坚记录（quality/stability-ui-polish）

> 分支：`quality/stability-ui-polish`（基于 `master@bbdbcae`）
> 本轮**未合并主分支、未覆盖生产 Worker**。

## 一、审计方法

三个并行只读审计 + 我自己做的真实运行验证：

| 审计 | 范围 | 产出 |
|---|---|---|
| 后端 | 路由、鉴权、DO 隔离与迁移、流式、超时/取消、并发、记账、日志 | 20 条结论（无 P0，2 条 P1） |
| 前端 | 状态管理、流式渲染、会话切换、监听器泄漏、重复渲染 | 若干 P2/P3 |
| 安全 | 鉴权、租户隔离、输入校验、SQL、XSS、凭据、SSRF、CORS | 15 条（2 条 P1） |

⚠️ 审计**不代表**已修复：下面每条都标了「已修/未修」。

## 二、已修复的问题

### P1-1 模型白名单可被绕过（安全）

**位置**：`src/gateway/server.ts`（新增解析后复检）

**根因**：白名单只在 `guardV1` 的 `peekModel()` 阶段校验，而它只读**前 64 KiB**
并用正则取**第一个** `model`。两条独立绕过路径：

1. **截断**：把 `model` 放到 64 KiB 之后 ⇒ peek 返回空串 ⇒ `model !== ''` 短路；
2. **重复键**：`{"model":"allowed",…,"model":"forbidden"}` —— 正则取 allowed，
   而 `JSON.parse` 取 forbidden（实际被路由）。

**修法**：在 `handleChatCompletions` 里，**完整解析之后**用
`subkey.record.limits.models` 再校验一次（403 `model_not_allowed`）。
`/v1/messages` 与 `/v1/responses` 都复用该函数并透传 `subkey`，因此一并覆盖。

### P1-2 SSRF 可绕过（安全）

**位置**：`src/chat/tools.ts`（`isBlockedIpv6` / `parseIpv6ToBytes` / `embeddedIpv4`）

**根因**：原实现只认「尾部点分 IPv4」的正则，而 WHATWG `URL` 会把
`http://[::ffff:169.254.169.254]/` 归一成 **`[::ffff:a9fe:a9fe]`**（点分转十六进制）
⇒ 正则不匹配 ⇒ 放行。同类形态：`[::ffff:127.0.0.1]`、`[64:ff9b::a9fe:a9fe]`（NAT64）、
`[2002:a9fe:a9fe::]`（6to4）—— 全是「用 IPv6 语法写内网 IPv4」。

**修法**：把 IPv6 解成 16 字节再判（不靠字符串正则），识别
IPv4-mapped / IPv4-compatible / NAT64 / 6to4 并还原成 IPv4 走既有规则；
`fc00::/7`、`fe80::/10`、`ff00::/8`、`2001:db8::/32` 直接拒绝；**解析不了一律拒绝**。

### P1-3 等上游响应头无超时（稳定性）

**位置**：`src/gateway/server.ts`（`UPSTREAM_HEADER_TIMEOUT_MS` / `upstreamSignal` / `isHeaderTimeout`）

**根因**：`STREAM_IDLE_TIMEOUT_MS` 只包住**读体**循环，`await fetch(...)` 与
`await provider.chat(...)` **完全没有上限**。上游「接了连接却不回头」时永久挂住：
Workers 对 HTTP 请求没有硬墙钟，客户端也没有超时 ⇒ 用户永久转圈、零日志。

**修法**：新增 60s「等响应头」超时，与 `request.signal` 组合；
超时归为**可换号**（记 `breaker` + 回 504），客户端主动断开仍短路为 499（不记账）。

### P1-4 客户端断开时把成功的生成记成 0 token（数据正确性）

**位置**：`src/gateway/server.ts`（`streamResponse` catch 分支）

**根因**：典型帧序是「末帧带 usage → enqueue → `[DONE]`」。用户在答案输出完之后
点「停止」/关标签页时，`usage` 已解析、但 enqueue 抛 ⇒ 落进 catch ⇒
`onFinish(undefined)` ⇒ 记成 0 token。后果是面板用量少计，且
`settleUsage` 在 0 token 时直接 return ⇒ **子密钥配额形同虚设**。

**修法**：catch 里有 `usage` 就传下去；并且客户端已断开时不再 enqueue
（避免二次抛错掩盖原始错误）。

### P2 连点发送产生重复消息

**位置**：`src/panel/assets/chat-app.js.txt`（`state.sending` 互斥）

**根因**：`state.streaming = true` 在 `streamAssistant()` 里才置位，而
`await ensureConversation()`（一次网络往返，首条消息还要建会话）在它之前。
那个窗口里连点会各走一遍 ⇒ 两条重复用户消息（幂等键不同，服务端挡不住），
首条消息时还会建出两个会话。

**修法**：入口第一行加 `state.sending` 互斥（`finally` 释放），
与 `streaming` 生命周期分开。

### P2 工具载荷截断丢掉配对字段

**位置**：`src/chat/ChatStoreDO.ts`（`trimToolPayload`）

**根因**：截断把整项替换成 `{truncated,note,preview}`，丢掉
`id`/`name`/`tool_call_id` ⇒ 下一轮回放时 `tool_calls` 与 `tool_results` 对不上，
上游**硬拒绝**（`tool call and result not match`）。

**修法**：保留配对与识别字段，只把大字段换成预览；`arguments` 截断后仍是字符串
（Schema 不变）。

### P2 请求体上限在两条入口缺失（安全）

**位置**：`src/gateway/responses.ts`、`src/gateway/messages.ts`

`/v1/responses` 与 `/v1/messages/count_tokens` 手写 `await request.json()`，
绕过了 `readJsonCapped` ⇒ 超大 body 打爆内存/CPU（1101/1102）而不是 413。
已改为复用 `readJsonCapped`，三入口同口径。

### P2 realm 未校验（安全）

**位置**：`src/index.ts`（`resolveRealm`）

`?realm=<随机串>` 被原样传给 `idFromName`，而它对任意字符串都会实例化一个 DO
并跑建表迁移 ⇒ 一个有效子密钥就能无上限制造 DO 实例。已夹白名单
（只认 `cn`/`global`，其余回落并记日志）。

### P2 500 回内部异常原文（安全）

**位置**：`src/index.ts`（异常边界）

原样回 `服务内部错误：${message}`，可能暴露 SQL/DO/上游内部细节。
改为回**关联 ID**（`incidentId`），日志里带同一 ID，既保留可观测性又不外泄。

### P2 畸形百分号编码导致 500

`decodeURIComponent` 抛 `URIError` 会穿透成 500。已包 try/catch 回 **404**
（会话 id / 消息 id 两处）。

### UI（第一轮：布局/尺寸/间距/层次）

| 项 | 改前（实测） | 改后 |
|---|---|---|
| 侧栏底色 | `#f9fafb`，与主区形成硬边 | 与页面同色，只留 1px 分隔 |
| 正文宽度 | 728px | 800px（`--thread-max: 50rem`） |
| 消息间距 | 26px | 18px |
| 用户气泡 | `#f9fafb` + 4% 边框（几乎不可见） | `#f5f6f7`、无边框、18px 圆角 |
| 代码块 | 348px（随内容收缩） | 铺满正文（`width:100%`） |
| 表格 | 无容器、边框重 | 圆角容器 + 斑马纹 + 细网格线 |
| 引用块 | 仅左竖线 | 浅底 + 圆角 + 3px 强调线 |
| 输入区 | 与正文同色（内容被压住） | 独立浮层 + 上边框 + 渐隐 |
| 空状态 | 56px 图标、19px 标题 | 64px / 22px + **3 个示例问题** |
| 输入占位 | 「给 AI 发消息…（Enter 发送…）」 | 「询问任何问题…」（快捷键进 `title`） |

### UI（第二轮：图标/按钮/状态/可访问性）

- 消息操作从 `opacity:0` 改为**常驻 0.55**（触屏可发现），hover/focus 提亮；
  并给 `.msg-meta` 加 `min-height` 防止 hover 造成行高跳动。
- 工具卡片摘要行不再打印整段参数（`code=def quick_sort(...)`），改为
  **语义短语**（`N 行 · 首行注释` / `N 字` / 主机名），与状态徽标同行。
- 发送/停止按钮：disabled 加 `opacity: .6`（原先只换底色，看不出是按钮）、
  `:active` 轻微内缩、统一 `:focus-visible` 焦点环（此前只有示例按钮有）。
- 流式打字指示与正文同基线（`height: 24px` + `vertical-align: text-bottom`），
  消除「三点 → 第一段文字」的位置跳动。

### UI 两个真实缺陷（截图取证）

1. **移动端进入时侧栏遮屏**：桌面点过「展开」会存 `open`，换手机打开时
   侧栏铺满 + 遮罩全亮，正文完全看不见。已改为移动端**无条件收起**。
2. **标题永久停在「加载中…」**：`convRes.body.conversation` 为 undefined 时
   直接 `.title` 抛 TypeError。已加形状校验 + 可读错误 + 标题恢复。

## 三、测试

- **946/946 通过**（本轮新增 15 条：SSRF 3 条、白名单 1 条、超时 1 条、
  usage 记账 1 条、发送互斥 1 条、工具载荷 1 条、体积上限 1 条、realm 1 条、
  500 文案 1 条、畸形编码 1 条、移动端侧栏 1 条、会话形状 1 条、输入框 16px 1 条、
  刷新闸门 5 条）
- `npm run typecheck` 通过
- `npm run build:check` 通过：**2352.66 KiB / gzip 793.79 KiB**（上限 64 MiB）

## 四、未修复 / 待确认

| 项 | 原因 |
|---|---|
| `/chat/api/tools` 无配额/限速 | 需要产品决策（是否允许子密钥无限调用；`http_get` 是出站代理面） |
| 聊天存储无「总字节」上限 | 只限条数；理论上可吃满账户共享的 DO 存储。需产品决策 |
| `/admin/*` 无限速/无二次因子 | 需产品决策（是否可以加 IP 限速） |
| AES-GCM 无 AAD、KDF 无盐 | 加固项；无 AAD 意味着密文可在行间搬移。需评估迁移成本 |
| `isChatPartitionName` 死代码 | 防退化守卫未接线 |
| 工具载荷「按字符」而非「按字节」限长 | 中文 3 字节/字符，20 万字符 ≈ 600 KB，仍在 2 MB 单行内，暂不改 |
| 软删除永不回收 | 淘汰只数存活会话；已删除的会话与消息永久占存储 |

## 五、未做真实浏览器 E2E 的原因

本轮 `wrangler dev` 在本机**起不来**：workerd 要在自己的 cwd 下创建
`miniflare-email-store` 目录，被系统拒绝（`CreateDirectory: #5 拒绝访问`），
已试 5 种规避方式（改 persist 路径、改 cwd、设 `XDG_CONFIG_HOME`、
预建目录）均失败。

因此浏览器验收采用**静态桩预览**：真实 `chat.html` + `chat.css.txt` +
`chat-app.js.txt`，只把 `/chat/api/*` 与 `/v1/models` 用内存 data 顶上
（`scripts/ui-preview-server.mjs`）。

⚠️ 它能验证**布局与视觉**，**不能**验证后端行为 —— 后者由 946 条单测覆盖。
真实端到端（含流式、持久化、跨设备）需要在能跑 workerd 的环境或
部署到 Preview Worker 后复验。
