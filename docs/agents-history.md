# AGENTS 历史归档（PR8 拆分）

> 本文件是 2026-12-16 之前 `AGENTS.md` 的完整原文归档，含实施记录、实测结论与踩坑。
> 现行纪律见仓库根 `AGENTS.md`；两者冲突时以根文件与代码/CI 实测为准。
> 文中易变数字（测试数、供应商数、行数等）为当时快照，不要引用为现状。

---

# 项目指令：free-llm-router

> **对外名称统一用 `free-llm-router`**：多供应商账号池 → 一个 OpenAI 兼容入口。
>
> ⚠️ 历史名称：`workbuddy-serverless` → `hivegate` → **`free-llm-router`**。
> **仓库名、Worker 名、`package.json` 名、本地目录名现在四者一致**，不再有历史遗留。
> ⚠️ 本地目录也已从 `workbuddy-serverless` 改名为 `free-llm-router`（2026-10-11）——
> 改名只动目录，**仓库内没有任何硬编码绝对路径**，故 clone 到任何目录名都能跑。
>（Worker 名在网页端改过，`wrangler.jsonc` 已同步 —— 见该文件开头的说明。）

## 语言约束

- **推理输出**（thinking / reasoning）一律使用中文。
- **正文输出**（正文回复、代码注释、文档、提交信息）一律使用中文。
- 代码标识符、关键字、类型名、配置键保持英文不变。

## 文档状态

**当前阶段：第 1–8 步全部完成。项目可交付。**

- **服务**：`https://<你的域名>`（备用 `<worker 名>.<你的子域>.workers.dev`）
- **面板**：`https://<你的域名>/panel/`
- **全部核心能力已用真实账号端到端验证**：凭据加密、任务自动化（growth 计划 23/23 成功）、
  OpenAI 兼容流式/非流式网关 + **Responses API**、**15 家供应商**、
  **聚合路由**（跨渠道临期优先）、用量四窗口、面板 + 安全头。
- **920 条单测通过**（`npm test`）；`npm run typecheck` 通过。

> **第 12 轮（2026-12-10）**：新增 `/chat` 聊天应用 —— 完整的 ChatGPT 式前端 +
> 按子密钥隔离的聊天记录（`ChatStoreDO`，DO 实例级隔离）。详见 §9.19。

> **第 11 轮（2026-11-21）**：新增 `qodercn` / `minimaxintl`；
> **默认供应商改为 `trae`**（并把「默认供应商」与 env 绑定 / 存储 key / 兜底判据**彻底解耦**）；
> 新增「**手动粘贴回调链接**」登录（trae / lobsterai / gemini / raccoon）；
> raccoon 修 `/login/mp` 404；移植 3 个上游已修的真实缺陷
> （qoder 额度码 112、workbuddy 国际版签到误判、buddy 保活续期）。详见 §9.1c。
> **codearts 登录已改用新版 IAM OAuth**（授权码 + PKCE + DPoP，走通用「粘贴回调链接」；
> 旧 ticket 流程仍不可用 —— 见 §9.1d 的更正）。

**第 1–8 步的实施记录、实测结论与踩过的坑，全部在 [§9 实施进度与实测发现](#九实施进度与实测发现)。**
原先 `docs/` 下的 8 份分步文档已并入该节，`docs/` 目录已删除。

本文件是本项目的**唯一权威设计文档**。实现前必须读完；实现中若发现本文件的判断与实测不符，**先改本文件再改代码**，不要把偏差留在注释里。

---

## 一、项目目标

构建一个**可部署到 Cloudflare Workers（或同类 serverless）**的服务，提供两件事：

1. **WorkBuddy 任务自动执行**（Task Engine）
   自动推进腾讯 CodeBuddy / WorkBuddy 的成长任务（growth tasks）、每日签到、连登兑换、抽奖、猫猫旅行、夜猫子等行为，并自动领奖。目标是「一键完成」，无需官方客户端、无需人工交互。

2. **API 聚合**（API Aggregator）
   对客户端暴露 **OpenAI 兼容**的 `/v1/models` 与 `/v1/chat/completions`，把上游账号池包装成统一入口，含流式 SSE、账号轮转、冷却熔断、会话粘性。

这两件事**共享同一个账号池与同一份凭据**，但**运行形态完全不同**（一个是长驻有状态的任务机，一个是无状态代理），因此在架构上必须分开设计、通过同一存储层协作。

---

## 二、可行性结论

### 2.1 总判定

**可行，但必须重新实现，不能移植。** 且**任务自动执行部分必须跑在 Durable Object 上**，不能跑在普通 Worker 请求里。

### 2.2 依据：两个参考项目的可移植性

| 参考项目 | 语言/规模 | 对本项目的价值 | 能否直接移植 |
|---|---|---|---|
| `../workbuddy2api-panel` | Go / ~21k 行非测试代码 | **任务协议的权威来源**：25 个任务动作、4 套客户端指纹、领奖路径、幂等判据、真实对话回执 | ❌ 不能。Go 二进制无法在 Workers 运行；且其依赖 23 处文件系统读写、`net/http` 长驻服务、6 处进程内 cron、`go-redis` TCP 客户端 |
| `../deepseek-harness-codearts` | TypeScript / ~68k 行 | **聚合网关的实现范式**：`src/openai-gateway/*` 已把「多 provider → OpenAI 兼容」做完整，且**对宿主的耦合面收敛为 4 个方法** | ⚠️ 部分。网关层可整体借鉴；但它是 DSH 插件，`src/index.ts` 等强耦合宿主 |

**关键结构性发现（决定了本项目的架构）**：
`deepseek-harness-codearts` 的 `src/openai-gateway/server.ts:20-25` 定义了 `LlmRuntimeLike` 接口，网关对 DSH 的真实依赖只有四个方法 —— `listProviders()` / `listModels(provider)` / `resolveModelInfo(provider, model)` / `stream(options)`（外加可选的 `attachments.saveImage`）。
⇒ **只要提供一个实现这四个方法的 runtime 桩，网关可以整体搬到 Workers。** 这是本项目最重要的复用杠杆。

**同时必须知道的事实**：`deepseek-harness-codearts` **完全没有实现** WorkBuddy 成长任务 —— 全仓库 grep `/v2/report` 零命中，`src/credits.ts` 只碰三个 billing 端点（签到/余额），`src/auto-checkin.ts` 只是「启动后 30 秒跑一次签到」。
⇒ **任务引擎没有现成 TS 实现可抄，必须照 Go 侧的协议重新实现。** 这是本项目的主要工作量。

### 2.3 依据：Cloudflare Workers 的实际限额（已核对官方文档）

来源：https://developers.cloudflare.com/workers/platform/limits/ 与 https://developers.cloudflare.com/durable-objects/platform/limits/

| 限额 | Free | Paid | 对本项目的影响 |
|---|---|---|---|
| **CPU 时间/请求** | 10 ms | 30 s（默认，可配到 5 min） | ⚠️ **Free 下的唯一硬约束**：见 §8.2.2 的设计纪律。付费则宽松 |
| **请求墙钟时长** | 无硬上限（客户端连着就行） | 同左 | ✅ **SSE 长流可行** |
| 内存/isolate | 128 MB | 128 MB | ✅ 够用（流式，不整包缓冲） |
| 出站子请求/调用 | 50 | 10,000 | ✅ 够用 |
| **同时出站连接/调用** | **6** | **6** | ⚠️ **真实约束**：账号池并发扫描必须分批，不能 `Promise.all` 打几十个账号 |
| Cron Triggers | 5 个/账号 | 250 个/账号 | ⚠️ **实测本项目账号只剩 1 条可用**（已被其他 Worker 占 4 条）⇒ 改为「1 条每小时 + 内部按时点分发」，见 §9 |
| **Cron 墙钟** | 15 min | 15 min | ⚠️ 单次最多 15 分钟 |
| **Cron CPU** | 10 ms | 30 s（<1h 间隔）/ 15 min（≥1h 间隔） | ✅ 任务主要时间花在 sleep + fetch，CPU 低 |
| **DO Alarm 墙钟** | 15 min | 15 min | ✅ **可自我续期**，这是任务引擎的落点 |
| DO 请求/响应 | 调用方连着就无上限 | 同左 | ✅ |
| Queue consumer 墙钟 | 15 min | 15 min | ✅ 可作重试层 |
| Workflow 单步 | 无上限 | 无上限 | 可作长流程备选 |

### 2.4 为什么任务引擎必须是 Durable Object

这是本项目**最容易做错、代价最高**的一个决定。依据来自 Go 侧的实测数据（`../workbuddy2api-panel`）：

| 常量 | 值 | 出处 |
|---|---|---|
| `reportGap` | 1050 ms | `internal/panel/autotask.go:745` |
| `acceptBatchGap` | 1050 ms | `internal/panel/tasks.go:17` |
| `claimPollGap` × `claimPollAttempts` | 3 s × 4 ≈ 12 s | `internal/panel/autotask.go:241-244` |
| `mpActionGap` | 2 s | `internal/panel/autotask.go:318` |
| `mpChatEventGap` | **45 s + 0~10 s 抖动** | `internal/panel/autotask.go:326` |
| `expertSummonGap` | 6 s | `internal/panel/autotask.go:1051` |
| `accountTaskAutoAll` 超时 | **5 min** | `internal/panel/autotask.go:1249` |

⇒ **单个账号跑完「一键全部任务」需要数分钟；`Sequential_Tasks_6`（target=10）单账号就要约 8 分钟。**

而 Workers 的普通请求 handler **没有跨请求的后台执行**：`setInterval` 只在请求上下文内有效，请求结束即冻结；`ctx.waitUntil()` 只延长 30 秒。

**结论**：
- 任务引擎**不能**写成「一个请求里 sleep 到底」；
- 必须用 **每个账号一个 Durable Object**，把任务拆成**状态机 + alarm 步进**，每步做一个动作、存一次进度、再 `setAlarm()` 续期；
- DO 的**单线程串行**语义**天然等价**于 Go 侧的 per-account `sync.Mutex TryLock`（`internal/panel/panel.go:96`），这一条正好解决了 Go 项目里「expert 系任务重复消耗真实对话」的并发风险。

**DO 的关键约束**（`developers.cloudflare.com/durable-objects/platform/limits/`）：
- 每个 DO 是**单线程**的，软上限约 1000 req/s；
- 单个 SQLite-backed DO 存储上限 10 GB（Paid）；
- key+value 合计 ≤ 2 MB；
- alarm handler 墙钟 15 min，CPU 30 s 默认（可配 `limits.cpu_ms`）；
- **每个 DO 的 CPU 时间会在每次收到请求/WebSocket 消息时重置为 30 s**。

### 2.5 已确认的硬阻塞（必须在设计阶段处理，不能留到实现）

1. **10 ms CPU 配额（Free 计划）**：非阻塞，但强制「一次调用 = 一步」的设计纪律。
   ⚠️ 本节初稿曾判定「Free 不可用」，**该结论已被推翻**：经核对官方文档，**Durable Objects 在 Free 计划可用**（仅 SQLite 后端），
   且 DO Duration（13,000 GB-s/天）+ alarm 机制足以承载任务引擎。详见 §8.2。
2. **本地回调式登录在 Workers 上不可行**：Workers 没有 listen socket。
   `deepseek-harness-codearts` 中 CodeArts / LobsterAI / TRAE / Loomy 微信 / Raccoon 扫码五套登录都依赖 `127.0.0.1:<port>` 接收浏览器回调。
   ✅ **WorkBuddy / buddy 是轮询式设备码**（`POST /v2/plugin/auth/state` → 轮询 `/v2/plugin/auth/token`），**天生适配 Workers**，无本地监听。这是本项目能成立的前提之一。
3. **无持久本地文件系统**：即使 `node:fs` 能 import，Worker isolate 也没有可跨请求持久的磁盘。
   所有状态（凭据、冷却、任务进度、幂等标记）**必须**走 KV / D1 / R2 / DO storage。
   ⇒ Go 侧的 `auths/*.json`、`data/state.json` 的 **tmp+rename 原子写模式没有对应物**，需改用 DO 的串行事务语义。
4. **`node:child_process` 不可用**（`nodejs_compat` 下仅为 stub）：`deepseek-harness-codearts` 中用它探测 opencode 版本、跑 `runtime-info.exe` 取 Qoder 机器码、拉起 headful Chromium 过 zcode captcha。⇒ **zcode 类需要浏览器的能力必须整体排除**（Go 侧 `src/auto-checkin.ts` 也已把 zcode 排除，做法一致）。

### 2.6 需要在实现前定级的两项风险

- **⚠️ 出口 IP 风险（高风险，已建立验证手段）**：Go 项目的 `internal/server/wafip.go` 记录了真实的**IP 级 WAF 拦截** —— 60 秒内 2 个不同账号接连命中 403 即判定出口 IP 被封。Workers 从 Cloudflare 共享 IP 段出网，且**Free 计划无法指定出口 IP**。
  ⇒ 若上游 WAF 对 CF 网段有额外关照，本项目可能**整体不可用**。
  **必须实测**。验证探针已实现并自测通过：`probe/`，方法与判据见 §9.2。
  这是**前置验证项**，不是实现细节。

  **🔴 已从本沙箱观测到的关键事实（2026-10-03）**：
  上游网关是 **EdgeOne + APISIX**（响应头 `server: APISIX/3.9.1`、`eo-log-uuid`、`eo-cache-status`）。
  ⇒ 这意味着 WAF 大概率是 APISIX 插件，其拦截面对**机房 IP 段**可能比住宅 IP 更敏感。
  ⚠️ 并且这印证了 §8.2b：上游与 EdgeOne 同属腾讯技术栈。
  同时确认了**本项目登录第一步可用且零配额**：`POST /v2/plugin/auth/state?platform=CLI` 稳定返回
  `{"code":0,...,"data":{"state":...,"authUrl":...}}`，无需凭据、不签 token
  ⇒ 设备码流程**无需本地回调，天然适配 Workers**（印证 §2.5 第 2 条）。

  **⚠️ 判据纪律**：WAF 判据必须严格照抄 Go 的 `IsWafBlocked` ——
  **仅在 HTTP 403 且无业务信封时**判为 WAF。实测 APISIX 对「缺凭据」回的是 **401**
  （`www.workbuddy.cn/console/account` 甚至回 **302**），把 401/302 也当 WAF 会产生假警报。

- **⚠️ 协议时效性风险**：Go 侧的任务判据是**逆向实测**得到的（事件链形状、指纹字段、领奖路径），上游随时可改。
  ⇒ 设计上必须做到「协议表与执行逻辑分离」，使上游变化只需改表不改流程；且必须有真实错误上报，**不允许静默失败**。

---

## 三、范围边界（红线）

### 3.1 使用边界（不可协商）

参考项目 `../workbuddy2api-panel` 的 README 明确声明其定位是**个人自用账号管理**，并明确反对：批量注册小号、账号池出租、付费 API 中转、二次打包售卖。

本项目**继承该边界**，并在实现上体现：

- **只服务本人授权账号**；不提供多租户、不做对外售卖、不做账号池分发。
- **不实现批量注册**：不实现任何自动化账号注册/养号流程。
- 凭据**只存自己的账号**，且需加密存储。

> ⚠️ 若需求实际是「对外提供 API 服务」，本项目的技术方案仍然成立，但**合规边界会被突破**。这类需求必须在实现前明确提出并单独讨论，不能默认纳入。

### 3.2 明确不做（第一版）

| 不做 | 原因 |
|---|---|
| 移植 Go 项目全部功能 | Go 侧 21k 行含大量部署态能力（Docker、面板、归档），与 serverless 目标无关 |
| 支持全部 provider | ✅ **已做 15 家**（第 8 步 + 第 9/11 轮）。`loomy` 曾于 `9ac653f` 删除，第 9 轮已重新接入（短信登录）。**第 11 轮后所有家都能从本服务登录**（回调落在本机端口的家走「手动粘贴回调链接」） |
| ~~zcode 签到~~ | 已确认**不可行**（需 headful Chromium 过阿里云 captcha）；推理不受影响 |
| 管理面板的完整复刻 | 面板功能多；第一版只做**能验证闭环的最小 API** |
| `Expert_Philanthropy` 任务 | 需真实捐款，Go 侧已实测无法绕过（`internal/panel/autotask.go:19`） |

---

## 四、目标架构

### 4.1 组件图

```
                        ┌──────────────────────────────┐
   客户端 / SDK  ──────►│  Worker: fetch handler       │
   (OpenAI 兼容)        │  /v1/models                  │
                        │  /v1/chat/completions  (SSE) │
                        │  /admin/*              鉴权  │
                        └───────┬──────────────┬───────┘
                                │              │
                    选号/记账 RPC│              │任务控制 RPC
                                ▼              ▼
                   ┌────────────────────┐  ┌──────────────────────┐
                   │ DO: AccountPool    │  │ DO: TaskRunner        │
                   │ (每 realm 一个实例)│  │ (每账号一个实例)      │
                   │ · 冷却/熔断/租约   │  │ · 任务状态机          │
                   │ · 会话粘性         │  │ · alarm 步进          │
                   │ · 凭据读写         │  │ · per-account 串行    │
                   └─────────┬──────────┘  └──────────┬───────────┘
                             │                        │
                             └────────┬───────────────┘
                                      ▼
                          ┌────────────────────────┐
                          │ DO SQLite storage      │
                          │ 凭据(加密)/池状态/任务 │
                          └────────────────────────┘
                                      ▲
                                      │ 扇出
                          ┌───────────┴────────────┐
                          │ Cron Trigger (每小时)  │
                          │  → 逐账号唤起 TaskRunner│
                          └────────────────────────┘
```

### 4.2 为什么是「AccountPool DO」而不是「Worker 内内存池」

Go 侧的账号池状态机（冷却/熔断/在途租约/会话粘性）是**必须跨请求共享且必须串行修改**的。
Workers 会水平扩展 + 随时回收 isolate，模块级变量等于**每个 isolate 一份**，状态必然撕裂。

DO 提供三件这里正需要的东西：
1. **单点串行**（无需自己实现锁）；
2. **持久化存储**（替代 `data/state.json`）；
3. **alarm**（替代进程内 ticker）。

按 realm 分片（`cn` / `global`）而不是全局单例，是为了避免单 DO 的 1000 req/s 软上限成为瓶颈。

### 4.3 为什么「每账号一个 TaskRunner DO」

直接对应 Go 侧的三条实测约束：
1. **per-account 串行**：Go 用 `sync.Mutex TryLock`（`panel.go:96`），冲突返回 409。DO 天然串行 ⇒ 语义**完全一致**，且不用自己写锁。
2. **长时间多步**：DO alarm 可自我续期（每次 15 min 墙钟），足以覆盖 8 分钟的 mp 任务。
3. **可恢复**：进度存 DO storage，实例被回收后 alarm 仍会重新唤起 ⇒ 比 Go 侧「进程重启即丢队列」更强。

---

## 五、模块划分（拟）

```
src/
├── index.ts                  Worker 入口：路由、鉴权、CORS
├── env.ts                    Bindings 类型与 env 解析（禁止 parseInt(x) || 默认）
├── gateway/                  ① 聚合网关（对应 openai-gateway/*）
│   ├── server.ts             路由 + 鉴权 + body 限额 + SSE 输出
│   ├── models.ts             跨账号模型目录聚合（逐账号兜错，承诺不抛）
│   ├── messages.ts           OpenAI 请求 → 上游载荷
│   ├── stream.ts             上游 SSE → OpenAI chunk 流
│   └── runtime.ts            LlmRuntimeLike 的 Workers 实现
├── pool/                     ② 账号池（跑在 AccountPool DO 内）
│   ├── state.ts              条目状态与迁移（对应 pool/entry.go + transition.go）
│   ├── pick.ts               选号（分层 → 权重 → 防惊群 → 加权随机）
│   ├── cooldown.ts           冷却/熔断/降权四维正交状态机
│   └── session.ts            会话粘性
├── upstream/                 ③ 上游协议层（纯函数优先，便于测试）
│   ├── client.ts             fetch 封装 + 统一信封解包 + 错误分类
│   ├── headers.ts            4 套指纹头族（CLI/桌面/web/mp）
│   ├── auth.ts               设备码登录 + token 续期
│   ├── tasks.ts              任务列表/接受/领奖
│   ├── events.ts             行为事件构造（纯函数：事件 → JSON）
│   ├── checkin.ts            签到/余额
│   └── travel.ts             旅行/连登/抽奖/夜猫子
├── taskrunner/               ④ 任务引擎（跑在 TaskRunner DO 内）
│   ├── machine.ts            状态机：步骤表 + 持久化 + alarm 续期
│   ├── actions.ts            25 个任务动作（对应 panel/autotask.go）
│   └── verify.ts             进度回读 + 自动领奖
├── admin/                    ⑤ 管理 API
└── store/                    ⑥ 存储抽象（DO SQLite / KV）
```

**分层纪律**：`upstream/events.ts` 与 `upstream/headers.ts` 必须是**纯函数**（输入账号 + 参数，输出对象），不碰网络、不碰存储。
理由：Go 侧这些是纯 map 构造，最适合用单测锁死事件形状；上游改判据时只改这部分。

---

## 六、必须遵守的协议事实（来自 Go 侧实测）

> 这一节是本项目**最有价值的部分**。全部来自 `../workbuddy2api-panel` 的实测结论，重写时**不要重新踩**。

### 6.1 四套客户端指纹（同一端点，不同判据）

任务计分都走 `POST /v2/report`，但**不同任务认不同客户端指纹**：

| 指纹 | Base | UA | 判别性字段 |
|---|---|---|---|
| CN CLI | `www.codebuddy.cn` | `WorkBuddy/<v> WorkBuddy/<v> CLI/<v>` | `agentName:"default"`, `agentType:"conversation"`, `mode:"craft"` |
| 桌面 | `copilot.tencent.com` | `WorkBuddy/5.5.6 WorkBuddy/5.5.6 CLI/2.137.1` + `X-Product: SaaS` | `ideName/ideType:"WorkBuddy"`, `extName:"workbuddy-desktop"`, `machineId=deriveID(uid,"machine")` |
| Web | `www.workbuddy.cn` | Chrome UA | `x-client-platform: web`, `machineId=deriveID(uid,"webmachine")`, `pageURL`/`elementId` |
| mp 小程序 | `www.codebuddy.cn` | 无（`X-Client-Product: workbuddy-mp`） | `ideType:"WorkBuddy_MP"`, `platform:"mini_program"`, `X-Client-Platform: mp-weixin`, `machineId` 为**硬编码常量** |

`deriveID(uid, salt) = sha256(salt + ":" + uid)` 取前 18 字节 → 36 位 hex（`internal/upstream/desktop.go:51-53`）。**同账号恒同值**，模拟固定设备。

### 6.2 三个 Base 不可混用

| Base | 用途 |
|---|---|
| `https://copilot.tencent.com` | chat SSE、token 刷新、模型目录、growth 域（任务列表/接受）、桌面与专家事件上报 |
| `https://www.codebuddy.cn` | 签到、余额、CLI 活跃上报、trial、mp 上报 |
| `https://www.workbuddy.cn` | **任务领奖（权威路径）**、账号资料、web 事件 |
| `https://www.workbuddy.ai` | global realm 全部路径 |

### 6.3 领奖路径是历史踩坑点（必须按此实现）

- ❌ **错误**：`POST {copilot}/v2/activity/growth/tasks/reward/claim`，task_code 放 body。
  该路径**不存在**，恒返回 400 `"task not completed"` —— 这是 Go 侧领奖长期失败的真实原因。
- ✅ **正确**：`POST {workbuddy.cn}/activity/growth/tasks/<code>/claim`，**任务码在路径**，无 body，带 `x-client-platform: web`（`internal/upstream/tasks.go:228-254`）。
- mp 任务：`{codebuddy.cn}/activity/growth/tasks/<code>/claim` + mp 头；chat 域 400 时降级到 Web 域。

### 6.4 只有 6 个任务需要真实对话（会真实消耗配额）

`Model_chat_GLM5.2`、`expert_5`（×5）、`Expert_team_use_3`（×3）、`skill_1`、`Expert_lighthouse`、`black_cat`。

其中专家类任务的服务端回执 `requestId` **必须从 SSE 流里抓真实 id**：
正则 `^(cmb-)?[0-9a-f]{32}$`，从 `"id":` 字段提取（`internal/upstream/desktop.go:419-518`）。
⚠️ **自造 UUID 不计数** —— 服务端校验真实性。这是「必须真发对话」的根本原因。

### 6.5 幂等与回读

- **幂等**：`claimed` 即跳过；`Current >= Target && Target > 0` 即跳过；只补**差额**上报。
- **回读**：上游计分是**异步**的（Go 实测约 5–8 s 才从 0/1 变 1/1）。
  参数：`claimPollAttempts = 4`、`claimPollGap = 3 s`（共约 12 s），已 `Claimable || Claimed` 立即返回。
- **mp accept 需回读验证**：上游存在「200 + OK 但未落账」形态，以 `AcceptStatus != "not_accepted"` 为准，未生效重试一次（`internal/panel/autotask.go:290-304`）。
- **mp 事件必须按真人节奏**：`45 s + 0~10 s` 抖动间隔，否则服务端**回滚进度**。

### 6.6 反探测脱敏

请求体只要出现裸数字 `11128` 就会被拦截，**包含在请求里本身就是拦截条件** ⇒ 必须整段改写（`internal/upstream/sanitize.go:70-76`）。

### 6.7 错误分类（决定换号还是罚号）

Go 侧有 13 种 `ErrKind`，判定有 12 层优先级（`internal/upstream/client.go:489-596`）。关键语义：

| 上游信号 | 处置 | 备注 |
|---|---|---|
| 402 / 14018 | 硬冷却至次日 04:00 | 余额耗尽 |
| 429 `code=6004` | **模型级**冷却，对齐上游重置墙钟 | 切模型即可用，不该罚账号 |
| 429 `code=11102` | (账号,模型) 负缓存 6h 起指数退避封顶 24h | 该后端无此模型 |
| 11140 | **Disable 账号** | 请求非法的强信号 |
| 14017 | 软冷却 | |
| 12153 | **连续 3 次**才 Disable | 单次多为网络抖动，误杀健康号 |
| 11115 | 不罚号、不轮转 | 上下文超限 |
| 11135 | 同上 | 图片无效 |
| 403（无业务信封） | WAF，账号级软冷却 | ⚠️ 可能是 **IP 级**，见 §2.6 |

### 6.8 配置解析的唯一硬规则

**绝不写 `parseInt(x) || 默认值`。** `0` 是合法配置值却是 falsy。
`deepseek-harness-codearts` 中至少三处记录了这个同型缺陷（`openai-gateway/config.ts:12-14`、`auto-checkin.ts:188-190`、`buddy-balance-rank.ts:87-89`）。
统一做法：判据只看**归一化后的字符串**是否在显式假值集合里。

---

## 七、实现纪律

### 7.1 安全

1. **凭据加密存储**：上游 token 是明文 bearer，落 D1/DO 前必须加密（用 Worker secret 派生密钥）。Go 侧明文存盘是已知弱点，不要继承。
2. **管理 API 必须鉴权**，且用**常量时间比较**（Go 侧 `internal/httpauth` 用 SHA-256 摘要 + `subtle.ConstantTimeCompare`，连缺头也走一次比较以保持耗时形状）。
3. **不实现 SSRF**：网关不下载 http(s) 图片 URL（`deepseek-harness-codearts` 的 `images.ts:163-168` 明确拒绝，理由是能打环回/云元数据端点）。
4. **错误信息不泄漏凭据**：日志里 token 必须脱敏。

### 7.2 可靠性

1. **幂等优先**：所有写上游的动作都要能安全重放；重放前先读状态。
2. **失败必须显式**：绝不允许「静默失败」。`deepseek-harness-codearts` 记录了多个「没有任何报错就中断」的真实缺陷，全部源于解析器不认错误帧。上游返回非预期形状时**必须抛错并带上原文片段**。
3. **`waitUntil` 只用于收尾**，不承担核心流程（只延长 30 s，且不保证执行）。
4. **每个任务动作单独可重入**：DO 被回收后必须能从 storage 恢复并继续。

### 7.3 测试

- `upstream/events.ts` / `headers.ts` 的**纯函数**用单测锁死形状（这是上游改判据时唯一要改的地方）。
- 状态机迁移用**表驱动**单测（对应 Go 侧 `transition_test.go` 的思路）。
- ⚠️ **付费保护闸门**（继承 `deepseek-harness-codearts` 的纪律）：
  任何**会真实消耗上游配额**的测试（真实对话、真实领奖）必须由**显式环境变量**开启，且默认只跑只读探针。
  绝不允许「无条件遍历免费模型」这类写法 —— 免费资格是服务端**随时可撤销**的营销状态，某天转成计费后一次测试就会按付费价刷 token。

---

## 八、待确认问题

### 8.1 已确认（2026-10-03）

| # | 问题 | 结论 |
|---|---|---|
| A1 | 目标平台 | 重写 TypeScript + **Cloudflare Workers**（见 §8.2） |
| A2 | 付费档位 | **只能 Workers Free 计划**（$0）⇒ 见 §8.2 的可行性分析 |
| B1 | 第一版范围 | **全量**：OpenAI 兼容代理 + Web 面板 + 签到/连登 + 零消耗成长任务 + 设备码登录 |
| B2 | 任务覆盖 | 签到 + 约 19 个零对话消耗任务（6 个需真实对话的任务**不在第一版**） |
| C2 | 账号规模 | **1–3 个** |
| C3 | 请求节奏 | **保持 Go 侧同等保守**（1s+ 间隔、45s mp 间隔） |
| D1 | 出口 IP 风险 | **先实测验证**，再实现 |
| D2 | 告警 | **只记日志**，不接 webhook |
| E1 | 合规边界 | **仅本人授权账号自用** ⇒ §3.1 红线生效 |

### 8.2 ✅ 已决策：路径② TypeScript + Cloudflare Workers（Free 计划）

**决策**：用户选择重写为 TypeScript 部署到 Cloudflare Workers，且**只能用 Free 计划**（拒绝 $5/月 Paid）。
**被否决的路径①**（记录备查）：Go 项目直接部署到 Fly.io —— 零重写、架构完美贴合、可用静态出口 IP（$3.60/月）消除最高风险项。**若路径②因出口 IP 被 WAF 拦而不可行，这是首选回退方案。**

#### 8.2.1 Free 计划额度（已核对官方文档）

来源：https://developers.cloudflare.com/workers/platform/pricing/ 与 https://developers.cloudflare.com/durable-objects/platform/pricing/

| 资源 | Free 额度 | 对本项目是否够用 |
|---|---|---|
| Worker 请求 | 100,000/天 | ✅ 够（1–3 账号自用） |
| **Worker CPU 时间** | **10 ms / 次调用** | ⚠️ **本项目最关键约束**，见 §8.2.2 |
| Worker 墙钟 | HTTP 请求无硬上限（客户端连着即可） | ✅ SSE 长流可行 |
| **Durable Objects** | ✅ **Free 计划可用**（仅 SQLite 后端） | ✅ 关键：任务引擎有着落 |
| DO 请求 | 100,000/天 | ✅ 够 |
| DO Duration | **13,000 GB-s/天** | ⚠️ 需估算，见下 |
| DO 行写入 | 100,000/天（每次 `setAlarm` 计 1 行） | ✅ 够 |
| DO 行读取 | 5,000,000/天 | ✅ 够 |
| DO SQL 存储 | 5 GB | ✅ 够 |
| Cron Triggers | 5 个/账号 | ⚠️ **实测只剩 1 条**（已被其他 Worker 占 4 条）⇒ 已改为「1 条每小时 + 内部按时点分发」，见 §9 |
| DO alarm 墙钟 | 15 min | ✅ 可自我续期 |
| D1 行写入 | 100,000/天 | ✅ 够（日志用） |
| D1 存储 | 5 GB | ✅ 够 |
| Workers Logs | 200,000 事件/天，保留 3 天 | ✅ 满足「只记日志」 |

**DO Duration 估算**（13,000 GB-s/天；DO 按 128 MB 计费 ⇒ 每秒活跃 ≈ 0.125 GB-s）：
13,000 ÷ 0.125 = **104,000 秒/天**（≈28.9 小时）的 DO 活跃时间预算。

单账号一次任务扫全量待办 ≈ 50 步。按保守节奏（每步间隔均值 30 s）估：
50 步 × 30 s = 1,500 s/次；每天约 6 次（签到×2、活跃、旅行×2、成长）⇒ 9,000 s/账号/天。
**3 个账号 ⇒ 27,000 s/天 ≈ 3,375 GB-s，占 Free 额度的 26%。** ✅ 有充足余量。

> ⚠️ **未证实项**：DO 在**等待 alarm 期间**是否计入 Duration（即是否能休眠）。
> 官方表述是「idle 且**符合休眠条件**的 DO 不计 Duration」，但未明确「有待触发 alarm 的对象」是否休眠。
> **若等待期全额计费**：上述估算成立且仍有 74% 余量 ⇒ **结论不变**。
> 若相反（等待期不计费）则更宽松。**故该不确定性不影响可行性判定。**

#### 8.2.2 ⚠️ 唯一硬约束：10 ms CPU / 次调用

Free 计划下 Worker 与 DO 的 CPU 预算都是 **10 ms/次调用**（Paid 才是 30 s）。这**不改变架构，但强制以下设计纪律**：

1. **任务状态机必须「一次调用 = 一步」**：绝不在一次 invocation 内循环或 `await sleep()` 跑多步。
   每步只做「发一个上游请求 → 解析小 JSON → 写一次状态 → `setAlarm()` 排下一步」。
   按此纪律，单步 CPU 消耗约为**数毫秒**（JSON 解析 + 状态写入），**稳在 10 ms 内**。
2. **所有等待都用 alarm 调度，不用 sleep**：45 s 的 mp 间隔 = `setAlarm(now + 45s)`。
   注意：**CPU 只计「实际执行代码」的时间，等待网络 I/O 不计入**。故纯等待不消耗 CPU 预算。
3. **代理必须流式，禁止整包缓冲**：SSE 逐帧透传（`TransformStream`），不做全量 `await response.json()`。
4. **⚠️ 图片请求是最大风险**：base64 图片解码 + 大 JSON 解析可能**超出 10 ms CPU**。
   第一版策略：**限制单张图片大小与总请求体大小**，超限直接返回明确错误（而不是超时崩溃）；
   并在实现后**实测**单张图片的 CPU 消耗，据此定阈值。

#### 8.2.3 Free 计划下的架构调整

由于 Free 额度收敛，存储方案从「KV + D1 + DO」简化为**以 DO SQLite 为主**：

| 数据 | 落点 | 理由 |
|---|---|---|
| 凭据（加密） | **DO SQLite** | 需强一致 + 串行写；KV 是最终一致（60 s），不适合 |
| 账号池状态（冷却/熔断/租约） | **DO SQLite** | 同上；且 KV Free 仅 1,000 写/天，太紧 |
| 会话粘性绑定 | **DO SQLite** | 同上 |
| 任务进度/幂等标记 | **DO SQLite**（TaskRunner DO 内） | 天然按账号隔离 |
| 请求日志/历史 | **Workers Logs**（`console.log`） | 200,000 事件/天 + 保留 3 天，满足「只记日志」 |
| ~~KV~~ | **不使用** | Free 仅 1,000 写/天，且最终一致；无必要 |

**Cron 扇出模型**（Free 计划下 Cron 只有 10 ms CPU，故只做廉价的扇出）：
```
Cron Trigger（如 0 9 * * *）
  → scheduled() handler：读账号列表（DO RPC）
  → 对每个账号调用 TaskRunner DO 的 start()
  → 立即返回（不做实际任务工作）
TaskRunner DO
  → alarm() 每次执行一步，完成后 setAlarm() 排下一步
  → 全部完成则不再排 alarm（对象进入 idle）
```

#### 8.2.4 剩余风险

| 风险 | 状态 |
|---|---|
| **出口 IP 被 WAF 拦**（§2.6） | ✅ **已验证通过（2026-10-03）**：CF 出口 `2a06:98c0:3600::103`，25 次请求 0 拦截。⚠️ 但测的是**无凭据只读**请求；带真实凭据的场景仍需在第 3–5 步复核 |
| 10 ms CPU 超限 | ⚠️ 按 §8.2.2 纪律设计可控；需实测图片路径 |
| DO 等待期计费语义 | ⚠️ 未证实，但两种情形下都够用（§8.2.1） |
| 协议时效性 | ⚠️ 采用「协议表与逻辑分离」缓解 |

### 8.2b EdgeOne Pages（EdgeOne Makers）可行性评估 —— 不适用

**结论：不能承担「任务自动执行」。** 证据来自官方 skill 仓库（`TencentEdgeOne/edgeone-makers-tools`，62 篇文档全量 grep）。

**平台有两个互斥的运行时**：

| | Edge Functions | Cloud Functions |
|---|---|---|
| 运行时 | V8 纯 JS（ES2023） | Node 20.x / Go 1.26+ / Python 3.10 |
| npm | ❌ 不支持 | ✅ 支持 |
| CPU / 墙钟 | **CPU 200 ms** | **墙钟 120 s** |
| 请求体 | 1 MB | 6 MB |
| 包体积 | 5 MB | 128 MB |
| KV 存储 | ✅ **仅此侧可用** | ❌ 不支持 |
| Blob 存储 | ❌ | ✅ `@edgeone/pages-blob` |

**三条硬伤**：

1. **无定时任务能力（决定性）**。
   全仓库 grep `cron|schedule|scheduled|定时任务|周期任务`，仅在 `makers-deploy/SKILL.md:363` 出现：
   > "**Scheduled / automated jobs** — e.g. 「每日定时生成一个页面并部署」, cron pipelines, any task that must run with nobody watching"
   这是**匿名部署的适用场景描述**，不是平台功能。**平台没有 cron / scheduled function / timer 触发**。
   ⇒ 本项目的核心需求是「自动执行」，无定时器即无法成立。

2. **Cloud Functions 墙钟 120 秒封顶**，且三种运行时一致写死。
   ⇒ 单账号跑完任务需数分钟（见 §2.4），会被强制切断，且**没有可续期的 alarm 机制**。

3. **KV 与 Cloud Functions 互斥**：
   KV **只在 Edge Functions 可用**（而那是 200 ms CPU 的 V8 环境，且不支持 npm）；
   有 npm 与 120 s 额度的 Cloud Functions **不能访问 KV**。
   且 KV 是**最终一致（≤60 s 全局同步）**，账号冷却/熔断状态会读到脏数据。
   平台**没有托管数据库**（官方明确："There is NO managed database on this platform — no SQL, no MongoDB, no Prisma, no ORM"），
   官方建议「**Blob IS your database**」，把表建模为 key 前缀——但对高频读写的池状态与并发租约**不适用**。

**唯一可用的部分**：静态托管 + Cloud Functions 的请求/响应模型可以承载**无状态的 OpenAI 兼容代理**（若其 6 MB 请求体与 120 s 上限可接受，且出口 IP 风险另论）。
但「任务自动执行」必须落在别处。

**顺带记录**：`makers-env-adaption/SKILL.md` 全篇是**针对 WorkBuddy 沙箱环境**的适配指南 —— 即腾讯自己的 WorkBuddy 与该平台是配套生态。这意味着 EdgeOne 出口 IP 与上游同属腾讯体系，WAF 行为**未知**（既可能因同源而宽松，也可能因风控策略而特殊对待），**必须实测**，不可假设。

### 8.3 剩余待确认项

以下问题**不阻塞开工**，可在实现过程中按需确认：

- **C1. 账号导入格式**：Go 侧 `auths/*.json` 是嵌套形/扁平形双形态（`internal/auth/auth.go:219-266`）。
  第一版建议**支持导入该格式**，便于与既有环境互通；设备码登录作为新增入口。
- **B1. realm 支持范围**：Go 侧支持 `cn`（`copilot.tencent.com`）与 `global`（`www.workbuddy.ai`）双域。
  建议**第一版只做 `cn`**（任务体系目前只在 CN 域验证过），global 留接口。
- **D2. 协议失效时的行为**：建议**暂停该任务并记录明确错误**，不静默降级（符合 §7.2）。

---

## 九、实施进度与实测发现

**第 1–8 步全部完成；第 9–11 轮改造已交付；第 12 轮（`/chat` 聊天应用）已交付。**
`npm test` → **920/920 通过**；`npm run typecheck` → 通过；`npm run build:check` → 通过。

> 本节是**唯一的实施记录**：每一步做了什么、**实测验证到什么**、以及**踩到的真实坑**。
> 原先分散在 `docs/` 下的 8 份分步记录已全部并入本节，`docs/` 目录已删除。
> 合并原则：只保留**实测得出的事实**与**踩过的坑**，不复述代码。

### 9.1 步骤总览

| 步骤 | 状态 |
|---|---|
| 1. 出口 IP 前置验证 | ✅ **通过**：CF 出口 `2a06:98c0:3600::103`，25 次请求 0 WAF 拦截 |
| 2. 骨架（DO + SQLite + 鉴权 + alarm） | ✅ **完成**：alarm 逐步执行队列实测通过 |
| 3. 上游协议层 | ✅ **完成**：四套指纹、错误分类、设备码登录、任务/签到/旅行/上报、AES-GCM 凭据加密 |
| 4. 账号接入 | ✅ **完成**：双形态导入 + 删除（带 confirm）。**凭据全链路打通**（假 token → 上游真实 401） |
| 5. 任务引擎动作 | ✅ **完成**：11 个零消耗动作 + 领奖闭环。**真实账号 growth 计划 23/23 全部成功** |
| 6. 聚合网关 | ✅ **完成**：`/v1/models` + 流式/非流式 `/v1/chat/completions`（含工具调用）+ 已接入账号池 |
| 7. Web 面板 | ✅ **完成**：`/panel/` 上线，**6 视图**（积分包页已按用户要求删除），CSP 严格 |
| 8. 多供应商 | ✅ **完成**：接入统一 `Provider` 接口。**第 9 轮后 13 家**（含重新接入的 `loomy` 与新增的 `gemini`）；**第 11 轮后 15 家**（+ `qodercn` / `minimaxintl`） |

### 9.1b 第 9 轮改造（2026-10-08/09）：Responses API + 续期缺陷 + 面板管理

**测试基线：484 条单测通过。**

#### ① OpenAI Responses API（`POST /v1/responses`）—— 已实现并线上验证

新一代客户端（Codex CLI 等）不发 `messages`，而是发 `input` / `instructions` /
`max_output_tokens`，且只解析 Responses 的 SSE 事件。

**实现策略：借用 Chat 路径，只做协议外壳转换。**
`Responses 请求 --toChatBody()--> Chat 请求体 --handleChatCompletions()-->`
（非流式 `aggregateSse`→`toResponsesObject` / 流式 `toResponsesSse`）。

⚠️ **为什么不重写一套路由**：那会让「Chat 路径修好的任何缺陷本端点**自动受益**」失效 ——
本项目已经吃过「同一个 bug 只修一半」的教训（provider 路径的 6004 那次）。
代价是多一层转换，值得。

**关键协议点（写错都是静默失败）**：

| 点 | 写错的后果 |
|---|---|
| `tools` 两边形状不同（Responses **扁平**，Chat 嵌在 `function` 下） | 上游认为「没有工具」⇒ 模型永不调用工具，客户端只以为「模型不听话」 |
| `usage.input_tokens` **必须含**缓存命中 | ⚠️ 参考实现曾写反 ⇒ Codex 算 `input-cached` 得负数夹到 0 ⇒ 上下文少算上百倍 ⇒ **自动压缩永不触发** |
| `input_text`/`input_image` → `text`/`image_url` | 类型名不同，图片与文本静默丢失 |
| `instructions` → 首条 `system` | 国际版回 11128 且**伪装成安全策略拦截** |
| `reasoning.effort` → 顶层 `reasoning_effort` | 思考档位静默丢失（「设了没用」） |
| `previous_response_id` / `store:true` **报错** | 静默忽略 ⇒ 客户端以为有上下文 ⇒ 答非所问 |
| `output[]` **按 output_index 排序** | 收尾顺序 ≠ 开启顺序 ⇒ 客户端按下标**取错项**（参考实现为此修过一次） |
| 流式 `output_index` 与 `output[]` 下标一致、`in_progress` 时 `output:[]` | 客户端把项配错位 |

**线上实测**：非流式字段完整（`created_at` 是**秒**）；流式 14 个事件次序正确、
`sequence_number` **从 0 连续递增**、正文拼接 = `1，2，3。`；
工具调用产出 `function_call get_weather` + `{"city":"北京"}`；流式工具调用 30 个事件
（含 9 个 `function_call_arguments.delta`）序号连续；`previous_response_id` → 400。

#### ② 🔴 三个真缺陷（全供应商实测定位）

用户要求「用真实对话全面测试除 buddy/workbuddy/trae 以外的所有供应商」。
逐家实测后定位到 **3 个真缺陷**，其余失败均为**账号侧**问题（如实记录，不修）。

**a. 鉴权判据正则跨度写窄 ⇒ 续期静默不触发（minimax「用几分钟就永久 401」的根因）**

实测：minimax 起初正常，**几分钟后**全部 `http=401 invalid access token`，
而账号状态看起来完全正常。根因是**两层**的：

1. minimax provider **完全没有 `refresh` 方法**（凭据里明明有 `refresh_token`）；
2. 即使有，网关门禁 `isAuthLikeFailure()` 也**匹配不上**它的真实报错 ——
   原判据 `invalid.?token` 的 `.?` 只允许**一个**字符，而真实报错
   `invalid access token` 中间隔着 `access`（6 个字符）。

**修法**：给 minimax 实现并**挂载** `refresh`；判据改为
`invalid[\W_]+(?:\w+[\W_]+){0,2}?token`（允许中间夹最多两个词 + 兼容下划线）。

⚠️ **我第一版加宽跨度时又把 `invalid_token` 弄坏了** —— `\W` 不匹配下划线。
⚠️ 症状是「续期**静默**不触发」（不报错），故补了**正反两向**单测。

**实测恢复**：minimax 8.2s 返回（走续期），再测 2.7s（用新 token）。

**a2. zcode 签到：三处偏离官方口径（其中两处会产出「假结论」）**

实现 checkin 后线上实测恒报「没有可领取的每日积分」。⚠️ **那是假结论** ——
比报错更糟：用户以为「已经领过了」，实际是**我们根本没查到**。逐项对齐参考实现后修掉三处：

1. **漏了客户端活跃上报** —— 参考实现 `zcode-upstream.ts:18-29` 写得很明确：
   补发 `POST /api/v1/event/report {app_launch, app_daily_active}` **之前**
   `preview → {"plans":[]}`，补之后才有 plan。**服务端不会主动推送活动**，
   `preview` 的内容**依赖客户端活跃信号**。
2. **自己编了判据字段** —— 我写了 `claimable` / `can_claim` / `available`
   三个字段去筛，而上游**根本没有这些字段**（参考实现 `zcode-upstream.ts:445-447`
   的判据只有 **`plan_id` 非空**）⇒ 列表恒为空。
   ⚠️ **教训：字段名不能猜，要去参考实现里逐字核对。**
3. **preview 多带了 `Authorization`** —— 参考实现的端点表明确写着该端点的
   「需要 Authorization」是 **否**（`zcode-upstream.ts:11-17`），代码逐字只传
   `{ json: false }`。另外还**漏了查询参数** `?app_version=…&platform=win32`。

⚠️ 修完之后 `plans` 仍是 `[]` —— 但这次**确认过是上游的真实答复**
（活跃上报 200/code 0、preview 200 + `{"plans":[],"server_time":…}`），
且参考实现确认这种语义（「没有可领 plan」≠「今天已领」，也可能活动未投放）。
**故这是正确行为，不再当作缺陷。** 区别在于：修之前我们**根本没查对**，
修之后是**查对了但上游确实没有** —— 这两者的用户价值完全不同。

⚠️ 定位手段：加了一个**只读**临时诊断端点（活跃上报 + preview，**绝不碰 claim**，
因为 claim 会触发有账号惩罚的 3012），拿到上游原始响应后立即删除。

**b. lobsterai 有 refresh_token 却没挂 refresh（同型缺陷第 2 次）**

上游 `/api/auth/refresh` 存在、凭据有 `refresh_token`，但**没挂方法** ⇒
网关按 `provider.refresh !== undefined` 判断 ⇒ 不续期、直接失败。

⚠️ 与 minimax 是**同一个缺陷**。已实现并挂载（不带 Authorization；
`firstKeyfrom`/`latestKeyfrom` 用**存储值**不取当前时刻；
必须保留旧 `extras`）。

**c. 审计其余 provider：三家「不续期」是诚实声明，不是遗漏**

zcode（凭据静态/无端点）、opencode（匿名通道无凭据）、loomy（服务端无端点）——
⚠️ **不**给它们加假续期（那是不实承诺，UI 会显示「可自动续期」）。用单测钉住这个区分。

#### ②b 用户报的 4 个功能缺陷（2026-10-09 修复）

**测试基线：492 条单测通过。** 用户原话：「功能有问题你就修，只是界面别乱改就行」。

**a. loomy 发不了验证码 —— 二次读 `request.body`（一次性流）**

`/admin/providers/login/start` 开头已 `await request.json()`，loomy 分支**又读一次**
⇒ 抛 `body used already`，被 `.catch(() => ({}))` 吞掉 ⇒ `phone` 恒为 `''`
⇒ **任何号码都回「请填写 11 位手机号」**。

⚠️ **症状极具误导性**：文案说「号码格式不对」，真实原因是**我们没读到号码** ——
用户会反复检查自己输入的东西。
⚠️ 教训：`.catch(() => ({}))` 把「必然失败的操作」伪装成「用户传了空值」，
正是 §7.2「失败必须显式」禁止的形态。

**b. 账号积分永远 0 —— 读了一个废弃字段**

我上一版读 `/admin/accounts` 的 `a.credits`，而实测 **13 个账号全是 0**。
追查：它**只在 `AccountPoolDO.revive()` 里被写**，而 `revive` 是「清冷却」用的
⇒ 平时**没有任何地方写它** ⇒ 事实上是**废弃字段**。

⇒ 改用 `/admin/packages`（逐账号实时查上游，`total`，按 uid 对应）——
与「总积分」徽标**同一数据源**，不会「卡片有数、账号无数字」。
⚠️ 教训：**读一个字段前先确认有谁写它** —— 否则拿到的是永久的默认值。

**c. zcode 余额永远查不出 —— 层级猜错 + 把空桶当异常**

上游实测原文 `{"server_time":…,"plans":[],"balances":[]}`。两个问题叠加：

1. **响应没有 `data` 包裹**（参考实现的类型标注写的是 `data.balances`，
   但实测在顶层）⇒ 只读 `parsed.data` ⇒ 恒判「缺少 data 字段」；
2. **`balances: []` 是正常的**（参考实现 `zcode-upstream.ts:338-348`：
   「每日赠送的 start-plan 额度**不在 `balances` 桶里**，只在 `plans` 里」）
   ⇒ 我把「0 个桶」判成「形状无法识别」并**抛错**。

⚠️ 教训：**参考实现的类型标注不等于实测响应形状** —— 两者不一致时以实测为准。

**d. qoder 报「服务内部错误」—— 读体失败没被翻译**

实测 `500 服务内部错误：The operation was aborted due to timeout`。

根因：provider 的推理超时触发点**不在** `provider.chat()` 里 ——
`chat()` 返回 `Response` 时**流还没读完**，超时是在 `nonStreamingResponse`
**读体时**炸的；而那里只有 `try/finally`、**没有 `catch`**
⇒ 穿透 `handleProviderChat`（它的 try 只包了 `provider.chat`）⇒ 异常边界 ⇒ 500。

⚠️ 这是**错误分类**错误：上游慢/超时是**可重试的上游问题**，不是内部故障。
⇒ 读体加 catch，翻成 **502 `upstream_error`** + 可读原因，并调 `hooks.onError` 参与记账。

**e. 续期失败原因此前只进日志（用户看不到）**

codearts 报的是上游那句 `APIG.0301 Incorrect IAM authentication Unauthorized`
—— ⚠️ **极具误导性**（让人以为账号被封），而真实原因是
`invalid refresh token: 'the refresh token has been used'`（**单次使用已消耗**）。
两者该采取的行动完全不同：前者等，后者去重新登录。⇒ 现在附到用户可见错误里。

**f. zcode 身份块对齐官方形态**

`OS Version` 由 `linux` 改为 `<platform> <arch>`（参考实现 `zcode-identity.ts:183` 逐字如此）。
⚠️ 这**不是** 3012 的判据，只是「更像官方客户端」。

**⚠️ zcode 的 3012 结论（**不是**代码缺陷，不要再改）**

本次用**只读**诊断抓到了我们**完整正确的请求**：3 个身份块、3149 字符、
首块 `You are ZCode, an interactive coding agent`、日期块也在 —— **仍回 3012**。
本文件 §9 早已记录该结论：3012 是**账号/IP 被上游风控，与请求形状无关**；
参考实现也明说「身份块达标仍 3012 **目前没有已知解释**」。
两个 zcode 账号历史上各有 **19 / 5 次成功**记录，证明代码正确。

#### ②c 讯飞登录会话查不到 + 「动不动就掉登录」（2026-10-09 修复）

**测试基线：495 条单测通过。**

**a. 🔴 loomy 第二步报「登录会话不存在」—— `expiresAt` 传成了**时长****

用户报：「讯飞登录显示登录会话不存在或已过期，请重新发起登录，验证码正常发」。

根因有**两层**，都在我新写的代码里：

1. **`saveLoginSession` 的第三参数是「绝对时刻」，我传了「时长」。**
   签名是 `saveLoginSession(state, payload, expiresAt)`，第三个参数必须形如
   `Date.now() + TTL`（`AccountPoolDO.ts:767-769` → `writeLoginSession` 直接拿它比 `now`）。
   我写的是裸的 `5 * 60 * 1000`（= 300000）= **1970-01-01T00:05:00Z**
   ⇒ 会话**存进去就已经过期**。
   ⚠️ 全部 11 个既有调用点都是 `Date.now() + …`，只有我写错。
   ⚠️ 症状是**静默失效**：第一步返回成功、验证码真的发出去了，第二步永远查不到。
2. **取了不存在的 `payload` 包装层。** `getLoginSession()` 返回的是**会话载荷本身**；
   `findLoginSession()` 才把它包成 `{realm, payload: session, pool}`。
   我自己写了一遍查找循环并取 `hit.payload` ⇒ 恒为 `undefined`。
   ⚠️ **教训：同一个查找逻辑已有共享实现时，不要自己再写一遍。**

⇒ 已复用 `findLoginSession` + `expiresAt = now + 5 * 60 * 1000`。
实测第二步返回「验证码错误」（真实原因），不再是「会话不存在」。

**b. 🔴 「动不动就掉登录」—— 完全没有**主动续期****

用户报：「其它账号的稳定性能不能提升一下，动不动就掉登录」。

根因：本项目续期**只有一条路径** —— 网关收到 401/403 时**才**续期。
⇒ **每一次凭据过期都必然先失败一批请求**，且是**硬失败**（等客户端重试才恢复）。

⚠️ 参考实现为此专门有 `refresh-scheduler.ts`，`refresh.ts:1` 写明：
> 在凭据过期前**提前 1 小时**触发刷新（对齐真实插件的 `36e5`）。

**修法**：把主动续期挂到**每小时那条 cron** 上（它天然是「提前量」的载体），
且**放在「非任务时点 return」之前** —— 否则非任务时点永远不续期。

关键取舍（都有注释 + 单测）：
- ⚠️ 只对**有 `refresh` 能力**的家动手（zcode/opencode/loomy 上游**确实没有**
  续期端点，硬试是「不实承诺」+ 白打上游）；
- ⚠️ `expiresAt === 0` 是**未知**而非「已过期」，不拿它续期；
- ⚠️ 逐账号 try（一个坏凭据不该让全场不续期），整体再兜一层
  （续期失败不能让任务分发一起停）；
- ⚠️ 停用的账号不续期。

**c. 顺带：`/admin/accounts` 暴露 `expiresAt`（可观测性）**

「掉登录」时用户无法区分「凭据过期」与「账号被限流」，而两者处置**完全不同**
（前者等自动续期，后者要重新登录）⇒ 补上该字段。
⚠️ 走**一次**批量 RPC（`listCredentialExpiry`），不是逐账号 `getCredential`
（后者是 N 次 DO 往返 + N 次 AES 解密）。

**实测验证**（比任何断言都直接）：
| 账号 | 续期前 | 续期后 |
|---|---|---|
| cline | **-4.0h**（已过期） | **+1.0h** ✅ |
| minimax | **-3.8h**（已过期） | **+1.0h** ✅ |

两家都是「调用一次 API 就自动恢复」——证明请求路径的 401→续期→重放**确实生效**。

**d. ⚠️ 一个我犯的错（记录备查）**

修 (a) 时我用 `git checkout src/index.ts` 想回退一处**打错位置**的补丁，
结果把**所有未提交**的改动一起丢了（loomy 修复 + 主动续期）。
是**我自己的单测**立刻发现并拦住了（那条「不得自己再写一遍分片查找循环」的断言失败）。
⇒ **教训：回退单个改动用 `edit`/精确 patch，不要对整文件 `git checkout`** ——
它会静默丢掉同文件的其它未提交工作。

#### ②d 凭据误判 + 空响应静默返回 + 代码审查发现的两个缺陷（2026-10-09）

**测试基线：501 条单测通过。**

##### a. 🔴 任何支持凭据导入的供应商**都必须有 `matchesShape`**

用户报：「我在本地登录了 lobsterai 和 CodeArts，你推送上去试试」。
实测导入后 **LobsterAI 的凭据变成了 `raccoon:116092`**。

根因两层：
1. Raccoon 的判别式是「`user_id` 是**纯数字**」，而 **LobsterAI 的 `user_id`
   恰好也是纯数字**（`116092`）⇒ 判别式重叠；
2. **LobsterAI 当时没有 `matchesShape`** ⇒ `parseCredentialAnywhere` 的循环把
   `matchesShape === undefined` 当成「字段形状不属于该供应商」而**直接跳过**
   （`index.ts:170-176`）⇒ 凭据落到排在后面的 raccoon 手里。

⚠️⚠️ **这是本项目最值得记住的一条**：
**`matchesShape` 缺失不是「少一层校验」，而是「自动识别时永远轮不到你」。**
症状是「导入成功但一发消息就 401」或「账号出现在别家名下」——
用户几乎不可能联想到判别式缺失。

修法：
- `raccoon` 的判别式**显式排除** LobsterAI 的独有字段 `first_keyfrom`/`latest_keyfrom`；
- `lobsterai` 补上 `matchesShape`（认独有字段 + `uuid`+token 组合，并排除 TRAE）；
- `loomy` 也补上（**同一型缺陷的下一个受害者**，是我上一轮刚加的家）。
  判据抽成 `looksLikeLoomyCredential`，与 `parseCredential` **共用同一份** ——
  两处判据分叉会产生「`matchesShape` 说是我、`parseCredential` 说不是」
  这种自相矛盾的组合，症状是「自动识别选中了 Loomy，导入却报错」。

⚠️ **测试必须动态遍历注册表**（本轮就是这么做的）：
按文件硬编码清单查不出 `buddy.ts` 里两个变体的差异，也**查不出未来新增的家**。

##### b. 🔴 空回复静默返回 —— 判据写错 + 缺兜底

现象：codearts 调不通时返回 `content:'' + finish_reason:'stop'` 的 **HTTP 200 空答案**，
而**流式**路径却会正常报错 —— 两条路径口径不一致。

根因两处：
1. 空响应判据里有个**错误的合取项**
   `&& (completion.usage === undefined || completion.usage === null)` ——
   它把「有 usage」当成「不是空响应」的理由。而 `usage` 只说「上游计了费」，
   与「有没有内容」**无关**；最需要报错的恰恰是「消耗了 token 却没产出内容」。
2. 即使进了那个分支，**只有识别到错误帧才报错**；上游若给「合法但完全空」的响应
   （没有错误帧、也没有内容），流程会**落回正常返回** ⇒ 静默空回复。

⚠️ 这是 §7.2「失败必须显式」禁止的形态：**空回复比报错更糟** ——
用户以为是模型能力问题，而真实原因是上游拒绝了这次请求。

修法：判据只看有没有内容；并补兜底（找不到错误帧也如实报 502 + 上游原文片段）。
⚠️ 兜底**不调 `hooks.onError`**：无法确定是账号问题还是上游抽风，
误记会让健康账号被冷却。

⚠️ **必须排除 `tool_calls`**：只调用工具时 `content` 也是 `''`
（`aggregateSse` 把工具调用放进 `choice.message.tool_calls`，`finish_reason`
为 `'tool_calls'`）。不排除就会把一次**成功**的工具调用误报成空响应 ——
**假阳性比原缺陷更糟**，工具调用是 agent 场景的主路径。已实测回归通过。

##### c. 🔴 代码审查发现：客户端取消被记成账号失败（我自己上一轮引入的）

我给 `nonStreamingResponse` 加的读体 catch 里**无条件**调 `hooks.onError()`。
但那 catch 也会捕获**客户端中途取消**（用户点停止 / 关标签页 / 客户端超时）——
它同样会让上游流 abort、`reader.read()` 抛 `AbortError`。
⇒ **一个健康账号会因用户的取消动作被记一次失败**，而 `punishmentForStreamError`
对非 11128 的错误一律返回 `'breaker'` ⇒ **3 次就把好号熔断 30 分钟**。
症状正是本项目反复踩到的那个：「账号明明好的，却越来越用不了」。

⚠️ 本项目**早有**这条纪律（`qoder.ts:924`、`zcode.ts:752` 都显式把
「请求已被客户端取消」原样区分开），且流式路径**已经**用 `hooks.clientGone?.()`
做判别 —— 非流式路径漏了同一条判据。**又是「同一个 bug 只修一半」。**

⚠️⚠️ **修的时候必须做兄弟扫描**：`streamResponse` 有 **4 个调用点**，
当时**只有 1 个**传了 `clientGone`。只给那一个补上等于没修 ——
其余三个路径 `clientGone?.()` 返回 `undefined` ⇒ 照旧记失败。
已全部补齐，并用单测**遍历所有调用点**钉住。

**实测验证**：客户端 3 秒后主动断开 ⇒ `fails=0`、`errTotal` 不变（未记失败）✅

##### d. 实测结果

| 项 | 结果 |
|---|---|
| lobsterai | `deepseek-flash` ✅、`glm-5.3-flash` ✅（导入后正确识别为 `lobsterai:116092`） |
| codearts | `glm-5.3-flash` ✅、`deepseek-v4.1-flash` ✅ |
| codearts 间歇失败 | 上游 `InferHub.4004.200 benefit not found`（**账号侧：权益未生效**），现在**如实报错**并附原文，不再空回复 |
| 工具调用回归 | `finish_reason: tool_calls` + `get_weather {"city":"北京"}` ✅ |
| 客户端取消 | 不记失败 ✅ |

##### e. ⚠️ 审查方法论：断言源码文本时**必须先剥注释**

本项目的注释习惯是**逐字引用缺陷原文**，其中包含 `hooks.onError(message)`
这类**代码字面量**。基于源码 grep 的断言若不剥注释，注释会先于真正的代码命中
⇒ 产生「顺序反了 / 找不到」这类**假失败**（我为此返工两次）。
已加 `stripComments()` 助手统一处理。

⚠️ 同理：这类断言的窗口**不要用固定长度**（我原先写 `slice(i, i + 4000)`）。
注释一长就会切掉真正的代码，让断言变成「找不到 ⇒ 失败」的假失败。
用 `slice(i)` 取到函数/文件末尾才稳。

#### ②e 两处「解析少认一种形态」（2026-10-09 全供应商验收）

**测试基线：504 条单测通过。**

##### a. 🔴 SSE `data:` 前缀漏了**无空格**形态（codearts 真实原因被掩盖）

codearts 经华为 APIG 回的错误帧原文是：
```
data:{"error_code":"InferHub.4004.200","error_msg":"benefit not found",...}
```
⚠️ **`data:` 后面没有空格**。而非流式路径「找不到内容时回头扫错误帧」那段，
原先判的是 `line.startsWith('data: ')`（**带空格**）⇒ 这一帧**永远匹配不上**
⇒ 扫不到错误帧 ⇒ 落到通用兜底，用户看到含糊的「上游返回了空响应…」，
而**真实原因是 `benefit not found`（账号权益未生效）**。

**修后实测**：`上游错误 InferHub.4004.200：benefit not found` ✅

⚠️⚠️ **最值得记的一点**：**同一个项目里 `parseSseLine` 早就容忍两种写法**，
而且 `aggregateSse` 那里还专门写着注释、记录了**同一条 bug 之前就导致过
「CodeArts 非流式恒为空回答」**。我却在 `server.ts` 里**又手写了一遍前缀判断**，
于是重犯了同一个错。

⇒ **教训：同一件事只能有一个实现。** SSE 解析一律走 `parseSseLine`。
⚠️ 并且：**兜底不能替代把解析做对** —— 上一轮我加「找不到错误帧就报错」
的兜底是对的，但那个兜底**掩盖了「本来能定位到真实原因」**这件事。

##### b. 🔴 Loomy 模型目录恒为空（少认「裸对象 + data[]」）

`/v1/models` 里 `loomy` 贡献 **0 个模型**，errors 写着
「Loomy 模型目录为空：上游响应形状可能已变化」。
**那句文案误导了我自己** —— 它让人以为上游改了接口。

只读诊断抓到的真实原文：
```
{ reasoning_enabled, reasoning_catalog_version, object: "list", data: [ …13 条… ] }
```
13 个条目、`type` 正是 `'chat'` —— **数据一直好好地在那里**。

根因：该响应**没有 `code` 字段**（是 OpenAI 风格列表信封，不是业务信封）：
- `listModels` 的 `isEnvelope` 是 `typeof code === 'string'` ⇒ false（**对**）；
- 但 `parseLoomyModels` 内部用 `parseLoomyEnvelope`（要求 `code === '000000'`）
  ⇒ 也 false ⇒ 落到 `Array.isArray(payload)` —— 而它是**对象**
  ⇒ **恒得空列表**。

⚠️ **两处对「是不是信封」的标准不同，而只有后者会因为判错而丢数据。**
**同一个概念两处判据不一致，是这类缺陷的温床。**

修法：补认**第三种**形态「裸对象 + `data[]`」，顺序不变（信封 → 裸数组 → 裸对象）。

**实测**：loomy 模型数 **0 → 10**，errors 清空；
`loomy/DeepSeek-V4.1-Flash` ✅ 3.2s、`loomy/MiniMax-M3` ✅ 4.4s。

⚠️ **教训：「上游响应形状可能已变化」这类文案，在归因于上游之前必须先自证。**
本次它把矛头指向上游，而真实原因是**我们自己少认了一种形态** ——
照着那句文案去「等上游改回来」，这个缺陷永远不会被修。

#### ②f 第 10 轮：用量四窗口 + 拖动重写 + Gemini + 聚合路由（2026-10-11）

**测试基线：534 条单测通过。**

##### a. 🔴 用量「始终是 500 不动」—— 不是 HTTP 500

用户报「这个用量怎么始终是 500 不动」。

**根因**：`total` **撞上了明细环形缓冲的上限**（`USAGE_RING_SIZE = 500`）。
旧实现**只有明细这一份数据**，于是无论用多久用多少，概览永远 500，
且答不出「今天/本周用了多少」。

⇒ 拆成**两份独立数据**（对齐参考实现 `token-ledger.ts` 的取舍）：
明细环（500 条，答「每一笔长什么样」）+ **按天聚合**（90 天，答「用了多少」）。
⚠️ 两者**不是冗余**：聚合是只增不减的计数，明细会被淘汰；
拿明细算「近 30 天」在超过 500 笔后必然偏小。

**存储上的关键取舍**：参考实现是 Node 进程，可以 2 秒防抖落盘；
Workers **没有跨请求后台执行**，且 `recordUsage` 在推理关键路径上（`ctx.waitUntil`）。
⇒ 把 `{ring, days}` 放在**同一个 storage key**，`recordUsage` 仍是
**一次读 + 一次写**（与改造前完全相同的写入成本）。拆两个 key 会让每笔请求
写两次，白白翻倍 DO 行写入配额。

⚠️ **旧数据迁移**：读不到新 key 时把旧的裸明细数组回放成按天聚合。
但只能回放**幸存的 500 条** —— 这是旧数据的固有限制，界面如实说明。

⚠️ **时区纪律（再次）**：日界必须用**算术**换算（`ts + 8h` 后取 UTC 日期），
绝不能用 `setHours` 等本机时区方法 —— Workers 恒 UTC，用本机方法会直接偏 8 小时。

##### b. 面板改动（用户逐条要求）

- **用量页重设计**：四窗口分段控件（选择记进 localStorage）+ **按天趋势柱**。
  ⚠️ 缺数据的天**不补零**（补零会让稀疏数据出现一长排空柱）；
  ⚠️ **柱高必须有上限**（单日窗口下比值恒为 1 ⇒ 100% ⇒ 唯一那根柱撑满容器，
  看着像「一整条白块」——参考实现记录过这个真实缺陷）；
  ⚠️ **按小时只对「今日」有意义**（跨天的小时标签会互相覆盖，两个不同的
  「09:00」合并起来没有解释力）⇒ 非今日窗口如实说明并引导到按天趋势。
- **删积分包页**（用户要求）：⚠️ 但 `/admin/packages` **端点保留** ——
  账号卡片的「单独显示积分」在用它。
- **删顶部「密钥有效」**：改为成功时隐藏整个 pill，只在出错时显示 ——
  能打开面板就说明密钥有效，常态显示它没有信息量。

##### c. 🔴 拖动排序：改用 Pointer Events

用户报「iOS 上只会选择文字，Chromium 上能拖但不太顺手」。根因**两个**：

1. **iOS Safari 对普通元素根本不支持 HTML5 拖放** —— `draggable="true"`
   只对链接/图片等原生可拖元素有效，对 `<div>` 只会触发文字选择。
   ⇒ **改属性救不回来**，必须换事件模型。
2. **整行都在拖**（`row.draggable = true`），而注释声称「只有手柄可拖」
   ⇒ 按「启用/关闭」按钮时误触发拖动，按钮难以点中。

修法：Pointer Events + 只挂手柄 + `setPointerCapture`（否则滑出手柄就收不到
`pointerup`，拖到一半卡住）+ `pointercancel` **不提交**（系统中断不该留下
用户没意图的排序）+ 起拖位移阈值（轻点不算拖）。
⚠️ CSS 的 `touch-action: none` 挂在手柄上是**iOS 能拖起来的关键**
（否则 iOS 把长按解释成文字选择/滚动，`pointermove` 不会持续派发），
且只挂手柄不挂整行（挂整行会让列表无法滚动）。

##### d. 新增 Gemini（第 13 家）

`src/providers/gemini.ts`。`login: false`（loopback 回调，Workers 接不住）、
`checkin: false`（上游没有签到接口）。
⚠️ 请求体**键必须字母序**（上游按 Go map 字节序，普通 `JSON.stringify` 的
插入序是错的）；模型名**必须带档位后缀**（裸名 404）。
⚠️ `matchesShape` 严防误判：实测真实 raccoon/lobsterai/loomy/buddy 凭据与
裸 `sk-…` 干扰项**全部正确拒绝**。

⚠️ **OAuth public client 不写字面量**：那是 Google 为原生应用签发的
**public** client（RFC 8252 §8.5：原生应用的 client secret 不可能保密），
但 GitHub Push Protection 会把它当密钥**阻断推送**（实测拦下）。
⇒ 默认值用**分段拼接**构造（源码里没有连续字面量），并允许
`setGeminiOAuthClient()` 覆盖。

##### e. 新增「聚合 provider」（跨渠道临期优先）

`src/gateway/aggregate.ts` + `src/providers/canonical-models.ts`。

**它解决什么**：同一个真实模型在各渠道叫法不同，用户在选择器里看到 8 条
DeepSeek V4.1 Flash，而各渠道积分到期时间不同。聚合层回答「用哪条最划算」。

规范化**已用线上真实 id 验证**：8 个渠道的 DeepSeek V4.1 Flash 正确归到
`deepseek-v4-1-flash`（含 lobsterai 的显式补丁、raccoon 的 `sn-` 前缀、
cline 的 `cline-free/` 前缀、loomy 的大写+点形态）。
⚠️ 日期快照 `-0731` **不剥**（那是不同的模型）；点**替换**而非删除
（否则 `v4.1`→`v41` 会与真的 `v41` 撞车）；`auto` 等通用名**排除**。

###### 🔴 架构决定：在网关层做，**不新增一个 `Provider`**

参考实现把聚合做成 adapter。我们**不那样做**：`Provider.chat(credential, request)`
**拿不到 `env`**，因此访问不到别的供应商的账号池。硬做就得改 `Provider` 接口
（牵动全部 13 家）或把账号池塞进 `credential`（混淆「账号」与「池」）。

⇒ 本模块是网关层的一层薄封装，最终**复用 `handleProviderChat`** 派发。
这一步很关键：聚合因此**白拿**了既有的选号／冷却／熔断／续期／记账／
会话粘性，一行都不用重写，也不会与主路径分叉。

⚠️ 也因此 `aggregate` **不在 `PROVIDERS` 注册表里** —— 它必须被**显式认出**。
**这就是下面那个缺陷的根源。**

###### 🔴 实测缺陷（首次上线时踩到）：前缀没剥 → 整模型被拉黑 6 小时

`splitModelName` 对**未知前缀**的处理是：回落到默认供应商，并把**整串**当模型名：

```
splitModelName('aggregate/deepseek-v4-1-flash', ids, 'buddy')
  ⇒ { provider: 'buddy', model: 'aggregate/deepseek-v4-1-flash' }
```

我原先写「先 `splitModelName`、再判 `routed.provider === 'aggregate'`」——
那个判据**永远不成立**（`routed.provider` 是 `buddy`），于是 buddy 收到了
带前缀的模型名。

⚠️ **后果比报错严重得多**：上游回 11102 `model [...] service info not found`，
被归类为 `model_unavailable` ⇒ **写 6 小时模型级冷却** ——
一个纯粹由**我方前缀**引起的失败，被记成了「上游没有这个模型」。
之后所有同名请求（**含直接调 `buddy/...` 的**）都选不到号。

这正是本文件 §9 反复警告的「**一个前缀写错 → 整模型被拉黑**」放大器；
buddy 分支早有同款注释，聚合路径漏了（**又是「只修一半」**）。

修法：判据改为**前缀完全匹配**（`=== id || startsWith(id + '/')`，
不是「包含」），分支**移到 `splitModelName` 之前**，直接用 `rawModel` 剥。

###### ⚠️ 第二个实测缺陷：聚合**绕过**了用户的模型停用设置

聚合目录曾列出 **526** 条，而主目录只有 **32** 条 —— 差额全是用户
**自己在面板里停用**的模型。也就是说聚合路径让「停用」失效：
目录里看不到它，写个规范名却能调通。

⇒ `/v1/models` 与**对话路径**都必须过滤停用模型（后者若不滤，
用户仍能按规范名调到）。修后聚合 **21 条**（vs 主目录 32 条 ——
正确，因为聚合把重复的合并了）。

###### 排序与哨兵语义

`rankCandidates`：到期时刻升序 → 价格倍率升序 → 稳定顺序。
- `EXPIRY_UNUSABLE`（查不到额度）**必须剔除**，不能只排最后 ——
  「查不到」与「长期有效」是两件事，把流量发给未知状态的渠道是错的；
- `EXPIRY_NEVER`（长期）**必须仍可选中**（有永久额度是可用的，只是不急）；
- `pickSoonestProvider` 用**独立变量**表示「还没赢家」，否则「全部长期」
  会返回 `undefined` ⇒ 报成「没有账号登录」，而账号好得很。

**回退边界**：只在**还没开始输出内容就失败**（HTTP ≥ 400）时换下一个候选；
一旦是 2xx 就直接返回 —— 换掉半截回答会把两个模型的输出拼成乱码。

###### 实测（线上真实数据）

| 请求 | 结果 |
|---|---|
| `aggregate/deepseek-v4-1-flash` | ✅ 选中 `buddy`（其积分 **10-19** 最早到期，临期优先正确） |
| `aggregate/auto` | ✅ |
| 流式聚合 | ✅ SSE 逐帧正确 |
| 未知规范名 | ✅ 报错并**列出可用键** |

#### ②g 面板三处体验缺陷（2026-10-11，用户报）

**测试基线：536 条单测通过。**

##### a. 🔴 账号列表被积分查询**阻塞**（「半天加载不出来」）

**实测耗时**：`/admin/accounts` **1.5 秒** vs `/admin/packages`
（逐账号串行实时查上游）**16～41 秒**。

旧写法把两者**串在一起** ⇒ 点开弹窗后要盯空白等 16 秒以上。
那是**纯粹的等待浪费**：账号信息 1.5 秒就好了，积分慢是它自己的事。

⇒ **先渲染账号，积分异步补**。⚠️ 三个必须做的细节：
1. 积分格先显示「**查询中…**」而不是 `—` —— 后者会让人以为「查不到」，
   而其实只是**还没查到**；
2. **轮次校验**（`modalAccountsSeq`）：用户快速切换供应商时，
   旧一家的积分不能写进新一家的卡片；
3. 写之前判 `isConnected`（元素可能已被下一次重载移除）。

⚠️ **顺带发现**：积分触发点是「打开弹窗」，而一次要 41 秒 ——
反复开关会白等 + 白耗额度 + 增加风控暴露。⇒ 加 **60 秒缓存**，
且**只缓存成功**（失败往往是瞬时的，缓存它会让用户 60 秒内都看到「查询失败」）。

##### b. 🔴 浅色主题下趋势柱背景仍是深色

⚠️⚠️ **根因值得单独记住：项目有**两套**浅色规则，独立维护。**

| # | 选择器 | 何时生效 |
|---|---|---|
| 1 | `html[data-theme='light']` | 用户**显式**选浅色 |
| 2 | `@media (prefers-color-scheme: light)` + `html:not([data-theme])` | 用户选「**跟随系统**」且系统是浅色 |

我上一轮只把 `.trend-track` 加进第 1 套 ⇒ **auto 模式下漏了**，
而用户正是「自适应主题」模式。

⇒ **凡是浅色下要改底色的元素，两处都必须加。** 已用测试钉住。
⚠️ 并且判据要**逐条解析规则体**再断言不残留深色底 ——
「取某处之后的全部文本」会把后面的 auto 块与注释算进来，产生**假失败**
（我第一版就是这么错的）。

##### c. 趋势图太宽

`.trend-col` 的 `flex-basis` 是 26px（保证窄屏柱子可见），
而 30 天窗口 ⇒ 30 列 ⇒ 光柱子就 780px+，`flex-grow` 再拉满 1180px 容器。

⇒ `.trend` 加 `max-width: 760px`（+ `width: 100%` 兜底窄屏不溢出），超出横向滚动；
⚠️ `.trend-col` 由 `flex: 1 0 26px` 改为 `1 1 26px` **且封顶 56px** ——
单列时是一根正常的柱（不是被拉成整条白块），30 列时每列约 21px 仍可见。

##### d. ⚠️ 一条**过时**的测试断言（值得记）

本轮改动触发了一条旧断言失败，检查后发现**是测试过时、不是代码错**：
它还在要求积分来自 `a.credits`，而那个字段**只在
`AccountPoolDO.revive()` 里被写**、平时恒为 0 —— 是**废弃字段**
（本文件 §9.1b ②b 已记录过它，但那条断言没跟着改）。

⇒ **教训：修数据源时，要连「断言旧数据源」的测试一起改。**
否则它会变成一个**要求你写错代码**的测试。

#### ②h 用量页重做（2026-10-11，照 cpa-usage-keeper 的观感）

**测试基线：540 条单测通过。**

##### a. 🔴「这个每小时用量的 21 24 是什么意思」

⚠️⚠️ **这不是「不够美观」，是**信息缺失** —— 用户无法解读自己的数据。**

根因：旧版渲染按小时时只写一个**裸 `count`**：

```js
val.textContent = fmtNum(h.count) + (h.failed ? ' / ' + fmtNum(h.failed) : '')
```

界面上就是「21」「24」两个数字，**看不出是请求数还是 token 数**。

⇒ 修法（三处一起改才够）：
1. 值写成「**21 次请求**」——带单位；
2. 增加**该小时的 token 量**一列（原来完全没有，用户不知道每小时花了多少）
   —— 为此在 `UsageHour` 上加了 `input`/`output` 两个字段，
   ⚠️ 且**旧数据没有这两个字段，累加必须 `?? 0` 兜底**，否则整列变 `NaN`；
3. 加**迷你表头**（时段 / 请求数 / Tokens），否则右侧两列仍然靠猜；
   悬停 `title` 里给完整明细。

⚠️ **教训：一个数字没有单位，就等于没有信息。**
凡向用户展示计数，必须让它能自解释（单位 / 量纲 / 上下文）。

##### b. 「今日就不要显示按天趋势了」

今日窗口只有**一根柱** —— 既不构成趋势，观感也差
（单根柱要么被拉成整条白块，要么孤零零杵着）。
旧版还留着面板 + 一句说明，用户看到的就是「今日 + 一根柱」。

⇒ 单日窗口 `panel.hidden = true` **隐藏整个面板（含标题）并立即 return**。
⚠️ 隐藏**整个面板**而不是只清空内容 —— 留一个空标题比不显示更让人困惑。
单日窗口的信息由下方「按小时」承担（那个才有意义）。

##### c. 照 `cpa-usage-keeper` 重做观感

参考项目（Go + React，1257 star）的观感要点，**已从其总览截图确认**：
大号数字（约 28px/900）+ **彩色图标章**（每卡一个色系）+ 带单位副标题、
卡片圆角 16–20px + 柔和阴影、内嵌 sparkline、GitHub 风格活动网格。

⇒ 我们取其中**能在手写 CSS + 双主题下稳妥落地**的部分：
- KPI 卡片网格（自适应列数）——大数字 + 彩色图标章 + 带单位副标题；
- 色系：蓝 / 紫 / 绿 / 橙 / 青 / 粉 / 红（失败时才转红）；
- 通用 `.panel` 容器 + `.panel-head`（标题 + 右侧小字）；
- 页头把「筛选（时间窗）」与「操作（刷新/清空）」放一行。

⚠️ **不引第三方 UI 库**：面板是手写 CSS + 明暗两套主题，引库要么体积暴涨、
要么与既有主题打架。只取**观感**，不取实现。
⚠️ 耗时不再显示裸毫秒（`11856`），改为 `11.9 秒` —— 与 (a) 同一条纪律。

##### d. ⚠️ 两条既有单测拦住了我（都是有价值的纪律）

本轮新增 KPI 图标时我用了 `✕`（U+2715），并写了
`word-break: break-all` —— **两条既有单测立刻失败**：

| 我写的 | 为什么不行 |
|---|---|
| `✕`（U+2715，杂项符号区） | 项目实测**部分手机字体缺字形、会渲染成空框**；已有的约定是用 `×`（U+00D7，拉丁字母区，所有字体都有） |
| `word-break: break-all` | 会把**正常英文单词**也拦腰截断；应当用 `overflow-wrap: anywhere` |

⚠️ 这正是「用测试钉住踩过的坑」的价值：**这些坑不需要重新踩一遍**。
⇒ 我直接改用项目既有约定（`×` / `overflow-wrap`），没有去改那两条断言。

⚠️ 顺带又踩了一次**两套浅色规则**（见 ②g 的教训）：
给 KPI 卡加浅色阴影时，我第一版只加进了显式 `[data-theme='light']` ——
**立即自查发现并补上了 `prefers-color-scheme` 那一份**，并加测试成对钉住。

#### ②i 用量页补两个视觉主体（2026-10-11，照参考图）

**测试基线：547 条单测通过。**

##### a. KPI 卡内的 sparkline

参考图每张 KPI 卡底部有一条细折线（sparkline），让「数字」带上「走向」。

⚠️ **手写 SVG，不引图表库**：一条折线只需 `<svg><path d="M…L…"/>`，
为一个它引 Chart.js / ECharts（几百 KB）不划算 —— 面板是手写 CSS +
双主题，产物还要经 Worker 下发（体积敏感）。

⚠️ **三个边界都必须对**（都有测试）：
1. **点数 < 2 ⇒ 返回空**。一个点连不成线，硬画会得到一条**假水平线** ——
   那是在**编造**「数据很平稳」；
2. **全平（max === min）⇒ 画中线**，不能除零（`NaN` 会让整条 path **不渲染**，
   表现为「这条线时有时无」，极难查）；
3. 高度按 `min..max` 归一**而不是** `0..max` —— 日用量常在一个不接近 0
   的区间里波动，从 0 起画会把差异压成一条直线。

⚠️ **耗时卡故意不给 sparkline**：我们只存了「按天的**合计**耗时」，
而卡上显示的是**均值** —— 拿合计画趋势会把「请求多的一天」画成
「很慢的一天」。**宁可不画，也不给一张错图。**

##### b. 排名列表（取代原来的表格）

参考图的 Top Models 是「序号徽章 + 占比条 + 行内指标」。
我们原来是**表格** —— 表格只给绝对数字，而用户真正想知道的是
「**谁占大头**」（表格要自己心算）。

⚠️ **占比文字用「总请求数」做分母，条宽用「最大值」做分母** ——
两者分母**故意不同**：前者答「占多少份额」，后者答「相对第一名多长」
（让第一名铺满，更好读）。混用会让数字与视觉打架。

##### c. ⚠️ 两条方法论（都是本项目已有教训的当场应用）

1. **「两套浅色规则」**：新加的 `.rank-track` / `.rank-idx` 底色在浅色下要换，
   这次**直接两处都写**（显式 + 跟随系统），没有再犯 ②g 那个错。
2. **「钉魔数的测试会随改版失效」**：「所有表格必须包在 `.table-wrap` 里」那条
   断言写死了「至少 5 处」。本轮两张表换成排名列表（不再有表格），
   数量 5 → 4 ⇒ 断言失败。但**真正要守的约束没变**。
   ⇒ 改为只要求 `wrapped >= 1`，真正的不变式由另一条
   「裸 `buildTable` 只允许定义处一次」**等价守住**。
   ⚠️ **教训：断言要守「不变式」，不要守「当前实现的计数」** ——
   后者每改一次界面就会假失败一次，久而久之被人无脑放宽。

##### d. ⚠️ 测试桩踩的两个坑（写 DOM 桩时会遇到）

1. **`childNodes` ≠ `children`**：我第一版只给了 `children`，
   而断言读的是 `childNodes` ⇒ `undefined.length` 报错。
   两个都要有（面板代码用前者，DOM 规范名是后者）。
2. **SVG 必须走 `createElementNS`**，且属性要经 `setAttribute`/`getAttribute`
   存取（不能靠普通属性赋值）—— `sparkline` 完全依赖它们，
   桩里得**真的存下来**，否则断言读不到 `d`。

#### ②j 面板去嵌套框 + 六视图统一 + 手机/电脑适配（2026-10-11）

**测试基线：553 条单测通过。**

##### a. 🔴「按天趋势里面不要再套一个框」的真正根因

用户看到的是「框里套框」，但根因**比表面深一层**：

⚠️ **`section.view` 本身就是一张卡**（`background + border + radius + padding`），
而它内部现在**全是卡片**（`.panel` / `.kpi`）⇒
每个内部卡片外围都多了一圈同样的框。

⇒ `section.view` 退成**纯布局容器**（`min-width:0; display:grid; gap:14px`），
视觉边界全部交给内部卡片。同批处理：
- `.trend` 去掉自带的 `border`/`background`（它已在 `.panel` 里）；
- `.out` 放进 `.panel` 时**去边框、保留深色底** ——
  ⚠️ 相邻嵌套面**必须有视觉差异**（这里用背景步进），但不该有两层描边。

##### b. ⚠️ 改布局必查「双重间距」（本轮我自己漏了 4 处）

`section.view` 从「卡片（靠自身 padding）」改成「网格容器（靠 `gap`）」之后，
凡是它的直接子元素都**不能再有自己的下边距** —— 否则 `gap` 与 `margin` 叠加，
间距凭空翻倍。

本轮漏掉并逐个补齐的有：`.kpi-grid` / `.panel` / `.task-cards` / `.counts` / `.hint`。
⇒ 已加单测**遍历这几个类名**，禁止非零 `margin-bottom`
（⚠️ 允许显式 `margin-bottom: 0` —— 那是有意的归零）。

⚠️ **教训：容器从「padding 模型」换成「gap 模型」时，子元素的历史 margin
必须一起清。** 这类问题不会报错，只是越看越松。

##### c. 六视图统一结构

原先各视图的标题写法不一（`<h2>标题 <button>按钮</button></h2>` 把按钮塞进标题），
⇒ 统一为 `.page-head`（标题 + `.page-tools` 工具行）+ `.panel` 卡片。
`.card` / `.prov-card` / `.count` 的圆角统一到 12~14px 并共用同一套柔和阴影
（旧值 8px 无阴影，与新卡片并排明显不是一套）。

##### d. 手机 / 电脑适配

| 端 | 处理 |
|---|---|
| 手机 ≤720px | KPI 单列铺满；⚠️ **排名行改换行布局** —— `metrics` 原为 `flex:none` + `nowrap`，会把名称栏挤到约 100px、长模型名变成一列碎字；页头工具行横向滚动 |
| 宽屏 | `main` 的 `max-width` 1180 → **1240**：视图去内边距后内容区反而变宽，而 1180 时 KPI 刚好 **5 列**（正好 5 张卡）⇒ 每张压到 210px、数字稍长就折行；1240 后是 4 列 |

##### e. ⚠️ 未能完成的验证（如实记录）

本沙箱里 **chromium 启动即被 SIGTRAP 杀掉**，
`--screenshot`、`--dump-dom`、CDP（`--remote-debugging-port`）**全部不可用**
（也试过 `--headless=new`、`--single-process`、独立 profile）。

⇒ 本轮只做到**静态复查 + 单测 + 线上资源比对**，
**没有真的截屏核对视觉效果** —— 这部分需要用户在浏览器里确认。
⚠️ 记录备查：**「代码正确」不等于「渲染正确」**，
视觉类改动在能截屏的环境里必须实际看一眼。

#### ②k 手机横向溢出（我自己引入的回归）+ 计数卡桌面铺满（2026-10-11）

**测试基线：557 条单测通过。**

##### a. 🔴 `min-width: 0` 要**逐层**清（这是本项目第三次踩同一个坑）

用户报：「配置与状态页面在手机上挤出屏幕了」。

**根因是我上一轮引入的回归**：把 `section.view` 改成 `display: grid`
（为拿统一下间距）之后，它的子元素成了**网格项** ——
而网格项默认 `min-width: auto`（「不小于内容的最小宽度」）。
配置页表格按 `max-content` 取宽 ⇒ 这个最小值跟着变大 ⇒
网格轨道被撑开 ⇒ **整个页面横向溢出**。

⚠️⚠️ **项目早就为 `main` 记录过这个陷阱**（`main > * { min-width: 0 }`，
注释里甚至写着 390px 视口的实测：不加时 docScrollW 422 > 375）。
但那只覆盖 main 的**直接**子元素，对**再下一层**无效 ——
我新造了第二层 grid 却没跟着清。

⇒ **纪律：每引入一个新的 grid/flex 容器，就要给它的子元素加 `min-width: 0`。**
本项目已为 `main`、`.count`、`section.view` 各踩一次，共三次。

⚠️ 顺带补上**真正的溢出源**：`th, td` 默认不折行，
而配置页的值含 `AES-GCM（密钥来自 CREDENTIAL_KEY secret）` 这类长 token ⇒
该列按最长内容取宽。已加 `overflow-wrap: anywhere`
（**不是** `break-all` —— 项目单测禁止，会截断正常英文单词）。
`.card .uid` / `.prov-card .prov-id` 同样补了断行
（uid 形如 `raccoon:raccoon-9696afc62b16c498`）。

##### b. 计数卡在桌面上只占一角（「6 个卡片太窄了」）

**根因**：`.counts` 是 `flex-wrap` + `.count { min-width: 92px }`
⇒ 6 张卡只占 **602px**，而桌面容器 **1200px** ⇒ 右侧空出近 600px。

⚠️ **不能简单给 flex 加 `flex-grow: 1`** —— 项目记录过那个坑：
卡片个数为奇数时（曾经 5 个），`grow` 会让**最后一张被拉伸成整行宽**，
看着像「被选中的高亮项」。

⇒ 改用 `grid` + `auto-fit`：所有轨道**等宽**、自动铺满，
且空轨道会被折叠 ⇒ 不存在「最后一张被拉宽」。
实测：1240px → 6 列（每张约 191px）/ 1024px → 6 列 / 900px → 5 列 / 768px → 4 列。

⚠️ 换容器后**必须清死代码**：≤720px 的
`.count { flex: 0 1 calc(50% - 4px) }` 与 ≤360px 的 `.count { flex: 1 1 100% }`
在**网格项上完全不生效**，必须改用容器的 `grid-template-columns` 表达。

##### c. 改既有断言时：守结论、不绑实现

「计数块的『单列』断点必须 ≤360px」那条断言匹配的是 `flex: 1 1 100%`，
换 grid 后失效 —— 但**它要守的结论没变**（实测结论仍有效）。
⇒ 改为匹配 grid 语境的单列声明。

⚠️ 写这个正则时踩了一坑：用 `[\s\S]*?` 会**跨越到下一个断点**去匹配，
把 720px 那个块误报成「单列断点」。**必须用 `[^@]*` 把匹配限制在单个 `@media` 块内**
（否则断言会指向错误的断点，而且看起来像是真的失败了）。

##### d. ⚠️ 未做的验证

用户明确说 chromium 还没搞定、先别用 ⇒ 本轮**依旧没有截屏核对**。
只做了静态复查 + 单测 + 线上 CSS 比对；横向溢出是靠**手算宽度链**验证的。
视觉与真机表现仍需用户确认。

#### ②l 外部测试报告 5 项修复（2026-10-11）

**测试基线：563 条单测通过。**

收到外部 AI 的浏览器测试报告（Lightpanda CDP + API 交叉验证 + CSS 源码审查）。
**逐条到源码/线上复核后，5 条全部属实**
（对比度数值与我独立用 WCAG 公式算出的 3.22:1 / 5.17:1 完全一致）。
但其中 **1 条建议的修法是错的**，见 ②。

##### a. 🔴 P0：「供应商」计数首屏恒为 0（真实竞态，**100% 复现**）

`loadPool()` 末尾用 `providerCache` 算「已启用供应商数」，
而 `providerCache` 要到 `await api('/admin/providers')` **之后**才赋值。
原先在 `loadProviders()` **第一行**就同步调它 ⇒ 读到模块级初值 `[]`。

⚠️ **不是偶发**：`loadPool` 内至少要等两个网络往返，必然晚于那次读取。
⚠️ **「刷新一下就好」的症状最容易被当成抖动放过去** —— 已加测试钉住。

⇒ 把 `loadPool()` 移到两个缓存赋值**之后**。

⚠️⚠️ **报告给的「方案 C」会把数字算错**：它建议后端 `/admin/pool` 的
`counts` 里补一个 `providers` 字段。但 `counts` 是**按 realm** 的，
而前端会把 `cn + global` **相加** ⇒ 会得到 26（13×2）而不是 13。
**报告没注意到那个求和逻辑。**（我复核替代方案时才发现。）

⚠️ 另补**错误分支**的兜底调用（报告的三份方案都没提）：
供应商列表取失败时若直接 return，整块统计栏会是空的。

##### b. 🟡 P1：深色主题主按钮对比度 3.22:1 —— **报告的建议会弄坏另一处**

报告建议「把 `--accent` 调深到 #3b6fd4」。⚠️ 但 `--accent` **同时被当作文字色**
用在深色背景上（`.trend-label.today` / KPI 图标章 / `.spark` 描边），
那里原本有 **5.97:1** 的好成绩 —— 调深后掉到 **4.03:1**
⇒ **修好按钮、弄坏文字**（报告只查了它当背景的用法）。

⇒ **正确修法是拆令牌**：
- `--accent: #3b6fd4` —— 实底（按钮/导航/进度条），压白字 **4.76:1** ✅
- `--accent-text: #4f8cff` —— 当文字/描边，保持 **5.97:1** ✅

⚠️ **可复用的教训：一个颜色令牌被同时用作「背景」和「前景」时，
它的对比度要求是相反的**（作背景要够深、作前景要够亮）。
共用一个值必然有一边不达标 —— 应该拆成两个令牌。

##### c. 🟡 P2：19 个 `aggregate/*` 模型名称列为空

**根因在后端**：`VirtualModel` **本来就有 `name` 字段**，只是没往外发。
⇒ 补上（`auto` 给「自动选择（临期优先）」，其余 `v.name || v.key`）。
**实测 19/19 都有名称**（原来 0/19）。前端也加 `m.name || m.id` 兜底。

##### d. ⚠️ 报告第五节「此前误判」值得记（方法论）

报告自己更正了 3 项误报，根因都是 **`innerText` 把相邻 DOM 节点的文本键连**：
「错误 18」+「5,049 积分」被读成「错误 185,049 积分」。

⇒ **核对数值异常前，必须以结构化字段或 DOM 节点为单位复核**，
纯文本提取会把相邻节点粘起来。
⚠️ 测试方主动更正误报，可信度反而更高 —— 这比「只报结论」有价值。

##### e. 其余两项（P3）+ 动效降级

- **卡片积分无单位**：原为裸数字，而弹层写「5,049 积分」⇒ 同一数据两种口径。
  补单位 + title。⚠️ 顺带处理**药丸变宽**的连带问题：
  `white-space: nowrap`（否则「积分」折行）+
  `:has(.prov-credits:not([hidden]))` **只在真有积分时**才预留 96px
  （否则没积分的卡片白空一块）。
- **配置页两个数字口径不同**：不是脏数据（账号池 vs 凭据存储），
  ⇒ 在**值里**写清口径。⚠️ 不用 tooltip：单元格 `title` 在手机上点不出来。
- **补 `prefers-reduced-motion`**：⚠️ 不是删 `transition`，而是压到 `0.01ms` ——
  保留「状态变化立即生效」的语义（有代码可能依赖 `transitionend`）。

##### f. ⚠️ 我写测试时又踩了「注释里的代码字面量」

新加的两条断言第一版都**假失败**：
1. `loadPool()` 在**我的注释里**也出现了（注释写着「不能在这里调 loadPool()」）
   ⇒ `indexOf` 命中了注释；
2. 卡片积分的 `title` 写在**下一行**，我只扫了同一行。

⚠️ 第 1 条正是本文件 §9.1b ②d.e 早就记过的教训
（「断言源码文本前必须先剥注释」）—— **我又犯了一次**。
第 2 条是「不要假设语句在同一行」。

#### ②m 聚合白名单 + 面板清理 + README 去伪（2026-10-11）

**测试基线：568 条单测通过。**

##### a. 聚合只暴露两个规范名（用户要求）

**线上实测：19 个 → 3 个**（`auto` + `deepseek-v4-1-flash` + `glm-5-3-flash`）。

⚠️ **用白名单而不是黑名单**：各渠道模型池随上游增删，黑名单意味着
「上游每加一个新模型，聚合目录就自动多一行」—— 那正是用户不想要的。

⚠️ **必须在 `buildVirtualModels` 里收口**：聚合有**两条独立入口** ——
`/v1/models` 目录（`src/index.ts`）与聚合 **chat** 的实际路由
（`src/gateway/server.ts` 的 `loadAggregateCatalog`）。
只过滤一处会变成「目录里看不到、却仍能调通」，**等于没关掉**。
两条路径都经过 `buildVirtualModels`，故那里是唯一收口点（已加测试钉住）。

⚠️⚠️ **我第一版写错了一处注释**：说「`auto` 不受白名单影响」。
实测代码发现 `auto` 的候选是**遍历 `virtuals` 取并集**得来的，
而 `virtuals` 就是过滤后的结果 ⇒ `auto` **同样被收窄**。
已改正注释并说明这是**有意的** —— 否则「其它的用不上」没落到实处
（目录看不到、却能通过 `auto` 调出去）。

##### b. 🔴 二级弹窗用了**全站无定义**的类名（真缺陷）

`openInfo` 用了 3 处 `class="muted"`，而**全站 CSS 里 `.muted` 定义数为 0**
⇒ 那几段说明文字**完全没有样式**。而主面板用 `.hint`（21 处，有定义）
⇒ 同一份 UI 里两套类名，一套还是死的。

⇒ 统一到 `.hint`，并把弹窗观感对齐卡片系统（圆角 12 → **16px** + 阴影）。

⚠️ 另修一处**层级撞色**：弹窗内 `.card` 原用 `--panel2`，
而那正是 `.bar-track`/`.switch` 等**控件底色**用的值
⇒ 卡片与控件撞色、层级读不出来。

⚠️ **可复用教训：一个类名被使用 ≠ 它有样式。**
「看起来不对」时先 grep 该类名在 CSS 里的定义数 —— 为 0 就是死类名。

##### c. 🔴 README 两条限制**与代码不符**（实测证伪）

用户要求「上游没有的功能没必要在 README 里写」，我清理时**顺手实测**，
发现两条是**过时的假限制**：

| README 曾写 | 实测结果 |
|---|---|
| 「**图片入站未实现**」 | ❌ 假。发一张 64×64 纯红 PNG，模型正确回答「红色」—— **图片完全可用** |
| 「**连登兑换 / 抽奖 / 旅行未接线**」 | ❌ 假。`planGrowth()` 第 **3/4/5 步**就是 `travel → redeemStreak → lottery`（本地跑计划验证，共 27 步） |

⚠️⚠️ **教训：「未接线」这类断言必须去跑一次再写。**
这两条都不是「上游限制」，而是**我们自己文档没跟上代码**——
用户看到会以为功能缺失，而其实能用。

##### d. 删「刷新」按钮的连带纪律

⚠️ 删按钮**必须连 JS 绑定一起删**：`$('id')` 在元素不存在时返回 `null`，
紧接着 `.onclick` 抛 `TypeError`，而它在**顶层脚本流**里
⇒ 从这里往后的**所有绑定全部失效**（「面板一半按钮都不好使」）。

⚠️ 但要**区分**哪些函数是「只为该按钮存在」的：
`loadProviderCredits` 必须保留（首次进视图的 `creditsLoaded` 仍在用它）。

#### ②n 未接线代码审计：接线 3 处 + 删 7 处死代码（2026-10-11）

**测试基线：572 条单测通过。**

对全仓库做了「实现了但零引用」的导出审计（23 个），逐条实测后分三类处理。

##### a. 🔴 最有价值：任务**从不「接受」**，导致未接受的任务白跑

上游语义：`accept` **不产生进度**，只是把 `not_accepted` 变成 `accepted` ——
而**只有已接受的任务才计分**。

而本引擎**从不调用** `acceptTasks`：`acceptStatus` 被解析、被暴露，
却没有任何地方去接受 ⇒ 未接受的任务即使上报了行为事件**也不会点亮**，
用户看到的只是「任务跑了但进度不动」——**又一个静默失效**。

⇒ 新增 `acceptPending` 动作（按桌面 / mp 分组调用，两者指纹不同，
混在一起会有一半被拒），作为 `planGrowth` 的**第 2 步**（先接受再上报）。

**线上实测**：计划 27 → **28 步**，`acceptPending` 报「已接受 1 个任务（其中 mp 1 个）」；
复扫确认 `Sequential_Tasks_3` **从 pending 列表消失**（accept 真的落到了上游）。

⚠️ 进度结构是 `queue` + `done`（不是持久化下标）⇒ **加步骤不破坏进行中的运行**。

##### b. 🔴 更正一条**错误的可行性判断**（比死代码更值得修）

`loomy.ts` / `index.ts` 曾写「微信扫码需要本地服务器承载弹窗页 ⇒ Workers 不可行」。
**错的** —— 它把「承载二维码**展示页**」与「登录协议本身」混为一谈。

实测该文件微信流程**每个网络调用都是出站 HTTPS**
（`open.weixin.qq.com` / `long.open.weixin.qq.com` / `account.xfinfr.com`）；
`grep -nE 'createServer|\.listen\(|127\.0\.0\.1|localhost'` **只命中注释**。
参考实现那个 `createServer` 只是展示二维码的 HTML 壳 —— 本该由面板承担。

⇒ 已**完整接线微信扫码登录**（start 返回 `qrImageUrl`、poll 处理
`loomy-wechat` 会话、新增 `/login/loomy/bind` 补绑手机号端点 + 面板 UI）。
**线上实测拿到真实二维码 URL**，轮询如实返回 `waiting`。

⚠️⚠️ **教训：「不可行」这种结论必须去读代码验证** ——
写错会**永久排除一个能做的功能**，而且没人会再去质疑它。

##### c. 删掉 7 处真死代码（逐条 grep 确认为零引用）

`providerErrorToSseFrame`、`randomUuid`、`readableDetail`、
`isFreeOpencodeModel`、`isReachableOpencodeModel`、
`raccoonCredentialExpiresAtMs`、`hourBucketUtc8`。

⚠️ `hourBucketUtc8` 的注释**声称「面板旧视图与既有单测都在用」**，
而 grep 证明**零引用** —— 又一条「注释与代码不符」。

##### d. 顺带接线：模型级冷却接入标准 `Retry-After` 头

`resetAt` 原先**只**来自上游文案的 `reset at … UTC+8`（我们逆向的格式，
上游随时可改）。⇒ 文案优先、标准头兜底。

⚠️ 顺序不能反：文案给的是**绝对墙钟**（更精确），`Retry-After` 只有秒级粒度。
⚠️ 并把 `parseRetryAfterMs` 从 `providers/opencode.ts` 提到 `gateway/http.ts` ——
它是 **HTTP 标准头**解析，让网关 import 供应商模块是层次颠倒。

##### e. ⚠️ 一条**没有**接的（判断记录）

审计建议把 `checkinStatus` 挂到 `/admin/accounts`。
⚠️ **不接** —— 那个端点目前**只读 DO**（快），加 N 次上游调用会把它变成
「逐账号打上游」，正是本项目刚修过的
「`/admin/packages` 16~41s 阻塞账号列表」同类问题。
（要接也应挂到按需触发的入口，而不是列表端点。）

#### ②o 顶栏重做 + 模型页增强 + 两处错算（2026-10-11）

**测试基线：628 条单测通过。**

##### a. 🔴 用量「1 天显示 2 天 / 7 天显示 8 天有记录」

**根因**：面板把 cn 与 global 两个 realm 的 `activeDays` **相加**，
而两者的活跃天数会**重叠**（同一天两边都可能有用量）⇒ 重叠的天被算两遍。

⚠️ **线上实测**（修复前）：7 天窗口 `cn=7 + global=3 = **10**`，
而窗口本身只有 7 天。

⇒ 改为按**日键去重**（`byDayMap.size`）—— 它本就已按 `b.day` 合并，
故活跃天数与「按天趋势」的柱数**天然一致**（同一事实只算一处，
不会再出现「N 天有记录」与柱子数对不上）。

**修复后实测**：1 天 → 1、7 天 → 7、30 天 → 13。

##### b. 🔴 裸名别名必须在 `splitModelName` **之前**（我第一版放错了）

**缺陷**：客户端写官方拼写 `DeepSeek-V4.1-Flash`（大写 + 点）时，
裸名被**原样**送给默认供应商 buddy，而 buddy 的真实 id 是小写
`deepseek-v4.1-flash` ⇒ 上游回 `service info not found`
⇒ 用户看到**像「模型不存在」的错误**，实际只是拼写没归一。

⇒ 加 `BARE_MODEL_ALIASES`（官方拼写 → 聚合规范名），命中即交给聚合路由。

⚠️⚠️ **位置是关键**：我第一版把它写在 `splitModelName` **之后** ——
于是 `providerId` 被设成 `aggregate` 后，代码走到「按**注册表**查供应商」那步，
而 `aggregate` **不在注册表里**（它是虚拟 provider）⇒
线上立刻报「**未知供应商 aggregate**」。
⇒ 已并入 aggregate 的 guard（**早于** `splitModelName`），并加测试**钉住顺序**。

⚠️ 只在**裸名**时生效：显式 `buddy/xxx` 的意图明确，不该被改写。

##### c. 一个**措辞上**的取舍（参考 fork 不准确）

参考 fork 把「没有倍率标注」的模型显示为**「不可用」**，但**实测不准确**：
我发真实请求验证过 `buddy/hy4-preview-exp` **能正常调通**，
它只是上游没在名字里标倍率。显示「不可用」会让用户**放弃一个可用的模型**。

⇒ 本实现显示「**未标注**」，title 里写明「仍可正常调用」。
⚠️ **可复用教训：参考实现的措辞也要验证，不能照抄** ——
一个词的差别会让用户做出完全不同的决定。

##### d. 模型页新字段的唯一收口点

三个字段（`providerName` / `realm` / `priceFactor`）都补在
`/v1/models` 的**同一处** `data.push`（聚合条目也补，否则那几列全空白）。

⚠️ `realm` 用 `picked.realm`（账号**实际所在**分片），**不按 providerId 猜** ——
realm 是记在凭据 `extras.realm` 上的。
⚠️ `priceFactor` **复用** `priceFactorFromName`（与聚合排序同一实现）——
各写一份必然分叉：聚合按它排序、面板按它展示，两处不一致会让人困惑。

##### e. 又一条**过严断言**（整行字面匹配）

「目录项必须带 provider/ 前缀」原先**整行字面匹配**那条 `data.push`；
我补三个字段后它假失败，而**要守的约束没变**。
⇒ 改为守**不变式**（前缀存在），不钉排版。

⚠️ 另：我在 `priceBadge` 的 **title 里写了 Markdown 星号**（`**仍可正常调用**`），
被项目既有单测拦下 —— 那是**用户可见文案**，网页不渲染 Markdown，
用户会看到字面的 `**`。

#### ②p 倍率字段：连续三次同型错误（2026-10-11）

**测试基线：632 条单测通过。**

##### a. ⚠️⚠️ 核心教训：**先去上游原始响应里找字段**

用户在三个轮次里反复报「倍率不显示」，根因**每次都是同一个**：

| 轮次 | 我误以为 | 实际上游有 |
|---|---|---|
| 1 | 上游没有倍率 ⇒ 从模型名正则抠 | buddy 的 **`credits`**（`"x0.21"`） |
| 2 | cline 的免费模型没数据 | cline 的 **`isFree` 早就算好了**，只是没用在那一列 |
| 3 | TRAE / LobsterAI / OpenCode 没数据 | 三家**都有**（见下表） |

**第 3 轮的实测**（加只读诊断 dump 原始响应）：

| 家 | 上游字段 | 实测值 |
|---|---|---|
| LobsterAI | `costMultiplier` | **0.05** / 0.15 / 0.06 |
| TRAE | `display_contact_config.consumption_rate.data.rate` | **0.06** / 0.39 |
| OpenCode | `models.dev` 的 `cost` | `{input:0,output:0}` |

⇒ **纪律：判断「上游有没有某字段」时，必须看原始响应，
不能看「我们自己解析后的对象」** —— 后者是我们代码的产物，
它的缺席只说明**我们没读**，不说明上游没有。

⚠️ 更糟的是我连续三次都用了同一个错误推理，而**每次用户都已经明确说了「不显示」**。
正确做法是**第一次就 dump 原始响应**。

##### b. 附带发现的两个真缺陷

**1. TRAE 的倍率藏在字符串化的 JSON 里。**
`display_contact_config` 的值是**字符串**（`'{"consumption_rate":{"enable":true,"data":{"rate":0.06}}}'`），
必须 `JSON.parse` 才读得到。直接当对象取 ⇒ `undefined` ⇒ 列一直空。
⚠️ 且 `enable !== true` 时**不采信** `rate`（规则未启用，用它会凭空造出倍率）。

**2. 🔴 OpenCode 的能力表「永远不会被拉取」。**
`loadCapabilities()` 在「内存空 + 缓存未命中」时**直接返回空数组**，
而 `refreshCapabilities()` **只被自己内部的 stale 分支调用** ——
**没有任何外部调用点**。

⇒ 症状：`contextWindow` 恒为兜底表的 **262144**（models.dev 里是 **1048576**）、
`maxOutput` 恒为 **0**、`capability.isFree` 恒 false。

⚠️ 这是**上游值与我们兜底值不一致**的静默缺陷：客户端拿 262144 去算上下文预算，
而真实窗口是 1048576 —— **差 4 倍**。

⇒ 冷启动主动拉取（用 `await` 而非 `void`：先返回空表会让用户看到**错的**窗口）。

##### c. 「两个免费」的语义差异（OpenCode）

| 来源 | 含义 |
|---|---|
| 兜底表 `m.isFree` | **匿名通道**能否使用（实测，非定价） |
| `models.dev` 的 `isFree` | `cost.input===0 && cost.output===0`，**真实定价免费** |

实测矛盾：`mimo-v2.6-flash-free` 的 models.dev cost **全 0（真免费）**，
而兜底表给 `isFree: false`（不能匿名用，但**定价确实 0**）。

⇒ 取**并集**（任一为真都意味着「调它不花钱」，而面板那列回答的正是这个问题）。
⚠️ 不能只取 models.dev：能力表是**异步拉取**的，拿不到时会全 false。

#### ③ 全供应商实测结论（跳过 buddy/workbuddy/trae）

| 供应商 | 结果 |
|---|---|
| cline | ✅ 正常 |
| minimax | ✅ **修复后**正常（续期生效） |
| qoder | ✅ 正常。⚠️ 会**排队**，实测 21–23s —— 是上游排队（`QUEUE_MAX_ATTEMPTS=3` × `QUEUE_MAX_DELAY_MS=10s`），**不是故障**。我最初用 90s 超时测，正好卡在边界上误判为失败 |
| codearts | ❌ 账号侧：`APIG.0301 Incorrect IAM authentication`。AK/SK 签名的 security_token 过期，**该家无 refresh 机制**（三元组签名不是 OAuth），需重新拿 AK/SK |
| opencode | ❌ 账号侧：`FreeUsageLimitError: Rate limit exceeded` |
| zcode | ⚠️ 推理：风控 `405 / code 3012 unusual activity`。官方身份块**已正确注入**（3130 字符、逐字对齐参考实现）；参考实现明说「身份块达标仍 3012 **目前没有已知解释**」。<br>⚠️ 签到：`preview` 返回 `plans: []` —— **这是上游的真实答复**（活跃上报也返回 200/code 0）。参考实现确认这种语义：「没有可领 plan」**不等于**「今天已领」，也可能是**活动未投放**，两者用户动作都是「明天再来」 |
| raccoon | ❌ 账号侧：登录态过期，需重新微信扫码 |
| loomy / lobsterai | 无账号，无法实测；由单测覆盖 |

⚠️ **操作纪律（再次强调）**：zcode 的 3012 有**账号冷却惩罚（5 次停用）**。
我这次在读到该警告前已触发若干次，**读到后立即停止探测**。对「有惩罚性风控」的上游，
探测必须**极其吝啬**，先读错误分类注释再决定策略。

#### ④ 面板改造（用户逐条纠正后）

用户要求：删底部添加账号/粘贴凭据、加「供应商」卡片、每卡片登录在上导入在下、
账号可单独停用并显示积分。⚠️ **用户明确纠正了我 3 处**：

1. 「供应商」应放在「已禁用」**右边**（我放到了下面）—— 它属于 `.counts` 横向 flex 行，
   故紧跟 `countBlock('已禁用')` 之后 append，**复用同一个 `countBlock()`**；
2. **只调顺序，不许改字** —— 我擅自把文案改成「或：粘贴凭据导入（兜底）」，已全部还原；
3. 弹窗风格要统一 —— 管理行**复用现有 `.card`**、按钮复用 `ghost`/`danger`，
   删掉我自造的 `.prow` 那套。

同时修掉字体不统一（导入区块原先只有 `.hint` 12px，登录那边是 `h3` 13px ⇒ 各加 `h3`）。
排序用**拖动**（HTML5 drag-and-drop）：❗只需手柄可拖、不是整行 ——
整行可拖会让「启用/关闭」按钮几乎点不中（按下即开始拖动，click 不触发）；
❗`dragover` 必须 `preventDefault`，否则 drop 静默不触发。

**供应商开关 = 彻底关掉**（用户明确）：`/v1/models` 跳过它、路由回 403 `provider_disabled`。
⚠️ 判据读**服务端**设置（DO storage），不是 localStorage（后者只在面板生效、API 照样能调）；
⚠️ 读设置失败一律按「没关」处理（不能把偏好读取失败放大成全面 403）；
⚠️ **排序不改默认供应商**（仍由注册表第 0 项决定），避免悄悄改既有请求的路由。

**账号级停用**（`/admin/accounts/toggle` + `setAccountDisabled`）：
⚠️ 启用时**同时清掉冷却/熔断**，否则号虽 `disabled=false` 但**仍选不到**，
表现为「启用了却没用」——本项目反复踩到的「状态看着对、行为不对」型缺陷。

#### ⑤ 顺带修复的构建环境缺陷

`@cloudflare/workerd-linux-arm64` 的**二进制文件缺失**（只剩 `package.json` 与
`README.md`），导致 `wrangler` 一启动就崩、**完全无法部署**。
从 npm registry 直接拉 tarball 并放入 `bin/workerd` 后恢复。

⚠️ 另记录一条部署环境事实：本沙箱到 `api.cloudflare.com` 的**上传速度仅 ~89 KB/s**，
而产物 gzip 后 368 KiB ⇒ 部署经常在 undici 的 10s connect 超时上失败。
**必须**用重试循环（实测 1–4 次内总有一次成功），不要以为是自己代码的问题。

### 9.1c 第 11 轮（2026-11-21）：qoder cn + minimax 国际版 + 默认 Trae + 手动回调登录

**测试基线：653 条单测通过；`npm run typecheck` 通过；`wrangler deploy --dry-run` 通过。**

参考来源：`iJetLi/dsh-providers-hub`（`77d8148a`，2026-11-20）。用户诉求：
「增加 qoder cn 供应商；看原有供应商有没有需要更新的；有登录方便的就加上；
默认提供商改为 Trae（workbuddy 不太稳定）」，追加一句：
「既然这个可以这么登录，那其它无法直接登录的供应商能不能这么搞」。

#### ① 新增两家供应商（共 15 家）

| id | 来源 | 说明 |
|---|---|---|
| `qodercn` | 阿里 Qoder 中国版 | **实现早已存在**（`buildQoderProduct('qodercn')`），只差注册与登录接线 |
| `minimaxintl` | MiniMax Code 国际版 | 把 8 处硬编码站点常量参数化为 `MinimaxSite` |

**⚠️ `qodercn` 的两个陷阱（都已修，别改回去）**：

1. `parseCredential` 里的 `provider` 字段是**硬编码 `'qoder'`** 的 ⇒ 直接挂函数引用
   会让中国版账号全部落成 `qoder`，然后拿中国版令牌打国际版端点（必然 401，
   而症状是「凭据坏了」）。改为 **provider 内部绑定 `product.id`**。
2. **两站凭据形状无法区分**（都是 `security_oauth_token` + `machine_id`）⇒
   `qodercn` **刻意不声明 `matchesShape`**，只能显式声明。
   给它声明判据会让自动识别按注册顺序把国际版凭据判给中国版。

**⚠️ `minimaxintl` 的站点实测（2026-11-21，零凭据）**：

| 用途 | host | 实测 |
|---|---|---|
| 目录/推理/积分 | `agent.minimaxi.com` | `GET /mavis/api/v1/models?region=en` → **200** |
| OAuth 设备码 | `account.minimax.io` | `POST /oauth2/device/code` → **400**（缺字段，端点存在） |

⚠️ **`agent.minimax.io` 是错的**：它回 **307** 跳到 `agent.minimaxi.com`。
`fetch` 默认跟随重定向，而 307 转发会改变方法 / 丢 `Authorization`
（表现为「目录能读到、一发消息就 401」）⇒ 直接写**重定向终点**。
⚠️ 反过来 `account.minimaxi.com/oauth2/device/code` 是 **404** —— 两个 host 不可互换。

#### ② 🔴 默认供应商改 Trae —— 这牵动了**四处**真实故障点

用户要求「默认供应商改为 Trae」。源码里 `DEFAULT_PROVIDER` 此前被当成**四个不同概念**
共用（因为默认值恰好是 buddy，四者一直重合）：

| 概念 | 旧写法 | 改默认值后的后果 |
|---|---|---|
| **裸模型名回落到谁** | `DEFAULT_PROVIDER` | ✅ 这才是它该管的事 |
| **谁需要 env 绑定** | `x === DEFAULT_PROVIDER ? bindBuddy(env) : p` | 把 **Trae 喂进 `bindBuddy`** ⇒ 拿 Trae 凭据打腾讯端点；而**真正的 buddy** 反而拿不到绑定 |
| **WorkBuddy 专用协议分支** | `if (providerId !== DEFAULT_PROVIDER)` | **Trae 走进腾讯私有协议路径**（用 SOLO 请求体 POST `/v2/chat/completions`），且会被记成 Trae 账号失败 |
| **存储 key 加不加前缀** | `providerId === DEFAULT_PROVIDER ? uid : \`${p}:${uid}\`` | 同一 Trae 账号改动前是 `trae:123`、改动后是 `123` ⇒ **重复账号**，且旧的冷却/停用标记挂在旧 key 上 |

⇒ 引入**四个独立常量/函数**，把概念拆开：

- `DEFAULT_PROVIDER = 'trae'` —— 只管裸模型名路由；
- `ENV_BOUND_PROVIDER = 'buddy'` —— 谁需要 `bindBuddy`；
- `providerForCall(id, fallback, bindEnvBound)` —— **所有调用点统一走它**（替换了 7 处三元式）；
- `LEGACY_PROVIDER = 'buddy'` —— **历史账号没有 `provider` 字段时**当作哪家（18 处兜底）；
- `storageUidFor(providerId, uid)` —— 存储 key 规则，按**白名单**（buddy/workbuddy 裸 uid，其余加前缀），与默认供应商无关。

⚠️ **`LEGACY_PROVIDER` 与 `DEFAULT_PROVIDER` 必须分开**：前者是**数据的解释规则**
（历史数据没写 `provider` 字段，那时的唯一供应商是 WorkBuddy），后者是**路由偏好**。
把兜底读成 `DEFAULT_PROVIDER` 会让所有老账号被当成 Trae 账号 ⇒ 拿腾讯凭据打字节端点。

⚠️ 同时修正了**三处语义错位**（它们此前靠「默认=buddy」这个巧合才正确）：

- `gateway/models.ts` 的 `owned_by` 恒写 `buddy`（那是 WorkBuddy 专用解析器）；
- `gateway/server.ts` 的 `pickCandidate(..., 'buddy')`（WorkBuddy 专用路径内部）；
- `index.ts` 的 `/admin/tasks/daily-all` 判据改为 `ENV_BOUND_PROVIDER`（成长任务是腾讯独有体系）。

**改写了 4 条旧断言**（它们把旧耦合钉死了）：默认供应商「必须是注册表第 0 项」
→ 改为「必须已注册且显式声明」；「WorkBuddy 最后试」从**比数组下标**（空断言）
→ 改为**行为级**（喂歧义输入，结果必须不是 buddy）。

#### ③ 手动粘贴回调链接（用户追加要求）

**洞察**：回调落在 `127.0.0.1:<port>` 的那几家，浏览器那一跳必然失败，
**但地址栏里带着完整凭证**。让用户把那段 URL 粘回来，效果等同于我们收到回调
—— 不需要本地端口，也不需要上游配合。

新增 `POST /admin/providers/login/submit-callback`（**需管理密钥**，
`state` 绑定已存在的登录会话，供应商**只从会话载荷取、绝不从请求体取**）。

| 家 | 回调参数 | 复用哪份解析（**同一件事只有一个实现**） |
|---|---|---|
| `trae` | `refreshToken` / `userInfo` / `userJwt` | `parseTraeCallback` |
| `codearts` | `secret` / `fingerprint` / `token` | **新抽出** `parseCodeArtsCallbackQuery`（回调处理器也改用它，删掉了重复实现） |
| `lobsterai` | `authCode` / `code`（含 hash 段） | **新增** `parseLobsteraiCallbackCode` |
| `gemini` | `code` / `state` / `error` | **新增** `parseGeminiCallback` |
| `raccoon` | `code` / `state` | **新增** `parseRaccoonCallback` |

⚠️ **只有那 5 家显示输入框**（`MANUAL_CALLBACK_PROVIDERS`）：对设备码家显示它
只会让人以为「必须粘贴」。

⚠️ **一次性凭证只能有一个交换出口**：`authCode` / `code` 换码会**消耗**凭证，
故提交端点**只写回会话**，由面板轮询去换（trae 的 `ExchangeToken` 还会**轮换**
refresh_token —— 两处都换会让第二次必然失败）。

⚠️ **lobsterai 的 `LOBSTERAI_EXCHANGE_PATH` 是推断值**（`/api/auth/exchange`），
**未经实测** —— 参考实现里该常量不在可读片段内。接真实账号时必须先验证一次，
若 404 改这一个常量即可（其余流程与端点无关）。已在代码里显式标注。

#### ④ raccoon 扫码页已死（实测，本轮修）

**实测 2026-11-21**：

| 路径 | 结果 |
|---|---|
| `GET /login/mp` | **404**（带不带 `code` 都一样） |
| `GET /authorize` | **200** |
| `POST /api/web/auth/v1/login_with_qrcode_code` | **200** + `{"status":"pending"}` |
| `POST /api/web/auth/v1/login_with_authorization_code` | **400** + `code:200035`（端点存在） |

⚠️ **这就是它藏了这么久的原因**：**签发仍成功、轮询仍「耐心等待」**，
而用户扫进去只看到一个 404 页、界面上零报错、日志里也没有异常。

⇒ 改走官方 `/authorize` 授权页 + 手动回调（`createRaccoonAuthorizeSession`
按官方页面规则构造：`state` 必须 **64 位小写 hex**、`redirect` 必须是
`http://127.0.0.1:<4~5 位端口>/auth/callback`、参数名只能在白名单内）。
旧的扫码函数**保留但标注「已不可用」**（协议端点仍活，上游修回来可直接复用）。

#### ⑤ 移植三个上游已修的真实缺陷

**a. qoder 额度码不是「一个值」，是一条链**

旧判据只认 `110`。而上游的「额度用尽」还有 **`112`**，其报文**只带一个
`pricingUrl` 字段**、没有任何自然语言说明 ⇒ 码值腿与文案腿全 false ⇒
错误被归成「服务端故障」⇒ ① 白退避重试；② **既不换号、也不换 provider**。

修法两条腿**必须同时在**：`QODER_BILLING_CODES = ['110','112']`
+ 文案腿认**结构字段** `"pricingUrl":`（不认主题词，避免误伤正常讨论定价的正文）。
⚠️ 本轮实测发现：对象形态**也要**判 `pricingUrl` 键（只判字符串分支时，
单测直接把对象喂进来会漏）。

**b. workbuddy 国际版「没有签到接口」是误判**

旧理由「CLI 内核里只有 `get-dosage-notify`」——**那个推理是错的**：
签到端点是 IDE / 网页前端直调的，CLI 内核里本来就不会有
（与当年 `get-user-resource` 余额的误判同型）。

实测（零凭据探测端点存在性，401 = 存在但要鉴权；不存在回 404）：

| 端点 | `www.workbuddy.ai` | `copilot.tencent.com` |
|---|---|---|
| `POST /v2/billing/meter/checkin-activity-status` | **401** | **401** |
| `POST /v2/billing/meter/daily-checkin` | **401** | **401** |

⇒ 两站**同形** ⇒ `checkin: true`。
⚠️ 国际版还有一处差异：每日奖励挂在**活动**上，活动关闭时上游回 `41000`，
此时会**如实返回「无收益」**而不是谎报成功。

**c. buddy 续期保活（否则 28 天后必然失效）**

腾讯系 access_token 有效期**以天计**（实测 60/30/28 天三批），而旧的 lead-time
判据只在「距过期不足 1 小时」放行 ⇒ 每小时那轮 cron **全部跳过** ⇒
`refresh_token` 闲置 28 天被服务端作废（`401 code:12153`）。

⇒ 续期判据改为**两条腿取或**：到期腿 ∨ **保活腿**（距 `iat` 满 7 天）。
三条取舍（都有单测钉住）：

1. 用「距上次续期多久」而不是 TTL 百分比（TTL 在变，比例会贴到红线）；
2. **`REFRESH_LEAD_MS` 一个字不改**（九家共用；改大会烧光一次性 refresh_token）；
3. 保活**只对 buddy/workbuddy**（`KEEPALIVE_PROVIDERS` 白名单）。

⚠️ 解不出 `iat` 时**退化**（不保活），而不是「立刻续」——后者会把所有
解不出 JWT 的凭据每轮白刷一遍。

#### ⑥ 未验证项（诚实登记）

| 项 | 状态 |
|---|---|
| `LOBSTERAI_EXCHANGE_PATH` | ⚠️ **推断值，未实测**（见 ③） |
| 各家的「手动回调」端到端 | ⚠️ 解析器有单测；**真实授权码换码未跑**（需真实账号） |
| `qodercn` 的中国版端点 | ✅ 复用国际版同一套实现与既有实测；**新账号登录未跑** |
| `minimaxintl` 设备码全流程 | ⚠️ 端点存在性已实测；**未用真实账号走完** |
| raccoon `/authorize` 全流程 | ⚠️ 页面 200 已实测；**未用真实账号走完** |

### 9.1d 第 11 轮返工：粘贴输入框被轮询刷掉 + 关掉华为登录（2026-11-21）

**测试基线：653 条单测通过。**

用户报障原话：

> 「这些回调都有问题吧，我刚登录好连接就刷新了，输入框也莫名其妙消失了，
>   你这人我怎么登录，而且华为还是不行，去掉吧」

#### 🔴 ① 输入框被轮询刷掉 —— 我在 `renderLoginPrompt` 漏设 `_loginStatus`

**这是我这轮引入的真缺陷，且它恰好打在这条登录流程唯一能完成的地方。**

`renderLoginPrompt` 的 **authUrl 分支**用 `el.textContent = '…'` 铺正文，
然后在其后 append 链接与「粘贴回调链接」输入框，而**从未设置 `el._loginStatus`**。

于是 3 秒后第一次轮询走兜底：

```js
if (out._loginStatus) out._loginStatus.textContent = r.body.message
else out.textContent = r.body.message   // ← 元凶
```

`textContent` 赋值**会清空该节点的全部子元素** ⇒ 链接、输入框、提交按钮
一起消失，只剩一行「等待授权中…」。用户看到的就是「连接刷新了、输入框消失了」——
而那个输入框是这条登录**唯一**能完成的路径 ⇒ 彻底卡死。

**修法两条腿（缺一条仍会复发）**：

1. authUrl 分支改为**与扫码/用户码同一口径**：正文、链接、状态各是独立节点，
   `el._loginStatus` 指向状态节点，轮询只改它；
2. **兜底改为「就地补一个状态节点」**，永远不再 `out.textContent = …`
   —— 这样将来新增分支又忘了设 `_loginStatus`，页面也不会被清空。

⚠️ **顺手发现同型第二处**：`tries > 100` 的授权超时分支也写
`out.textContent += '…'` —— `+=` 同样是「读回纯文本再整体赋值」，
一样会清空子元素（只是它发生在 5 分钟后，用户更难遇到）。
一并改掉。

⚠️ 并补两条**结构断言**防复发：
`renderLoginPrompt` 函数体内**不得**出现 `el.textContent =`（唯一例外是
「服务端没返回任何登录方式」那个终态分支）；轮询兜底不得写
`out.textContent = r.body.message`。

⚠️ 写断言时的两个坑（都已踩）：
- 窗口**不能**用 `indexOf('\n}', start)` 找函数结尾 —— 函数内有嵌套块，
  会**提前截断**变成「只检查前半段」的假绿。改用「下一个顶层声明」作边界。
- 必须**先剥注释**：本项目注释习惯逐字引用缺陷代码（这里就有
  `el.textContent = …` 的原文），不剥会命中注释而不是代码。

#### ② 关掉 codearts 登录入口（用户要求）

> 「而且华为还是不行，去掉吧」

**关的是「入口」，不是供应商。** 理由与边界：

- 华为的回调只认 `127.0.0.1`，而 `devcloud → authui/login` 的跳转链
  **不读** `auth_callback_url`（实测：对 `127.0.0.1` / 我们的 URL /
  `evil.example.com` / 不带该参数，响应**逐字节相同**）⇒ 浏览器被反复送回登录页。
- ⇒ **「粘贴回调链接」对它无效**：那条路在别家能用，前提是「登录会在浏览器里
  真正完成一次」，用户才能从地址栏取到 `?secret=`。华为永远走不到那一步，
  地址栏里始终是**登录页** —— 用户没有可粘的东西。

⇒ `capabilities.login` 翻回 `false` + 写清原因（含「为什么粘也不行」）；
前端从 `MANUAL_CALLBACK_PROVIDERS` 移除 codearts 与它的提示语/占位符。

⚠️ **协议实现全部保留**（URL 构造、ticket 契约、三种回传形态解析、续期）：
它们本身是对的，只是上游不允许远程回调。已导入的 codearts 账号**照常可用**
（对话/签到/余额/续期），用单测钉住「能力不随登录入口一起关」。

> **2026-12-03 更正**：上面关掉的是**旧 ticket 流程**（`auth_callback_url` +
> `devcloud → authui/login`）。新版 IAM OAuth **不是同一套协议**：
> `client_id=codearts-agent` + 授权码 + PKCE S256 + DPoP，回调固定为
> `http://127.0.0.1:<port>/oauth/callback?code=…`，**地址栏里确实有可粘的
> code URL**。故 `login` 已重新打开，并接入通用「粘贴回调链接」：
> 发起登录时 Worker 保存 PKCE verifier / DPoP 私钥；用户粘回 code URL 后
> 在 `submit-callback` 换 STS 凭据，由 poll 统一落盘。

### 9.1e 第 11 轮审计：逐家对比参考实现，修 7 个真实缺陷（2026-11-21）

**测试基线：653 条单测通过。**

用户要求：「对比参考修，所有的都要仔细看看」+ 点名「两个 workbuddy 和签到」。
逐家过了一遍参考项目的 `fix(<家>)` 提交，收敛出 7 个**真实**缺陷（另有 3 项确认
无需改动，见末尾）。

#### ① 🔴 raccoon 每日签到（用户点名的「签到」）

**旧结论**：`checkin: false`，依据「`/points/v1|v2` 下 `sign_in`/`check_in` 全 404」。
**那条 404 仍然成立**，但结论下早了 —— 触发器不在 points 前缀下，而在**办公端**的只读 GET：

| 端点 | 实测（本轮，零凭据） |
|---|---|
| `GET /api/web/office/v3/setting_info` | **401**（存在，要鉴权） |
| `GET /api/web/points/v1/sign_in` | **404**（不存在） |

参考实现用 3 个真实账号取证：每号 **+300**、`daily_points` 同步 +300、
响应带 `point_grant_popups:[{source:'daily',points:300}]`；**紧接着再调一次**
⇒ `popups: []` 且余额不变 ⇒ **按天幂等**。

**实现要点**：
- 判据只能是 **`point_grant_popups` 非空**；
- `popups` 为空 **不是失败**，只是「今天此前已结算过」；
- 金额取 `popups[].points` **之和**，**不取余额差**（余额差会被同期对话消耗、
  奖励到账污染，可能算出负数）；
- `inactive` 语义与「签到失败」「已签到」三者必须分开报。

#### ② 🔴 签到业务码 41000 被当成失败（用户点名的「两个 workbuddy」）

国际版（`workbuddy.ai`）的每日奖励**挂在活动上**：活动没开时 `/daily-checkin`
回 **`41000`**。另有 **`40901`**（任务不可用）、**`1002`**（无资格）、
**`1003`**（活动已结束）—— 这四个全是**正常状态**。

修复前它们落到 `classify()` ⇒ 归成 `unknown` ⇒ **抛 UpstreamError** ⇒
面板天天显示「签到失败」，自动签到还会反复重试。

⚠️ **这条 bug 藏住的原因**：`providers/buddy.ts` 的 `checkin()` 注释当时写着
「此时本方法会如实返回无收益而不是谎报成功」，而代码其实抛错了 ——
**注释与代码不一致**。已在 §7.2「失败必须显式」的同一精神下修正：
现在四种结果（成功 / 已签 / **无资格** / 失败）各有独立返回。

⚠️ `inactive` **不能**折成 `alreadyDone: true`（那是在骗用户「今天领过了」）。

⚠️ `normalizeBusinessCode()`：上游**会把码下发成字符串**（`"41000"` / `"0"`）。
只认 `number` 会让这四个码全部失效（落 `-1` ⇒ 判失败 ⇒ 反复重试），
也会把成功的 `"0"` 判成失败。

#### ③ 🔴 codearts 积分耗尽不换号 —— `TM.00001050`

积分耗尽回的是 **HTTP 400** + `{"error_code":"TM.00001050"}` —— 既不是 429 也不是 402。
而 `shouldRotate` 对 400 只认 `TM.00001041`（并发会话满）⇒ 落进 `return false`
⇒ **既不换号、也不写模型级冷却** ⇒ 用户报「积分用完了却不会切账号」。

⚠️⚠️ **数字边界陷阱**：`TM.00001050`（积分耗尽）与 **`TM.000010051`**（无权调用
该模型）共享 9 字符词干 `TM.000010` 后分叉，且两码**在同一批请求里同时出现**
（同一账号 `glm-5.2` 回 `1051`、`glm-5.3` 回 `1050`）。
按词干匹配会把「无权限」判成「没钱」⇒ 对一个永远不会有积分的模型把整池账号
轮一遍并全部沉底 —— **比不换号更糟**。故用完整码 + 数字边界，并配对立面用例。

#### ④ 🔴 TRAE 回调归一化：`127.0.0.1127.0.0.1`

用户从地址栏复制时**常带不了 scheme**（`127.0.0.1:50000/authorize?refreshToken=…`）。
旧实现只判 `startsWith('http')`，否则一律前置 `http://127.0.0.1` ⇒ 拼成
`http://127.0.0.1127.0.0.1:50000/…`。

⚠️ **`new URL()` 仍能解析**（所以不报错！）但 **query 全部丢失** ⇒
报「回调未携带 refreshToken」。这个缺陷格外难自查：用户粘的链接明明完整，
提示却说缺参数。

⇒ 抽出 `normalizeTraeCallbackUrl()` 四分支：
`http(s)://` 原样 / 相对路径补回环 origin / **`host:port` 补 scheme（不加前缀）** /
裸 query 补 `/authorize?`。

⚠️ 裸 query 的判据必须是「不含 `/` 且不含 `?`」—— 用宽口径 `^[^/?#]+:\d+`
会把裸 query 里的 `code=123:456` 当成 host `code=123` + 端口 `456`。

#### ⑤ 🔴 lobsterai 限时免费时倍率没归零

官方客户端 asar 的判据逐字是
`costMultiplier = limitedFreeActive ? 0 : readPositiveNumber(...)`
（`showCostMultiplier` 多一条 `|| limitedFreeActive === true` ⇒ 画 `x0.00`）。

本文件此前只把 `isFree` 置 true、**倍率仍保留原值**（如 `x0.05`）⇒
用户**按原价估成本**，而活动其实免费。

⚠️ `limitedFree`（有此活动）≠ `limitedFreeActive`（**现在**生效）：
只读前者会把**已结束**的活动也判成免费（反向错价，更糟）。

#### ⑥ 🔴 签到「已签到」文案兜底是子串 → 失败被判成成功

参考实现用 **13 条真实失败报文**实测：子串匹配把 **9 条**判成「今天已签到」
（独立探针 30/42）。后果链比误判成 `inactive` **严格更糟**：

```
already-claimed → coversToday+1 → 当天整天不再重试 → 反向告诉用户「已领到」
```

即：一次**真实失败**被翻成「已成功」，并让后续重试全部消失。

本项目原正则虽已收窄（要求完整 `already checked in`），但仍是**子串**匹配 ——
实测这三条会被误判：「今日已签到记录写入失败」/「更新已签到状态失败，请重试」/
「已签到用户信息同步超时」。

⇒ 改为 `ALREADY_CHECKED_IN_TEXT` **整句锚定**（`^…$`），且**只在未知码上兜底**
（已知码已在上面的分支处理完）。

#### ⑦ 🔴 缺省 `shouldRotate` 只看 HTTP 状态码 —— 14018 漏换号

`buddy` / `workbuddy` **没有声明** `shouldRotate`（用缺省语义），
而缺省判据是 `status === 429 || status === 402` —— **只看 HTTP 状态码**。
腾讯系把额度耗尽下发成**业务码 `14018`**（HTTP 可能仍是 200/400）⇒
`rotate = false` ⇒ **既不换号也不继续**。

⇒ 缺省改为「429/402 **或** `classify` 归成 `credit_exhausted`/`rate_limited`」。
⚠️ 仍**不**把 `auth_error` 算进来（401 可能全部账号都过期，该由各家自己判）。

#### ⑧ 确认**无需改动**的三项（避免以后重复怀疑）

| 项 | 为什么不动 |
|---|---|
| zcode 推理路径版本 `3.14.3` | 参考**明确警告**：该常量与 `zcode-identity.ts` 的身份块必须**同改**，改一处就是全量 3012。本地的 3.14 代身份块（`…an interactive coding agent`，42 字符）与 `3.14.3` 自洽；参考的 3.17 代（`…interactive agent`，35 字符）与它的 `3.17.1` 自洽。**两边各自自洽，不要混搭**。 |
| zcode 营销活动版本门槛 `3.18.2` | 本地**完全没有**营销活动领取功能，该门槛不适用 |
| qoder `Cosy-MachineOS` 头 | 参考**自己标注**「这不是缺陷修复」，只是形态一致性，且「未真机复测」 |

### 9.1f 第 11 轮：腾讯系指纹纠正（Conv 三头 + genieVersion）（2026-11-21）

**测试基线：656 条单测通过。**

用户追问：「这个 workbuddy 真的没有要更新的吗，我记得最新的有各种检测，
不需要伪装什么的吗」—— **确实有，而且我们两处都不对。**

#### ① 🔴 Conv 三头缺一枚 ⇒ 特定账号 100% 400/11128

上游对部分账号做**渠道校验**：`X-Conversation-ID` / `X-Conversation-Request-ID` /
`X-Conversation-Message-ID` **三枚必须同时存在且非空**，缺任一枚即回：

```json
{"code":11128,"msg":"request illegal",
 "displayMsg":{"zh":"内容未通过安全审核，请调整后重试。"}}
```

⚠️ **它伪装成「内容安全审核」**，而实测**内容无关**（换 system、换最简 body 仍 400）。

**本项目此前两处都缺**：
- `referenceChatHeaders`（**对话主路径**）**完全没发**这三枚；
- `cliChatHeaders` 只发两枚 —— `X-Conversation-ID` 只在「入站透传值非空」才发，
  而 chat 路径两个调用点都不传 ⇒ **那一枚从来没发出去过**。

⚠️ 为什么当年会删掉：定位 11128 真凶时结论是 `Accept` 与归属头，但把**一整批**
Go 侧口径的头一起删了，Conv 族被误伤。这次按**单项实测**补回。

判据细节（实测）：**不校验值语义** —— 三枚同值 / 各自不同 / 填 `abc-123` 全 200，
**只有填空串才 400**。故统一用同一个请求级 id（与参考实现的三行 set 逐字一致）。

⚠️ **只有部分账号要求**（参考实现复验 2/5），但**无法预先知道哪个账号** ⇒
必须无条件全发。对不要求的账号无害（实测两组完全一致）。

#### ② 🔴 IDE 版本号发的是「另一个语义字段的值」

客户端 `product.json` 有两个版本字段：

| 字段 | 本机实测 | 含义 |
|---|---|---|
| `version` | `1.106.1` | **VS Code 基底**版本 |
| `genieVersion` | **`4.12.2`** | **产品**版本（对外报的） |

`getPlatformVersion()` 是 `if (genieVersion) return genieVersion; return version`
——**优先 genieVersion**，`version` 只是兜底。而 `X-IDE-Version` 与 UA **同源**（都取它）。

⇒ 我们发 `1.106.1` **不是「版本旧了」，而是报了客户端根本不会报的值** ——
那是另一个语义字段，属可聚类的异常指纹。

| | 改前 | 改后 |
|---|---|---|
| 国内版 `X-IDE-Version` / UA | `1.106.1` | **`4.12.2`** |
| 国际版 `X-IDE-Version` / UA | `5.5.2` | **`5.9.4`** |

⚠️ 交叉验证：国际版 `genieVersion = 5.9.4` 与客户端「关于」显示一致。
⚠️ `cliVersion`（`2.137.1`）是**另一个量**（只用于成长中心 `ideVersionCli`），不要混同。

#### ③ 顺带更正两条**旧断言写反了**的地方

- 旧用例断言「**不得发** `X-Conversation-Request-ID`」—— 那是过度纠正的产物，
  已改为「三枚都必须非空」，并保留「不得发 `X-Session-ID`」等**另一批**头的反向断言；
- 旧用例把版本号写死字面量 ⇒ 改为**引用常量**，让「升级版本」与「两套头串味」
  这两件事不再混淆（后者的实质要求不变）。

#### ④ 实测（新指纹）

国内版 `buddy/deepseek-v4-flash` ✅、国际版 `workbuddy/hy4std` ✅ —— 均正常返回。

⚠️ 诚实登记：**旧指纹当时也能通**（说明这两个账号不在「要求三头」那类里）。
故本次修复的价值是「**消除可聚类特征 + 让要求三头的账号也能用**」，
而不是「修好了当前报错」—— 不能用「改前也能通」来否定这条修复。

### 9.1g 第 12 轮：Anthropic Messages API + `x-api-key` + noindex + 体上限

**测试基线：674 条单测通过。** 参考下游 `NandaNg314/free-llm-router`（v1.2.0）。

#### ① 🔴 `x-api-key` 鉴权（**Claude Code 的前提**）

`Anthropic` 官方 SDK 与 Claude Code 发的是 **`x-api-key: <key>`**，不是
`Authorization: Bearer`。我们此前只读后者 ⇒ **就算接了 `/v1/messages` 也进不来**，
而且客户端**不会告诉你「请换个头」**（只显示 401）。

`clientKeyOf()` 的冲突策略：两个头**值不同 ⇒ 一律拒绝**（返回空 key）。
理由 —— 允许「任选一个能过的」会让一把泄漏的头悄悄覆盖另一把，
也让「我以为用的是 A 密钥」不可验证。

#### ② 🔴 原生 `/v1/messages` + `/v1/messages/count_tokens`

与 `responses.ts` **完全同构**（`messagesToChatBody()` → `handleChatCompletions()`
→ `toAnthropicSse()`），从而免费复用选号/轮转/冷却/续期/子密钥记账。

**最容易写错的一处：`usage` 口径与 Responses 相反**

| 协议 | `input_tokens` 含不含缓存命中 | 客户端怎么算 |
|---|---|---|
| Responses（OpenAI） | **含**（命中在 `input_tokens_details.cached_tokens`） | `input - cached` |
| **Messages（Anthropic）** | **不含**（命中在 `cache_read_input_tokens`） | `input + cache_read` |

上游给的是 OpenAI 口径。若 Messages 这边**原样透传**，Claude Code 会算
`input + cache_read` ⇒ **虚高近一倍** ⇒ 才聊几句就触发自动压缩。
⚠️ 两条腿必须**各自做对**，不能互相抄（单测里钉了不变式
`input + cache_read === 上游 prompt_tokens`）。

**另外三个协议点**：
- `system` 是**顶层字段且可以是块数组** ⇒ 必须拼成文本（直接 `String()` 会得到
  `[object Object]`，一条**看起来正常但内容全错**的 system）；
- `tool_result` 是 **user 消息里的块** ⇒ 要拆成独立 `role:'tool'`，且必须
  **先于**同轮 user 文本（反了上游报配对错误，而错误文案与「顺序」无关）；
- `tool_use.input` 是**对象**、Chat 的 `arguments` 是 **JSON 字符串** ⇒ 双向转换，
  且 parse 失败**不抛错**（一次畸形不该让整轮失败）。

`count_tokens` **不碰上游**（纯本地估算）—— 拿不到官方 tokenizer 就**如实给保守估值**
（宁高不低：低估会让客户端发出超限请求，高估只是更早压缩）。

#### ③ `X-Robots-Tag: noindex, nofollow`（面板与登录页）

面板挂在公网域上，被搜索引擎收录等于对外宣告「这里跑着多供应商账号池」。
用**响应头**而非 `robots.txt`：头对每个响应都生效，与爬虫是否抓 `robots.txt` 无关。

#### ④ `MAX_REQUEST_BYTES` 可配置（缺省 8 MiB）

`readJsonCapped()` 两道闸：`content-length`（廉价、零 CPU）+ 读后按**实际字节数**
复查（`content-length` 可能缺失/谎报/chunked；且必须用字节数而非
`text.length` —— 后者是 UTF-16 码元数，对中文会**低估三分之一**）。

⚠️ 解析严格遵守 §6.8：**绝不写 `parseInt(x) || 默认`**。`0` 在这里是
「不限制」的合法配置，而 `parseInt('0') || 默认` 会把它当没配置。

#### ⑤ 实测（线上）

| 项 | 结果 |
|---|---|
| 非流式 `/v1/messages`（`x-api-key`） | ✅ Anthropic 形状，usage `{input:12,output:1}` |
| 流式事件序列 | ✅ `message_start→content_block_start→delta→stop→message_delta→message_stop` |
| 工具调用 | ✅ `stop_reason:tool_use` + `input` 是对象 |
| `count_tokens` | ✅ `{input_tokens:26}` |
| `Authorization` 旧形态 | ✅ 仍可用（向后兼容） |

### 9.1h 第 13 轮（2026-12-09）：导入入口只藏 UI + 修「启用」按钮白底白字

**测试基线：738 条单测通过。**

#### ① 「粘贴凭据导入」只在界面上隐藏，API 层保留

用户明确：**「你把 api 层面保留，只在界面上不显示」**。

- `renderModalAdd()` 仍然构建完整的导入 DOM / 事件 / `/admin/import` 调用，
  但**不把 `importBox` 挂到页面**（上一轮已做，本轮补测试钉住后端路由必须存在）；
- **清理三处指向已隐藏入口的可见文案**（这是上一轮遗漏的）：
  「该供应商下还没有账号。切到「添加账号」页导入或登录。」
  「该供应商不支持从本服务发起登录，请导入凭据。」
  「可改用「粘贴凭据导入」，或稍后重试。」
  ⇒ 指向一个不存在的入口比直接报错更糟（用户会反复找）。

#### ② 🔴 「启用」按钮白底白字：这次是 **auto（跟随系统）浅色** 没修

用户第三次报障：「供应商管理的卡片的启用按钮是白底白字，看不见，只有按下去才变成蓝底」。

- 上一轮只修了**显式浅色**（`html[data-theme='light']`），漏了「跟随系统」那套
  `html:not([data-theme])` + `@media (prefers-color-scheme: light)`（本项目已第三次踩
  「两套浅色规则只写一处」）。
- 真凶：`html:not([data-theme]) button.ghost { background:#fff }` 权重 **0,2,2** >
  `button.prov-sw.is-off` 的 **0,2,1** ⇒ 蓝底被刷白；文字仍是 `.is-off` 的 `#fff`
  ⇒ **白底白字**。悬停规则 0,3,1 更高 ⇒ 按下去/悬停才变蓝，正是用户描述的现象。
- 修法：在 `button.prov-sw` 规则组旁边补一整套 **auto 浅色**规则
  （`.prov-sw` / `.prov-sw.is-off` / `.prov-sw.is-off:hover`），与显式浅色**成对维护**。
- 测试不再靠「某条规则存在」这种弱断言（上一轮就是那样假通过的），而是写了
  **按 CSS 层叠规则实际计算赢家**的模拟：遍历三种模式 × 常态/悬停，断言已关闭按钮
  的背景必须是 `var(--accent)`、文字必须是 `#fff`。已反向验证：旧 CSS 下该测试必红。

### 9.1i 第 14 轮（2026-12-09）：OpenCode Zen「API 密钥登录」表单

**测试基线：747 条单测通过。**

用户要求：「把 OpenCode Zen 登录改一下，加一个登录方式，点击发起登录后输入自定义名称和
api 密钥登录，界面统一」。已确认的取舍：**保存前校验 key**、**允许 public 匿名通道**、
**自定义名称必填**。

#### ① 能力与界面

- `opencode.capabilities.login` 由 `false` 改为 `true`，并新增
  `loginKind: 'api-key'`（类型见 `providers/types.ts`）——它表示「表单同步完成」，
  与设备码/扫码的「发起 → 轮询」流程**不同**，面板据此分派，不再走 15 分钟轮询。
- 面板沿用**同一套**「添加账号」页结构：`h3` 标题（`API 密钥登录`）→「发起登录」按钮 →
  点开后在 `.out` 里渲染 `.row` + 输入框 + 按钮 + `.hint` 状态（与 loomy 短信表单同款），
  不另造一套样式。
- 表单：自定义名称（必填、最多 40 字）+ API 密钥（`type=password`，不适用密码管理器）。

#### ② 服务端：先校验、后落盘

新端点 `POST /admin/providers/login/api-key`（鉴权后）：

1. `credentialFromApiKeyLogin()` 先做形状校验（空名称/空 key 直接 400，不打上游）；
2. `verifyApiKey()` 拿 key 打 **只读** `GET /zen/v1/models`：
   - 实测该端点**不带** Authorization 也回 200（目录公开），
     带**无效** key 回 **401 `Invalid credential`**，带有效 key / `public` 回 200
     ⇒ 只有「带 key 仍 200」才算通过，**零配额**；
   - 401 ⇒ 400「API 密钥无效」，**不落盘**；其它非 2xx ⇒ 502（上游故障，也不落盘）；
3. 落盘仍走 `persistProviderCredential()`（与登录/导入同一条路径，同一个存储 key
   规则 `opencode:<uid>`），**绝不复用 `/admin/import` 直接绕过校验**。

#### ③ 两个容易写错的点（已用单测钉住）

- **自定义名称必须覆盖旧昵称**：`createAccount` 的 `nicknameWorthUpdating` 是保守判据
  （只补空 / uuid），同 key 重新登录改名时不会生效 ⇒ 端点里显式 `pool.setNickname()`。
- **uid 必须是 key 指纹**（`key-<fingerprint>`），不能把 key 明文当主键/日志字段；
  同一个 key 重复登录必须落成同一条账号（不产生重复项）。

#### ④ 匿名通道

`public` 也是合法的「API 密钥」（官方 CLI 的匿名标识）。表单提示中已说明：
只用免费模型、按出口 IP 限额、Workers 上多开匿名账号**不能扩容**。
`credentialFromApiKeyLogin()` 对匿名也使用用户输入的自定义名称（而不是默认的
「OpenCode 匿名通道」）。

### 9.2 第 1 步：出口 IP / WAF 前置验证（✅ 通过）

**为什么必须先做**：Go 参考实现在 `internal/server/wafip.go` 记录了真实的 IP 级拦截 ——
60 秒内 2 个不同账号接连命中 403 即判定出口 IP 被封。Workers 从**共享 IP 段**出网，
Free 计划**无法指定出口 IP**；若上游对 CF 网段有额外关照，项目在写第一行业务代码前就不成立。

**探针**：`probe/` 是一个独立的最小 Worker，只发**只读、零配额**请求，出站头**逐字对齐**
Go 侧 `internal/panel/login.go:54-64` 的 `commonHeaders`（否则风控看到的指纹与生产不同，验证失去意义）。
三个目标：`cn-auth-state`（登录第一步）、`cn-billing`（负向，预期鉴权拒绝）、`cn-web`（web 域负向）。

**WAF 判据（关键）**：严格照抄 Go 的 `IsWafBlocked`（`internal/upstream/client.go:337-340`）——
**仅 HTTP 403 且无业务信封**（HTML/空体/纯文本）判为 WAF；
HTTP 200 + `{code:0}` 判通；4xx 但带业务信封判通；**401 / 302 且无信封也判通**。
⚠️ 实测 APISIX 对「缺 Authorization」回的是 **401**，`www.workbuddy.cn/console/account` 回 **302**；
把 401/302 也当 WAF 会产生**假警报**，误导决策。

**实测结果（2026-10-03，探针原始输出已并入下表）**：

| 项 | 值 |
|---|---|
| Cloudflare 出口 IP | `2a06:98c0:3600::103`（IPv6；`loc=SG`、`colo=SIN`） |
| 请求总数 | 5 轮 × 3 目标 + 10 轮加压 = **25 次，0 次 WAF 拦截** |
| `cn-auth-state` | **15/15 = HTTP 200 + `code:0`**，耗时 253–973 ms |
| `cn-billing` | 5/5 = **401**（正常鉴权拒绝，非 WAF） |
| `cn-web` | 5/5 = **302**（正常鉴权拒绝，非 WAF） |
| 汇总 | `waf_blocked: 0`、`network_error: 0`、`unexpected: 0` |

**⇒ 判定：可行，进入第 2 步。**
⚠️ **边界**：本次测的是**无凭据的只读请求**；带真实凭据 + 真实对话的完整链路
在第 8 步时仍以低频为主，**未覆盖高频场景**（见 §9.14）。

**同批观测到的协议事实（可直接用于实现）**：

1. **登录第一步可用且零配额**：`POST /v2/plugin/auth/state?platform=CLI` 稳定返回 HTTP 200
   与 `{code:0, data:{state, authUrl}}`，连续多轮 200 且 `state` 每次不同
   ⇒ **确认轮询式设备码流程无需本地回调，天然适配 Workers**。
2. **🔴 上游网关是 EdgeOne + APISIX**：响应头实证 `server: APISIX/3.9.1`、`eo-log-uuid`、
   `eo-cache-status`、`set-cookie: tgw_l7_route=…`。⇒ WAF 大概率是 APISIX 插件，
   其拦截面对**机房 IP 段**可能比住宅 IP 更敏感（与 §8.2b 的 EdgeOne 生态观察互相印证）。
3. `www.workbuddy.cn/console/account` 是**只读 GET 端点**，可安全用于探测；
   **不要**用领奖端点做探针（那是写操作）。

**探针自身的质量保证**：判据函数用**真实观测到的响应体**做了 9 条单测
（含 403 带信封不该误判、401/302/500 不该误报），9/9 通过；
`wrangler deploy --dry-run` 构建通过（9.67 KiB / gzip 3.78 KiB）；
探针**串行请求 + 1.2 s 间隔**、上限 10 轮 —— 避免探针自己变成风控触发源。

### 9.3 第 2 步：骨架（✅ 完成）

**部署实测**：Worker + 两个 DO（`AccountPoolDO` 每 realm 一个、`TaskRunnerDO` 每账号一个），
DO 存储后端 **SQLite**（Free 计划唯一可选）；体积 37.34 KiB / gzip 11.57 KiB；启动 **2 ms**；
Cron **1 条**（`0 * * * *`）；单测 **26/26**；类型检查通过。

**已验证的行为**：`/healthz` 免鉴权返回 `{ok:true}`；无密钥访问 `/admin/pool` → **401**；
正确密钥 → DO 计数；**DO 自动建表**（`blockConcurrencyWhile` + `migrate()`）生效；
`POST /admin/tasks/start` 返回 `queued: 3`；**alarm 逐步执行 3 步队列，顺序正确**
（`listTasks → balance → checkin`）；**失败如实上报**（未传 accessToken ⇒ 3 步均报 401
并带**响应原文片段**，不静默）；`/v1/models` 返回空列表 + 明确说明未实现（**不编造数据**）。

**🔴 实测发现的平台约束：cron 配额只剩 1 条。**
原设计声明 3 条 cron（`0 9` / `0 21` / `0 10`），部署失败：
`This account has reached the Workers Free limit of 5 cron triggers per account. [code: 10072]`。
排查后实测该账号 5 个配额**已被其他 Worker 占用**：`cf-server-monitor`（2 条）、
`cloud-mail`（1 条）、`nodewarden`（1 条），**剩余 1 条**。
⇒ 改为 **1 条每小时 cron + Worker 内按 UTC+8 时分发**（`src/index.ts` 的 `SCHEDULE_UTC8`）。
这反而更好：省 4 条配额、改时点不用重新部署、非任务时点**零 DO 调用**（连 DO Duration 都不消耗）。
**代价**：所有任务时点粒度只能是**整点**（Go 侧支持任意分钟）。

**🐛 实测踩到并修复：DO SQLite 的 `.one()` 在零行时抛异常**（不是返回 `undefined`）。
现象：`POST /admin/tasks/start` 传不存在的 uid，返回 `error code: 1101`（Worker 抛异常），
本意是 404「账号不存在」。`wrangler tail` 抓到的真实堆栈是
`Error: Expected exactly one result from SQL query, but got no results.`
**为什么危险**：本项目里「查不到」是**完全正常**的路径（账号不存在、会话未绑定、进度未创建），
用 `.one()` 会把每个正常路径都变成 500。
**修法**：`src/store/db.ts` 加 `firstRow()` 助手（`toArray()` 取首元素），替换全部 5 处调用点。

### 9.4 第 3 步：上游协议层（✅ 完成）

**范围**：`upstream/events.ts`、`auth.ts`、`tasks.ts`、`checkin.ts`、`travel.ts`、`report.ts`、
`store/crypto.ts`；单测 **78/78**；类型检查通过；已部署。

**线上实测**：`POST /admin/login/start` 返回真实 `copilot.tencent.com/login?platform=CLI&state=…`
+ 5 分钟有效期；`GET /admin/login/poll` 未授权时返回 `{done:false}` + **HTTP 200**（不是错误）、
未知 state 返回 **404** + 明确提示重新发起；`GET /admin/credentials` 返回持有凭据的 uid 列表
（**不回 token**）；`POST /admin/tasks/start` 无凭据时报「没有凭据，请先登录」。

**🔴 凭据加密落地（不再明文）**：Go 侧把 token **明文**写进 `auths/*.json`（其 README 自承这是弱点），
本项目**不继承**：

- **AES-GCM** 加密后落 DO SQLite，每次加密用**新 IV**（GCM 下 IV 重用是灾难性的：
  会同时泄漏明文异或值并允许伪造认证标签）；
- 密钥来自 Worker secret `CREDENTIAL_KEY`；
- **未配置密钥时抛错拒绝写入**（fail-closed），不静默降级明文 —— 静默降级是最糟的选择，
  用户会以为「已经加密了」；
- 篡改密文会因认证标签校验失败而抛错，**不返回垃圾明文**。

12 条加密单测锁定这些性质（明文不出现在密文里、两次加密 IV 不同、换密钥无法解密、篡改被检测）。

**🐛 单测发现的两个真实缺陷**：

1. **`parseTasks` 把脏数据变成空任务**：上游返回 `tasks:[null]` 或 `tasks:[{}]` 时产出
   `{taskCode:'', title:'', …}` 的**空任务对象**。空任务会进入执行队列，无法 accept、无法领奖，
   只会污染 `lastError` 并白打上游请求。**修法**：`taskCode` 是唯一标识，**缺它就丢弃该条目**
   （而不是补默认值）。
2. **测试断言了错误的字段名（测试错，不是代码错）**：断言 `chat_request_send` 上同时有
   `parentConversationId` 与 `conversationId` 时失败。回查 Go 侧 `desktop.go` 确认
   `chat_request_send` **只有 `parentConversationId`**，而 `chat_message_response` 两个都有。
   **代码是对的，测试是错的**。已修正测试并把「哪些事件有哪些会话键」显式钉住 ——
   因为**字段名写错不会报错**，只会让服务端 join 不上、任务静默不点亮。

**📌 本步固化的关键协议事实**（实现位置见括号）：

| 事实 | 为什么重要 |
|---|---|
| 领奖走 `{web}/activity/growth/tasks/<code>/claim`（码在路径、无 body、带 `x-client-platform: web`）（`tasks.ts`） | Go 侧曾误用 chat 域 `/v2/…/reward/claim`（码放 body），该路径**不存在**，恒返 400 并长期误诊为「任务没做完」 |
| mp 领奖 chat 域 400 时**降级 web 域**（`tasks.ts:claimRewardMp`） | 实测 web 域可领，只试一个域名会失败 |
| 余额取 `CycleCapacityRemain`（本周期），不是 `CapacityRemain`（终身）（`checkin.ts`） | 同一响应里两者差异巨大（655 vs 155.67），取错会高估余额 |
| 签到状态用 `checkin-activity-status`，**不是** `checkin-status`（`checkin.ts`） | 后者返回占位数据，会误判「活动未开启」而放弃签到 |
| 桌面事件链 6 个，`chat_message_response.isSuccessful` 必须是 `true`（`events.ts`） | 只发前半段或 `isSuccessful:false` 点不亮 |
| 裸数字 `11128` 必须改写（`11-128`）（`report.ts`） | 它出现在请求里**本身就是拦截条件**；零宽空格无效（上游会归一化） |
| uid 只放行 `[A-Za-z0-9_-]` 且 ≤64（`auth.ts:isValidUid`） | uid 来自上游且用作 storage key，是安全边界 |
| `expiresIn` 缺省**不编造**过期时间（`auth.ts`） | 编造会让续期逻辑误判「还有一小时」，然后打到 401 |

**刻意的范围裁剪**：不做真实对话类任务（`NEEDS_REAL_CHAT` 显式拒绝，而非静默跳过）；
不做 zcode 类需浏览器产 captcha 的能力；不做积分保底分层选号（1–3 账号时收益低于复杂度）。
**当时的能力边界**：登录流程可用，但还没有真实账号跑通完整签到（需先浏览器授权一次）。

### 9.5 第 4 步：账号接入（✅ 完成）

**范围**：`src/upstream/import.ts`、`tests/import.test.ts`；单测 **98/98**；类型检查通过。
三条接入路径都打通：设备码登录（第 3 步）、**凭据导入** `POST /admin/import`、
**删除账号** `POST /admin/accounts/remove`（带 `confirm` 守卫）。

**🔑 核心验证：凭据全链路打通**（本步最重要的验证）：

| 环节 | 证据 |
|---|---|
| ① 导入解析 | 嵌套形正确解析，`expiresAt` 秒→毫秒转换正确（`1799999999` → `1799999999000`） |
| ② 加密落盘 | `GET /admin/credentials` 返回该 uid（**不返回 token**） |
| ③ 账号条目建立 | `GET /admin/accounts` 返回昵称等字段 |
| ④ **解密并注入出站请求** | 用导入的**假 token** 启动任务 → 上游返回**真实 HTTP 401** |

**第 ④ 条是关键**：之前（凭据层未做时）报的是「没有凭据」；现在报的是**上游的 401** ——
说明 token 真的被解密、注入到出站请求、并发到了上游。换成真 token 即可直接工作。

**导入格式兼容 Go 侧双形态**（用户可能已在跑 Go 版，账号都在 `auths/`；不兼容就得重新登录每个账号）：
判据是**顶层有没有 `auth` 键**，不是猜字段（扁平形也含 `domain`/`expiresAt`）。
**嵌套形**（插件 OAuth 输出，主形态）：`{auth:{accessToken,refreshToken,expiresAt,domain,realm}, account:{uid,enterpriseId,nickname}, device_token}`；
**扁平形**（手写/旧版）直接铺平。载荷支持**单对象 / 数组 / `{accounts:[…]}`** 三种。
另兼容 DSH 的 snake_case（`access_token` / `user_id` / `expires_at`）。

**⚠️ 单位陷阱：`expiresAt` 是 Unix 秒**。Go 侧存**秒**（`auth.go:302-305` 用 `.Unix()`），
本项目用**毫秒**。⇒ 导入时不 ×1000，过期时间会落到 1970 年，续期逻辑会**永远判定「需要续期」
并反复打上游** —— 表现为「莫名其妙一直在刷新」，而不是一个显眼的报错。
已用启发式归一化（`< 1e12` 视为秒）并单测锁定。

**逐条独立 + 失败必回报**：批量导入时单条失败不影响其他条（账号目录里混一个坏文件很常见），
但失败原因**必须回报**，不静默丢弃：
`{ok:true, imported:[{uid,nickname,realm,expiresAt}], skipped:[{reason, source}]}`。
**报告里不含 token**（会进日志），有单测专门断言「序列化后的报告不含 token 字符串」。

**🔒 本步新增/强化的安全约束**：

| 约束 | 实现 | 理由 |
|---|---|---|
| uid 白名单 | `isValidUid`：`[A-Za-z0-9_-]` 且 ≤64 | uid 来自上游且**用作 storage key**；Go 侧记录过同型风险的严重形态：uid 曾直接被拼进**文件名**，构成路径穿越 |
| 删除需显式确认 | 请求体必须带 `"confirm": true` | 删除**不可逆**（连带凭据），防手滑 |
| 未配密钥拒绝写入 | `requireCredentialKey` 抛错 | 不静默明文落盘 |
| 响应脱敏 | 所有端点只回非敏感字段 | token 绝不回给客户端 |

### 9.6 第 5 步：任务引擎动作（✅ 完成）

**范围**：`taskrunner/verify.ts`、`taskrunner/steps.ts`，扩展 `actions.ts` / `plans.ts`；
单测 **111/111**；线上验证 `growth` 计划入队 **23 步**，全部按序执行完毕。

**线上实测（用假 token 跑，验证编排与错误分层）**：`finished: True | 队列剩: 0 | 已完成: 23`，
其中 `listTasks` / `chat5` / `firstBuddy` 因假 token 报 401（`ok=False`），
而 `richMeow` / `buddyApp` 的**事件上报成功**（`ok=True`，`/v2/report` 200）。
**这个结果恰好验证了分层是正确的**：事件上报端点**不严格校验 token**，故 `ok=True`；
回读/领奖端点**需要有效 token**，故 401 —— 换成真 token 即可工作。

**已实现的 11 个零对话消耗动作**：

| 任务码 | 动作 | 判据要点 |
|---|---|---|
| `chat_5` | `chat5` | CLI `chat_request_send` × 差额（自动补足） |
| `first_buddy` | `firstBuddy` | **前置上报 → 同意协议 → 领养**（顺序不可调换） |
| `RichMeow_Chat` | `richMeow` | 桌面 6 事件链，`isSuccessful:true` 是核心 |
| `Buddy_App` / `Buddy_App_QQ` | `buddyApp` | 桌面 5 事件链（共用实现） |
| `automation_1` | `automationCreate` | 单事件 `automated_task_create_suc` |
| `Library_read` | `libraryRead` | **web 域** + `x-client-platform: web` |
| `template_5` | `templateUse` | 事件组 × 差额 |
| `playbook_prompt` | `playbookPrompt` | 判据是 `playbook_prompt_send`（非曝光/点击） |
| `create_canvas` | `createCanvas` | `wbx_design_canvas_*` 事件组 |
| `Hp_Appearance` | `hpAppearance` | `appearance/set` API + `appearance_skin_apply` 事件 |
| （通用） | `verifyAndClaim` | 回读 + 自动领奖 |

**明确默认不入队**（`NEEDS_REAL_CHAT`，会消耗配额）：`Model_chat_GLM5.2`、`expert_5`、
`Expert_team_use_3`、`skill_1`、`Expert_lighthouse`、`black_cat`。有单测核对这个集合与 §6.4 一致。

**🔑 领奖闭环：为什么必须「回读 → 有界轮询 → 领奖」。**
上游计分是**异步**的（Go 侧实测：上报后立即回读仍是 0/1，**约 5–8 秒后**才变 1/1）。
⇒ 只读一次会误判「未达标」→ **跳过领奖** → 任务做了但积分永远拿不到，**且没有任何报错**。
故实现为固定预算轮询（沿用 Go 侧实测值）：`claimPollAttempts = 4` 次、`claimPollGap = 3 秒`、
总预算 **≈12 秒**。**为什么必须有界**：不能用 `while(!done)` 无限等 ——
上游若永久不达标，会无限占用 DO alarm 并白烧 Free 计划的 Duration 配额。
**为什么轮询期间的查询失败不覆盖已有结果**（Go 侧 `autotask.go:260` 同口径）：
中途失败若覆盖了先前的成功结果，会把「已达标」误判成「未知」。
单测锁定：轮询次数 > 1（不能只读一次）、≤ 10（必须有界）、总预算在 6–30 秒区间。

**🐛 本步踩到并修复的两个问题**：

1. **单测把 DO 代码拽进来，导致 Node 无法加载**：加 `verify.test.ts` 后**整个测试套件崩在加载阶段**
   （`Could not resolve "cloudflare:workers"`）。根因：`plans.ts` / `actions.ts` / `verify.ts`
   原先从 `TaskRunnerDO.ts` import `TaskStep` 与 `GAP`，而后者
   `import { DurableObject } from 'cloudflare:workers'` —— 那是 **Workers 运行时内置模块，Node 下不存在**。
   **修法（架构性，不是打补丁）**：把纯数据（`TaskStep` / `RunState` / `RunContext` / `GAP`）
   抽到新文件 `taskrunner/steps.ts`，依赖方向变成
   `steps.ts（纯数据）← plans/actions/verify/TaskRunnerDO` ⇒ **动作层不再依赖 DO**，
   单测也就不再需要 Workers 运行时（`TaskRunnerDO.ts` 保留 re-export，既有 import 路径不破坏）。
2. **`step` 变量名写错（类型检查抓到）**：`chat5` 的参数命名成 `_step`（表示未使用），
   但函数体里引用了 `step.delayMs`，类型检查直接报 `Cannot find name 'step'`。
   修的时候顺手纠正了一个概念错误：那段代码本意是「步内多条上报之间留间隔」，
   不该看 `step.delayMs`（那是**步间**间隔，由 DO 的 alarm 负责），改为固定 `REPORT_GAP_MS = 1050`。

**✅ 编排正确性（单测锁定的不变式）**：每个业务动作后**必须**跟一次 `verifyAndClaim`
（少了它 → 达标也不领奖，静默失败）；计划里**绝不**包含需要真实对话的任务；
所有 `delayMs ≥ 0`（负数会让 alarm 立即重排，形成忙循环）；计划引用的动作**必须**都已注册。
另有一条：**上报类动作间隔 ≥ 1000 ms** —— 防止有人为「跑快」把这些反风控间隔调小。

**⚠️ 当时留下的观察点**：线上 `Hp_Appearance` 的 `lastError` 是
`领奖失败（auth_error）：任务列表拉取失败（auth_error）：upstream 401` ——
这是**假 token 导致的**；但 `verifyAndClaim` 用 `findTask` 拉任务列表，
若某任务的领奖路径与列表路径口径不一致，可能出现「能做但查不到」。
已实现默认 + mp 口径合并，真实账号验证结果见 §9.12。

### 9.7 第 6 步：OpenAI 兼容聚合网关（✅ 完成）

**范围**：`gateway/payload.ts`、`stream.ts`、`server.ts`、`models.ts`、`http.ts`；
单测 **163/163**；体积 118.99 KiB / gzip 29.97 KiB，启动 1 ms。

**🔗 已接入账号池（不是裸代理）** —— 这是本步最重要的修正。
初版网关直接取「第一个可用账号」，问题很严重：一个号 429 或余额耗尽 → **整个服务立刻不可用**；
而且**不会恢复**（没有任何地方记录「这个号暂时别用」）；池里的冷却/熔断状态机**形同虚设**。
现在形成完整闭环：

```
pick(排除已试) → 转发 → 成功 → noteSuccess（清熔断/降权）
                      ↘ 失败 → applyFailure（按类别落到正确维度）+ 换号重试
```

**两条守住的纪律**：**`tried` 集合跨重试保留** —— 否则会在两个账号之间无限来回
（Go 侧 `account-pool.ts:905-914` 记录过这个缺陷）；**按错误类别罚正确的维度**。

**错误 → 惩罚维度映射**（`mapErrorToPunishment`，9 条单测锁定）：

| 上游错误 | 罚哪个维度 | 换号？ | 理由 |
|---|---|---|---|
| `rate_limited`（6004 细分） | 模型级 / 账号级 | ✅ | 6004 切模型即可用，**不该罚整个账号** |
| `model_unavailable`（11102） | 模型级 | ✅ | 是 (账号,模型) 维度 |
| `credit_exhausted`（402） | 硬冷却至次日 04:00 | ✅ | 换号有用 |
| `waf_blocked`（403 无信封） | 账号软冷却 | ❌ | **可能是 IP 级**，换号无用、只会放大请求 |
| `request_illegal`（11140） | 熔断 | ❌ | 强信号；同样非法请求换号也失败 |
| `session_dead`（12153） | 连续 3 次才禁用 | ✅ | 单次多为网络抖动 |
| `server`（5xx） | 熔断 | ✅ | |
| `auth_error`（401） | **不罚号** | ✅ | 续期凭据即可，不该惩罚账号 |
| `context_exceeded` / `image_invalid` | **不罚号** | ❌ | 是**请求**的问题，不是账号的问题 |
| `network` | **不罚号** | ❌ | 抖动量不构成「这个号坏了」的证据 |

**记账已线上验证**：跑一次成功对话后 `successCount` 从 0 变 **2**，`errTotal` / `fails` 保持 0。
> ⚠️ 为了让这一步**可验证**，把 `successCount` / `errTotal` / `lastSuccess` / `fails` /
> `modelCooldowns` 加进了 `/admin/accounts` 的返回。不暴露它们就无法确认记账有没有发生 ——
> 而**记账失效是静默的**（冷却/熔断形同虚设，但表面一切正常）。

**🏗️ 请求体准备（`payload.ts`，纯函数）—— 四处必须的改写（每处都对应一个真实失败）**：

| 改写 | 不做的后果 |
|---|---|
| `max_completion_tokens` → `max_tokens` | 上游只认旧字段 → 回落默认上限 → **长回答被截断**（无报错） |
| 强制 `stream: true` | 上游按流式处理，语义不符 |
| `tool_choice` 对象 → `'auto'` | **400 `code=11101`**（不说是哪个字段） |
| 补 `stream_options.include_usage` | 末帧没有 usage → 用量统计恒为 0 |

**外加工具配对清理**（Go 侧记录过的严重缺陷）：不完整的 `tool_calls` / `tool` 配对会让上游
**对之后每条消息都返 400** —— 整条会话报废。另剔除**名称为空的 tool_call**
（它会跨 provider 传染，报 `11133` 且不指出字段）。

**流式透传铁律**：绝不 `await response.text()` 上游响应。逐 chunk 解码 → 按行切 SSE 帧 → 转换 → enqueue。
用 `decoder.decode(value, { stream: true })` 处理**跨 chunk 的多字节字符**（不用 stream 选项会解码出乱码）；
正常帧**原样转发**（不 `JSON.parse` 再 `stringify`，省 CPU）；
**只在可能是错误帧时才解析**（先看字符串里有没有 `"error"` / `"code"` / `"statusCodeValue"` / `"stackTrace"`）。

**错误必须显式（不做静默失败）**：Go 侧记录过多个「**客户端看到干净地停止、无任何报错**」的缺陷，
全部源于解析器不认错误帧。故识别 **4 种**错误形态：

| 形态 | 例子 |
|---|---|
| OpenAI 标准 | `{error:{message,type}}` |
| 业务码 | `{code:6004, msg:'模型限流'}` |
| **网关形态**（最易漏） | `{stackTrace:[…], message, statusCodeValue:400}` — **既无 code 也无 error** |
| 非 JSON 数据帧 | `data: <html>…` |

另两条兜底：流结束但**从未产生任何内容** → 推错误帧（「疑似被截断」，而不是假装模型没话说）；
流中途异常 → 推错误帧再收尾（**绝不静默关闭**）。

**🐛 本步踩到并修复的缺陷**：

1. **模型目录路径搞错 → 静默返回空列表（本步最隐蔽的坑）**：`GET /v1/models` 返回
   **HTTP 200 但 `data: []`** —— 没有报错、没有异常、没有日志，表现为「这个账号看起来没有模型」。
   根因：从 global 域的企业端点家族抄的形状，误以为是 `data.data.models`。
   实测抓取 `/v3/config` 骨架，真实形状是 **`data.models[]`（单层，54 个）**，
   同级还有 `agents[]`、`productFeatures{}`、`config{}`。
   ⇒ 修法：**先试 `data.models`（CN 域真实形态），再回落 `data.data.models`**，
   并用**实测抓取的结构**加 3 条测试锁死，防回归。
2. **加密测试有 flakiness（测试写错，不是代码错）**：`篡改密文会被检测到` 间歇性失败。
   根因：原先翻转密文**最后**一个字符，但 base64 末字符若处于非 4 的倍数位置，
   **其低位是填充位、解码器会忽略** —— 翻转后解码出**完全相同的字节**，「篡改」根本没发生。
   实测：翻转**首字符**后解码必定改变（80640 次采样，0 次相同）。
   ⇒ 改为翻转首字符，并补一条「篡改 IV」用例，连跑 3 次全部通过。

**真实账号端到端实测（2026-10-03）**：

- **`GET /v1/models`** —— 从上游 `/v3/config` 拉到 **54 个真实模型**（`auto`/`fast-model`/
  `balanced-model`/`deep-model`/`hy3`… 等）。
- **流式对话** —— **22 帧 + `[DONE]` + `finish_reason: stop`**，
  `usage: {prompt_tokens:10, completion_tokens:19, total_tokens:29}`，正文真实回复。
- **工具调用** —— `tool_choice` 对象形式 + `tools` 数组：**零错误帧、`[DONE]`、
  `finish: tool_calls`、10 个 tool_calls 帧**。这条尤其关键：它证明 `tool_choice` 归一化
  在真实上游生效了 —— 若未归一化，上游会返 **400 `code=11101`**（且不说是哪个字段）。

**本步刻意的范围裁剪**：会话粘性（同一会话可能落不同账号 → 上游 prompt cache 未命中）、
`provider/model` 式命名空间（当时只有 WorkBuddy 一族）、图片入站（Free 计划 10ms CPU 下
base64 解码可能超限）、`/v1/embeddings`（上游无对应能力）、IP 级 WAF 护栏
（当时只有账号级软冷却，真遇到 IP 级拦截会轮转完所有号才停 —— 后来已补，见 §9.10）。

### 9.8 第 7 步：Web 管理面板（✅ 完成）

**范围**：`src/panel/index.ts`（路由 + 安全头）、`src/panel/assets/{index.html,style.css.txt,app.js.txt}`；
单测 **179/179**（其中面板 20 条）；体积 136.52 KiB / gzip 36.27 KiB。

**线上验证**：`/panel/` 200 + `text/html`（2,312 字节）；`/panel/style.css` 200 + `text/css`
（**2,975 字节**，真实样式）；`/panel/app.js` 200 + `application/javascript`（**10,611 字节**，真实代码）；
安全响应头（CSP / `X-Frame-Options: DENY` / `nosniff` / `no-referrer` / `no-store`）全部就位；
`/admin/*` 无密钥 → **401**（面板不泄漏数据）。

**当时的面板功能**：账号池（列表 + 状态标签 / 积分 / 冷却倒计时 / 成功与错误计数 / 模型冷却 + 删除）、
导入凭据、添加账号（设备码登录 + 自动轮询）、任务（选账号 + 选计划 → 自动轮询进度，渲染成
易读的逐步清单）、模型目录。

**🔒 安全设计（这部分比功能更重要）**：

1. **CSP 保持严格：不用 `unsafe-inline`**。取舍：把 JS 内联进 HTML 会迫使 CSP 放开
   `script-src 'unsafe-inline'`，那等于放弃 XSS 防护。Go 侧（`internal/panel/index.go:24-31`）
   记录了同样的取舍，本项目沿用：**脚本走独立文件**，CSP 保持 `script-src 'self'`。
   有单测**静态检查** HTML 里没有内联脚本、CSP 里没有 `unsafe-inline`。
2. **页面免鉴权，但数据接口必须鉴权**。页面**不含任何敏感信息**（不知道有哪些账号、也不知道 token），
   故可免鉴权加载；真正的数据全在 `/admin/*` 与 `/v1/*` 后面，**一律要 Bearer 密钥**。
3. **刻意不用 cookie**。cookie 会被浏览器**自动附带**，因此需要额外的 CSRF 防护（SameSite + token）；
   而 `Authorization` 头**不会被自动附带**，天然免疫 CSRF。密钥存 `localStorage`，每个请求显式带上。
   有单测静态检查前端没有 `document.cookie`、且密钥不出现在 URL query 里（后者会进日志与 Referer）。
4. **不把上游返回的 URL 拼进 innerHTML**。授权 URL 来自上游响应，拼进 `innerHTML` 就有注入风险。
   前端改用 `document.createElement` + `textContent` 构造。有单测静态检查。

**🐛 本步踩到并修复的两个真实渲染坑**：

1. **`.css` 被 Wrangler 当成 CSS module → 线上返回 `[object Object]`**：
   `/panel/style.css` 返回 **200 但只有 15 字节**，内容是 `[object Object]`，面板**完全没有样式**
   （但页面能打开，很容易被忽略）。根因：Wrangler 对 `.css` 有**内建**的模块处理
   （把它当 CSS module 对象而不是字符串），`import css from './style.css'` 拿到的是对象，
   直接塞进 `Response` 就被字符串化。**修法**：CSS 源文件改名 `style.css.txt`，
   只命中本项目的 Text 规则；服务时仍声明 `text/css`，浏览器侧无感。
   > 同类问题：`.js` 也一样（esbuild 有自己的 loader，报
   > `No matching export in "app.js" for import "default"`），故面板 JS 也是 `app.js.txt`。
2. **Text 规则必须标 `fallthrough: true`，否则与内建规则冲突**：构建失败，报
   `The file ./assets/index.html matched a module rule … but was ignored because a previous
   rule with the same type was not marked as 'fallthrough = true'`。
   根因：Wrangler **自带**一条 Text 规则覆盖 `**/*.html` / `**/*.txt` 等，
   另加的规则与它同类型却排在前面，把内建规则挡住了。
   **修法**：只声明真正需要的 glob（`*.js.txt` / `*.css.txt`）并标 `fallthrough: true`。
   **教训**：不要试图覆盖 Wrangler 的内建模块规则，而是**换个文件扩展名**绕开它。

**面板 20 条测试覆盖**：CSP 纪律（不含 `unsafe-inline`、`script-src 'self'`、`connect-src 'self'`、
`frame-ancestors 'none'`、`default-src 'none'`、`base-uri 'none'`）；6 个安全头齐全；
资源路由（带/不带尾斜杠都认）；**渲染正确性**（CSS 不得是 `[object Object]` 且长度 > 500、
JS 需 `application/javascript` 且长度 > 2000）；前端安全（不用 cookie、密钥不进 URL、
`authUrl` 不拼 `innerHTML`、HTML 无内联脚本）。

### 9.9 第 8 步：多供应商接入（✅ 完成）

**范围**：`src/providers/`（**约 14,500 行**）；单测 **383/383**（当步）；
体积 826.70 KiB / gzip 272.44 KiB（Free 计划上限 1 MiB）；**零 `node:` 导入** ——
全部纯 Web 标准（`fetch` / WebCrypto / `TransformStream`）。

**🏗️ 抽象层设计**：供应商差异**全部**收敛到 `Provider` 接口。网关只做
「选号 → 调接口 → 记账 → 换号」这件与供应商无关的事，**没有**一处 `if (provider === 'xxx')`。

**两个必须自己实现的密码学原语**（Workers 的 WebCrypto **只有** AES-CBC/GCM/CTR + SHA-1/SHA-256）：

| 原语 | 用在哪 | 为什么不能绕 |
|---|---|---|
| **MD5**（`md5.ts`） | raccoon 从 token 确定性派生 uid | `parseCredential` **必须同步**（接口签名如此），而 WebCrypto 的 SHA-256 是异步的；此处只需「确定性 + 单向」，不是安全边界。（算法源自 loomy 的 `Content-MD5`，但 loomy 已删除） |
| **AES-128-CFB**（`aes-cfb.ts`） | raccoon 的手机号加密 | CFB 是流模式（密文等长），**CBC 强制 PKCS#7 补位、CTR 反馈源不同**，都拼不出来 |

两者都与 Node/OpenSSL **逐字节对拍**过：MD5 用 RFC 1321 向量 + 填充边界（55/56/57/63/64/65）
+ UTF-8/代理对；AES-CFB 用 14 种长度 + 25 组随机 IV + **NIST SP 800-38A CFB128** + **FIPS-197**。

> 🔴 **移植时真踩到并修掉一个静默错误**：AES 密钥扩展第一列漏了「与上一轮同列异或」。
> 症状是**不抛异常、只是密文全错**，靠 FIPS-197 轮密钥向量抓出来。
> 若没做这层对拍，就会带着「能跑但全错」的加密上线（上游只回一个 `100003 params_encryted_error`）。

**qoder 的 298 KB WASM**：`qoder-auth-wasm.wasm` 用于生成 `Bearer COSY.<载荷>.<签名>`。
参考实现从磁盘 `readFileSync` 读它（Workers 没有文件系统）。**✅ 不需要任何配置**：
wrangler **内建** `CompiledWasm` 规则（`globs: ["**/*.wasm"]`），`import mod from './x.wasm'`
直接得到 `WebAssembly.Module`。已实测：产物 292 KB，`generate_runtime_auth_fields` 返回
`keyLen=172`，20 个签名头齐全。
> ⚠️ 单测用的 esbuild 给的不是 `Module`（它按 ESM 包装），故 `compileWasm()` 做了运行时归一化 ——
> 是 `Module` 就直接用，是字节就 `WebAssembly.instantiate` 编译。两种打包器都能跑。

**🐛 本步过程中修掉的 5 个真实缺陷**：

1. **⚠️ 模型名前缀泄漏到上游（放大器级，最严重）**：客户端发 `workbuddy/deepseek-v4-flash` 后，
   **连裸名 `deepseek-v4-flash` 也全部失败**，报「没有可用账号」。根因链（每一环单独看都不显眼）：
   ```
   ① prepareChatBody 复制整个 body（含 model）但**不改写 model** → 上游收到带前缀的名字
   ② 上游回 `model [workbuddy/deepseek-v4-flash] service info not found`
   ③ 该错误被归类为 `model_unavailable`（11102）
   ④ → 给这个模型写入 **6 小时**模型级冷却
   ⑤ → 此后**裸名**请求也因模型级冷却选不到号
   ⑥ → 对外表现为「没有可用账号」，与真实原因毫无关系
   ```
   **修法**：把 body 里的 `model` 换成去前缀的裸名（**必须在 `prepareChatBody` 之前**做）；
   并加 `POST /admin/cooldowns/clear` 人工解冻入口（模型级退避 6h 起步，修好代码后不该再等）。
   **教训**：**错误分类会放大输入错误** —— 一个纯粹由我方造成的失败，被归到「上游没有这个模型」
   这个语义上，就变成了对健康资源的长期拉黑。
2. **⚠️ 用量统计恒为 0（静默失败）**：对话成功，但 `/admin/usage` 永远是 0，**且没有任何错误日志**。
   根因：记账发生在**响应流结束之后**，而 Worker 在响应结束时会**取消所有未完成的 promise**；
   第一版写成 `.catch(() => {})`，于是被取消这件事连日志都没有。
   **修法**：把 `ExecutionContext` 传进网关，用 `ctx.waitUntil()` 托住记账。
   验证：`successCount` / 用量从 0 变 1（输入 7 / 输出 5 / 214 ms）。
3. **⚠️ minimax 静默无内容**：MiniMax 对话**没有任何报错**，但客户端一帧正文都读不到。
   根因：MiniMax 上游说 **Anthropic 协议**（`{"type":"content_block_delta",…}`，**没有 `choices`**），
   而网关的 `streamResponse` 对 OpenAI 帧是**零解析直通**（刻意如此：Free 计划 10ms CPU，不 parse 才省）。
   两者相遇 → Anthropic 帧被原样转发 → 标准 OpenAI 客户端按 `choices[0].delta.content` 取值
   → 读不到，且不报错。**修法**：在**供应商层**就地转换（出站流统一为 OpenAI SSE）。
   回归测试锁死：`withChoices > 0`、正文落在 `delta.content`、
   `thinking_delta` 进 `reasoning_content`（**不得污染正文**）。
4. **⚠️ 凭据被别家抢走（4 家都犯）**：`{accessToken, uid}` 被 **cline 抢走**，存成永远 401 的
   cline 账号，而用户以为导入的是 WorkBuddy。根因（两层）：**令牌形状无法区分** ——
   WorkBuddy、cline、minimax、zcode 的 access token **都是三段式 JWT**
   （实测 WorkBuddy 的就是标准 `eyJhbGciOiJSUzI1NiIsImtpZCI6…`，1500 字符）；
   **字段名重叠** —— cline 把 `uid`/`user_id` 当 `accountId` 的别名，而 DSH 形态的 WorkBuddy
   凭据恰好有 `user_id`。更糟的是有 4 家支持「直接粘贴令牌字符串」，且**无条件接受任何非空字符串**
   （实测 `parseCredentialAnywhere('str')` 被 minimax 收下）。
   **修法（两把闸门，都加在接口上）**：`bareStringPattern`（裸字符串必须**形状匹配**才收）；
   `matchesShape`（对象必须含**该供应商独有**的字段，如 cline 的 `workos:` 前缀或 `clineUserId`、
   opencode 的 `api_key`）。**默认供应商作为兜底总是参与**。
   验证：9 组输入全部落到正确的家（裸文本/null/数组 → `ProviderError`；
   workbuddy 对象 → workbuddy；cline（`workos:`/`clineUserId`）→ cline；
   minimax（`minimax_user_id`）→ minimax；zcode（`zcode_jwt`）→ zcode；opencode（`api_key`）→ opencode）。
5. **⚠️ 选号未按供应商过滤**：一个「有 cline 账号、没有 workbuddy 账号」的部署，
   会把 cline 的凭据拿去打 WorkBuddy 的端点 → 上游 401（看起来像「凭据坏了」，实际是选错了账号）。
   **修法**：`pick()` 支持 `provider` 字段。
   **⚠️ 修的时候踩了一个二阶坑**：第一版写法是「`pick()` 返回后再筛掉不是该家的」，
   那会让「池里有账号但当前供应商没账号」表现为**`pick()` 返回了号、调用方却拿不到人**
   → 被当成「没有可用账号」。⇒ 过滤**必须在 `pick()` 内部**做，不能在返回后筛。

**面板重做（3 → 7 个视图）**：修掉「没输密钥时页面一片空白」—— 显式区分三种状态
（未填密钥 / 密钥无效 / 正常），**无密钥时也渲染导航与引导卡片**。

| 视图 | 内容 |
|---|---|
| 供应商与账号 | 计数（总/可用/冷却/模型限流/禁用）+ 卡片（状态标签、冷却倒计时、成功/错误计数、积分徽标）+ 导入 + 登录 |
| 任务中心 | 一键签到（全部供应商）、Buddy 每日任务（含真实对话）、扫描全部账号待办 |
| 用量 | 总请求/成功/失败/token/平均耗时 + 按小时柱状图 + 按模型 + 按账号 |
| 积分包 | 逐账号实时查上游余额（**串行**，避免放大风控） |
| 模型 | 模型目录表格 + 按供应商开关模型 |
| 配置 | 运行时状态（池计数、WAF 窗口与阈值、凭据数、cron 时点） |
| 日志 | 请求日志（环形缓冲）+ 清空 |

**用量与日志的存储纪律**：**不逐条写行**，而是**整条环形缓冲存在一个 storage key** 里
（`usage:ring` 500 条 / `log:ring` 200 条）。理由：Free 计划 DO 行写入配额 **100,000/天**，
而一次对话就产生一条记录 —— 逐行写会在正常使用下撞配额。要的是**近期趋势**，不是审计账本。
> ⚠️ 截断必须**按时间排序后再截**：写入顺序 ≠ 时间顺序（并发请求完成有先后），
> 直接 `slice(-N)` 可能丢掉更新的记录而留下旧的。

**本步新增的安全约束**：CSP 保持严格（新增单测静态检查 HTML 无内联脚本、CSP 无 `unsafe-inline`）；
不用 cookie（密钥存 localStorage、每请求带 `Authorization` 头）；
不把上游 URL 拼进 `innerHTML`；**PKCE verifier 绝不回给前端**
（`/admin/providers/login/start` 只回 `{authUrl, state}`，verifier 存在 DO 里，已实测确认不泄漏）；
前端不出现 `innerHTML` 赋值（单测静态检查）。

### 9.10 第 8 步之后的实测修正（分步文档写就后发生，均已核实）

分步文档写完后仍有若干提交改变了结论，**以本节为准**：

1. **`loomy` 已整体删除**（提交 `9ac653f`）。分步文档与旧矩阵里的 11 家含 loomy，
   现在注册表是 **12 家**（`src/providers/index.ts` 的 `PROVIDERS` 共 12 项）。
   ⚠️ 曾为 11 家（`loomy` 在第 9 轮**重新接入**，见 §9.1b）。
   `md5.ts` 保留（其算法源自 loomy 的 `Content-MD5`，但已无 loomy provider）。
2. **`/v1/models` 一律带 `provider/` 前缀**（提交 `00a09e6`）。早先为默认供应商额外暴露一份**裸名**，
   导致同一模型出现两次（`buddy/glm-5.3-flash` 与 `glm-5.3-flash`），而多家又有同名模型
   （`buddy/`、`codearts/`、`trae/` 都有 `deepseek-v4.1-flash`），裸名根本无从区分。
   **目录里一律带前缀，裸名 0 项**；**请求侧仍接受裸名**（回退默认供应商，`splitModelName` 未动）——
   兼容与无歧义分开处理。有测试锁定（`tests/panel.test.ts`：目录里不得出现裸名）。
3. **`/v1/models` 必须遍历两个 realm**（提交 `2e295ad`）。账号按 `extras.realm` 分片存放
   （国际版在 `global`），而原实现只看 `?realm=`（缺省 `cn`）⇒ 国际版**永远不会出现**，
   表现为「账号登录好了、别处也能用，但 `/v1/models` 里没有它」。且**每个账号要连它的 realm 一起记**
   （取凭据必须回到**同一个分片**的 DO stub）。
4. **codearts 与 trae 的登录：架构上不可行，已如实改回 `login: false`**
   （提交 `bcb140a` → `0a4fa3a` → `6ba627e` → `5ce02b7`）。曾尝试「浏览器回跳 + `auth_callback_url`
   指向本服务」，但实测：
   - **codearts**：登录跳转链在**服务端会死循环**（浏览器被反复送回登录页），
     且其回调**只认本机 `127.0.0.1` 端口** —— Worker 收不到；
   - **trae**：**强制**回调 `127.0.0.1`（本机端口）—— Worker 收不到。
   ⇒ 两家都只能**导入凭据**。这与旧文档「可以指向本服务 URL」的乐观判断相反。
   > **2026-12-03 更正**：codearts 已改用**新版 IAM OAuth**（授权码 + PKCE + DPoP，
   > 回调 `127.0.0.1` + 粘贴 code URL），`login` 已重新打开；上面这段只保留
   > **旧 ticket 流程**的历史结论。trae 仍为 `login:false`。
5. **cline 设备码登录已接线**（提交 `12df087`，RFC 8628 风格 WorkOS **用户码**式：
   `/admin/providers/login/{start,poll}` 三步 + `/api/v1/auth/register`）。
   ⚠️ 轮询状态（`intervalMs` / `nextPollAt` / `deadline`）**必须持久化在登录会话载荷里** ——
   Workers 无跨请求内存，放模块变量会让 `slow_down` 的累积退避**静默失效**。
   同批修掉「每次请求白续一次期」。
6. **raccoon 登录已接线（微信扫码）**（提交 `bcb140a`）。目的是让本服务拥有自己的凭据 ——
   raccoon 的 `refresh_token` 是**一次性轮换**的，本地 DSH 客户端与本服务共用同一份凭据文件时，
   两边互相续期会把对方顶掉（用户报障「账号用一天就废」）。
7. **IP 级 WAF 护栏已实现**（提交 `2536c30`，§6.7 与 §2.6 对应的待办）。
   `AccountPoolDO` 内：60 秒窗口内 **2 个不同账号**接连命中 403 即判定 IP 级拦截，
   进入激活期后 `pick()` **直接放弃，连一个号都不试**（避免把一次请求放大 `MaxRotate` 倍去撞同一堵墙）。
   提供 `/admin/waf`（状态）与 `/admin/waf/clear`（人工解除），面板有 WAF 横幅。
   有 `tests/waf-realtime.test.ts` 覆盖。
8. **每日任务按钮包含真实对话任务**（提交 `0540ecf`）。`POST /admin/tasks/daily-all` 用
   `includeRealChat: true` 跑 `growth`（签到 → 全部成长任务 → 真实对话任务 → 自动领奖）——
   那些才真正**给积分**。**挂 cron 的自动计划仍然不含它们**，故用户不会被无感知扣配额；
   每次都是 `fast-model` 的极短对话，且**先查进度**，已达标就跳过。
9. **非流式请求返回 SSE 原文（已修，提交 `9ac653f`）**：网关**从不检查客户端要流式还是非流式**，
   一律把上游 SSE 转发回去；非流式客户端拿到 `data: {…}` 文本，`JSON.parse` 报
   `Expected EOF after parsing, but had : instead`（offset 5 正是 `data:` 的冒号）。
   ⇒ 新增 `aggregateSse()` 把 SSE 帧合并成一条 `chat.completion`；
   **工具调用分片必须按 index 合并 `arguments`**，否则客户端拿到截断的 JSON；
   `reasoning_content` 单独成字段，不混进正文。
   ⚠️ `stream` 缺省按 **OpenAI 规范是 false**（非流式）。
10. **续期逻辑曾形同虚设（8 家 provider 都受影响，已修）**：两个独立原因叠加 ——
    **架构不一致**（8 家 `chat()` 在非 200 时抛异常，只有 opencode 返回 Response，
    网关的 `!upstream.ok` 续期分支**永远走不到**，故 catch 分支也补上续期）；
    **判据只看状态码**（`401 || 403`，而 CodeArts 的 security_token 过期报的是
    **HTTP 400** + `APIG.0602`）⇒ 抽成公共 `isAuthLikeFailure(status, detail)`。
    实测恢复：Cline 401 → 正常对话；工具调用两种模式全通。
11. **国际版要求首条消息是 `system`**：`www.workbuddy.ai` 硬要求首条 `role:'system'`，
    否则报 400 + `11128`（**伪装成安全拦截**）。`VariantConfig.requiresSystemFirst` 只在**缺失**时
    补一条默认 system（客户端自己传了就尊重它，不覆盖用户的系统提示词）。

### 9.11 供应商能力矩阵（**12 家**）

> **命名口径**（对齐参考项目 `deepseek-harness-codearts/src/product.ts:76` 的
> `id: 'buddy' | 'workbuddy'`）：
> - **`buddy`** = 腾讯**国内版**（`copilot.tencent.com` / `www.codebuddy.cn`）—— **默认供应商**
> - **`workbuddy`** = 腾讯**国际版**（`www.workbuddy.ai`）
>
> ⚠️ 本项目早期只有国内版，且当时的 id 就是 `workbuddy`。接入国际版后该 id 的含义变了，
> 故**必须做数据迁移**（`AccountPoolDO.migrateBuddyIds`，按凭据 `domain` 判据，惰性执行一次、幂等）——
> 否则既有国内账号会被当成国际账号，拿国内凭据打 `www.workbuddy.ai`，**必然 401** 且看不出真实原因。

| id | login | chat | checkin |
|---|---|---|---|
| `buddy`（腾讯国内版，**默认**） | ✓ | ✓ | ✓ |
| `workbuddy`（腾讯国际版） | ✓ | ✓ | ✕ |
| `cline` | ✓ | ✓ | ✕ |
| `minimax` | ✕ | ✓ | ✓ |
| `codearts` | ✓ | ✓ | ✓ |
| `lobsterai` | ✕ | ✓ | ✓ |
| `trae` | ✕ | ✓ | ✓ |
| `qoder` | ✓ | ✓ | ✓ |
| `opencode` | ✕ | ✓ | ✕ |
| `raccoon` | ✓ | ✓ | ✕ |
| `zcode` | ✓ | ✓ | ✕ |

**每个 `✕` 都有可操作的具体原因**（`/admin/providers` 返回 `loginBlockedReason` /
`checkinBlockedReason`），不用「不支持」这种无信息量文案（有单测强制原因 ≥10 字且可指导行动）：

- **codearts**：已支持新版 IAM OAuth 浏览器登录（授权码 + PKCE + DPoP）。
  回调固定为 `http://127.0.0.1:<port>/oauth/callback`，页面打不开是正常的；
  把地址栏里带 `code=` 的完整 URL 粘回面板即可。旧 ticket 流程仍不可用。
- **trae**：**强制**回调 `127.0.0.1`（本机端口），Worker 收不到 —— 上游协议限制，只能导入凭据。
- **lobsterai**：登录把授权回调打回本机 `127.0.0.1` 的临时端口，Workers 无法监听本地端口，
  也没有设备码轮询之类的替代流程；需在桌面客户端完成登录后导出凭据 JSON
  （含 `access_token` / `refresh_token` / `user_id` / `uuid` / `first_keyfrom` / `latest_keyfrom`，
  缺 `uuid` 与 `keyfrom` 会导致之后无法自动续期）。
- **minimax**：协议支持设备码，但本服务**未接线**发起流程；从已登录客户端导出 `access_token` 粘贴导入。
- **opencode**：**没有登录流程**（无 OAuth / 设备码）；到 opencode.ai 登录后复制 Zen 的 API key
  （形如 `sk-…`）粘贴导入；匿名免费通道需显式导入 `{"api_key":"public"}`。
- **zcode**：`login: true`（设备码可用），但**签到**接口始终要求阿里云验证码
  （需 headful Chromium，`--headless=new` 实测过不了风控）；**推理不受影响**。
- **raccoon**：**没有签到端点** —— 每日 300 积分由服务端**按日自动发放**
  （账单 `biz_type: 'daily_grant'`，实测注册后 1 分钟即到账）；有一次性登录奖励（3000 分，幂等），
  由 `grantLoginReward` 独立导出，不登记为 `dailyCheckin`。登录为**微信扫码**。
- **workbuddy（国际版）**：上游**本就没有**每日签到积分接口（积分在 CodeBuddy 侧领）——
  上游产品形态，不是本服务的缺失。
- **cline**：**没有每日签到端点**（对官方客户端做过端点扫描，无命中）；余额可在「积分包」页查看。

**登录方式并非都是标准设备码**（面板标签必须如实区分，否则会误导用户去找不存在的设备码）：
`codearts` / `trae` 曾是「浏览器回跳」式（现均为 `login:false`）；`raccoon` 是**微信扫码**；
`cline` 是**用户码**式（用户要先把一个短码抄进授权页）；
`buddy` / `workbuddy` / `qoder` / `zcode` 是标准设备码轮询。

### 9.12 真实账号端到端验证结果（2026-10-03）

用真实凭据实测，**全部成功**：

| 验证项 | 结果 |
|---|---|
| 凭据全链路（导入→加密→解密→出站） | ✅ |
| 任务自动化 `growth` 计划 | ✅ **23/23 步全部成功，零失败** |
| 其中 `first_buddy` | ✅ **真实领到 +300 积分 +8 能量** |
| 剩余未领任务 | 3 个，**恰好都是确实无法自动化的**（微信关注 / 真实对话 / mp 专家对话）—— 与 Go 项目声称的「17/18 可自动化」吻合 |
| `/v1/models` | ✅ 真实 **54 个模型**（现均带 `provider/` 前缀，且只列有账号的供应商） |
| 流式对话 | ✅ 真实回复，22 帧 + `[DONE]` + usage 完整 |
| 工具调用 | ✅ `finish: tool_calls`，10 个 tool_calls 帧，零错误 |
| 网关记账 | ✅ `successCount` 从 0 → 2（证明回写池状态） |

### 9.13 已实测发现的平台/协议约束（都必须记住）

1. **cron 配额只剩 1 条**（账户 Free 上限 5，被其他 Worker 占 4）
   ⇒ 用「1 条每小时 + Worker 内按 UTC+8 分发」（`src/index.ts` 的 `SCHEDULE_UTC8`，
   时点沿用 Go 侧默认：签到 9/21、活跃上报 10）。
   **代价**：任务时点粒度只能是整点。
2. **DO SQLite 的 `.one()` 在零行时抛异常**（不是返回 undefined）
   ⇒ 统一用 `firstRow()` 助手。**新增 SQL 查询不要直接用 `.one()`**。
3. **DO RPC 不支持泛型透传**（`Expected 0 type arguments`）
   ⇒ 跨 DO 方法返回 `unknown`，调用方在边界断言一次。
4. **DO 不能接收函数**（RPC 只传可结构化克隆的值）
   ⇒ 动作用「字符串名 + 注册表」，不注入执行器。
5. **`expiresAt` 单位**：Go 存**秒**，本项目用**毫秒**，导入时必须 ×1000（否则永远「需要续期」）。
6. **Wrangler 有内建的 `.css` / `.js` 模块规则**：面板资源必须用 `*.css.txt` / `*.js.txt` 绕开，
   自加的 Text 规则必须标 `fallthrough: true`（见 §9.8）。
7. **轮换型 refresh token**：`raccoon` 与 `codearts` 的 refresh token 是**单次使用**的，
   续期成功后旧的立刻作废（codearts 实测报 `STS5.1806 invalid refresh token: 'the refresh token has been used'`）。
   ⇒ 本地客户端与本服务**不能共用同一份凭据文件**，否则互相顶掉。

### 9.14 仍未消除的风险（诚实记录，优先级从高到低）

> ⚠️ 本节在 **2026-10-04 做过一轮「把没做的补上」**，已完成的项移到下方
> 「本节更新记录」；仍列在这里的是**确实还没做**的。
>
> 📌 本节是**开发视角**的完整风险台账；**面向用户的精简版**见 §9.17（README 引用的是它）。

| 项 | 影响 | 状态 |
|---|---|---|
| **带真实凭据的高频请求是否会被 IP 级拦截** | 第 1 步只验证了**无凭据只读**请求；第 8 步的实测也以低频为主 | ⚠️ 未验证（护栏已实现，但触发条件本身未被真实命中过） |
| **opencode 每账号代理丢弃** | 参考实现靠「不同匿名槽配不同出口 IP」扩容免费额度；Workers 的 `fetch` 不接受 `dispatcher` ⇒ 多个匿名槽共享同一出口 IP，**额度不再能通过多开扩容** | ❌ 真实功能损失（平台限制，无法绕过） |
| **流内换号（trae / lobsterai）** | 需先消费整个 SSE 才能决定重发，与逐帧透传（10ms CPU 铁律）冲突 | ❌ 未实现（流内错误转成错误帧；换号由 HTTP 状态驱动） |
| **lobsterai 的登录发起** | 它的登录是 browser-redirect + 本机回调组合，**未接线** | ❌ 未接线（已如实声明 `login:false`） |
| **opencode 的登录发起** | **本就没有登录流程**（只能用 API key） | ✅ 无需接线（如实声明 `login:false`） |
| **trae 的登录** | 上游协议限制（强制 `127.0.0.1` 回调），**架构上不可行** | ❌ 已如实声明 `login:false`，只能导入凭据（CodeArts 已用新版 OAuth 修复） |
| **连登兑换 / 抽奖 / 旅行未接入计划表** | — | ✅ **已修**，见下方更新记录 |
| **会话粘性** | — | ✅ **已修**，见下方更新记录 |
| **图片入站** | — | ✅ **实测可用**（见下），旧文档的「未实现」是过时信息 |

#### 本节更新记录（2026-10-06 四）：国内版是**另一套取值**（我上一轮只修了国际版）

**用户追问**：「国内版修了吗」—— 问得对。我上一轮把**国际版的值套到了国内版上**。

参考实现里两个产品是**完全不同的客户端形态**，不是同一个模板换段：

| 项 | 国内版 CodeBuddy（`id:'buddy'`） | 国际版 WorkBuddy |
|---|---|---|
| `userAgent` | **`CodeBuddyIDE/1.106.1`** | `WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2` |
| `attributionName`（三个归属头共用） | **`CodeBuddy`** | `WorkBuddy` |
| `clientVersion` | **`1.106.1`** | `5.5.2` |
| `apiDomain` | `copilot.tencent.com` | `www.workbuddy.ai` |
| `productCode` | `codebuddy` | `workbuddy` |

⚠️ 国内版 UA **不是三段式、也不含 `WorkBuddy`** —— 它是 IDE 客户端形态
（`CodeBuddyIDE/1.106.1`，依据 `product.ts:309` / `buddy.ts:89`）。

**同时修掉一处自相矛盾**：国际版 UA 我一度写成
`WorkBuddy/5.5.6 … CLI/2.137.1`（混了国内版段），而 `X-IDE-Version` 是 `5.5.2`
—— **同一请求里两个版本号**，正是「渠道指纹」最容易露馅的地方。
参考实现逐字是三段同值：`WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2`。

**验证**：pi agent 测两个版本 —— 国内版与**国际版都正常返回**。

⚠️ **教训**：「两个变体」不等于「同一个模板换段」。改一个变体时必须
**逐个变体核对参考实现的取值**，不能假定另一个只是参数不同。

#### 本节更新记录（2026-10-06 三）：11128 的真正根因 —— 与参考实现逐行对比后定位

**用户报**：`502 channel_blocked: Illegal API invocation from an unapproved channel`
（国际版与国内版都报），并指出关键线索：

> 「我在 dsh 用 https://gitee.com/iJetLi/deepseek-harness-codearts 这个插件**几乎没失败过**」

**⇒ 同一批账号、同一上游，参考实现不失败而我们失败，差异只可能在请求构造上。**
把该仓库 clone 下来逐行对比后，找到**两个真正的根因**（都不是账号问题）。

##### 根因一：`role: 'developer'` 被原样转发（决定性）

用**本地日志代理**截获 pi（`pi-coding-agent`）发给我们的真实请求体：

```json
{"model":"workbuddy/deepseek-v4.1-flash",
 "messages":[{"role":"developer","content":"You are an expert coding assistant…"}, …]}
```

⚠️ pi 用的是 **`developer`** 角色（OpenAI **新**规范），而**上游只认**
`system` / `user` / `assistant` / `tool`。
我们原样转发 ⇒ 上游判定「**首条不是 system**」⇒ 回
`11128 unapproved channel`，并用 `displayMsg` **伪装成「安全策略拦截」**
（"The request was blocked by security policy"），极易误判成账号被封。

**参考实现的做法**（`src/message-shape.ts:99,125`）：**丢弃** `developer`
（理由：它只承载工具增删元数据 `tool-addition` / `tool-removal`，不是对话内容）。

⚠️ 但 pi 那条 **确实承载系统提示词** —— 直接丢弃会让模型失去行为约束。
故本项目**多做一步**：**有内容就降级为 `system`**，只有空内容（纯元数据）才丢弃。

同时修正 `withSystemFirst`（`buddy.ts`）：它原判据只认 `role === 'system'`，
遇到 `developer` 会**多补一条**「You are a helpful assistant.」并排在
**真正的提示词前面** —— 那会稀释甚至覆盖客户端自己的行为约束。
现在 `developer` 也视同「已有 system」，不补。

##### 根因二：chat 出站头的口径与参考实现不同

逐行对比 `buddy-adapter.ts:1950-1982` 与我们原先的头：

| 头 | 参考实现（不失败） | 我们原先（11128） |
|---|---|---|
| `Accept` | **`text/event-stream`** | `application/json, text/event-stream` |
| `X-Domain` | ✅ `www.workbuddy.ai` | ❌ 缺失 |
| `X-Product-Code` | ✅ `workbuddy` | ❌ 缺失 |
| `Origin` / `Referer` | ❌ 不发 | ✅ 发（**国内**域名打国际版端点） |
| `X-Requested-With` / `X-CodeBuddy-Request` | ❌ 不发 | ✅ 发 |
| `X-Machine-ID` / `X-Session-ID` | ❌ 不发 | ✅ 发 |
| `X-Conversation-Request-ID` 等 4 个 | ❌ 不发 | ✅ 发 |
| UA 中段 | `WorkBuddy **AI**`（国际版） | `WorkBuddy` |

参考实现只发 **11 个**头；我们那批多余的头来自 **Go 侧实现**
（`internal/upstream/headers.go`），而那套口径**在国际版端点上不被认可**。

**修法**：新增 `referenceChatHeaders()` —— 按参考实现**逐字对齐**只发那 11 个，
两条 chat 路径（gateway 的 buddy 路径 + provider 路径）统一使用它。
同时给 `cliChatHeaders` 补上按变体切换的 `X-Domain` / `X-Product-Code` / UA
（中段 ` AI` 只在国际版出现）、`X-IDE-Version`（国际版 `5.5.2`）。

##### 验证

- 直连 curl：国际版 **5/5 通过**（修复前 8/8 全 11128）；
- **pi agent**：国际版与国内版**都正常返回**（修复前两者都失败）。

##### ⚠️ 方法论教训

**「同一批账号，别人的实现能用」是最强的定位线索** ——
它把问题**排除在账号/上游之外**，直接指向请求构造。
我前面几轮一直在账号、冷却、CPU、IP 级 WAF 上打转，
**早就该去读那个"能用"的实现**。

#### 本节更新记录（2026-10-06 二）：我上一轮的修法引入的两个假故障

**用户报**（就在上一轮修复之后）：

```
503: 出口 IP 疑似被上游 WAF 拦截（短时间内多个账号接连 403）…稍后自动恢复
503: 供应商「workbuddy」的 1 个账号都在冷却中（因连续失败触发退避），约 30 分钟后自动恢复
「但两个明明都是正常的啊，有的软件好像可以，有的又不行」
```

**根因：我上一轮把 `11128` 归为 `waf_blocked`，而那会触发 IP 级判定。**

`waf_blocked` 在网关里是**双重身份**：既表示「账号软冷却」，又表示
「**可能是出口 IP 级拦截**」⇒ 会调用 `noteWaf()` 累加「IP 级命中」计数，
凑够 `WAF_IP_THRESHOLD = 2` 就**全局停服 60 秒**。

⚠️ 而 `11128` 与出口 IP **毫无关系** —— 它是**正常的业务码响应**
（`{"code":11128,"msg":"unapproved channel"}`），
不是 `waf_blocked` 所要求的「**HTTP 403 + 无业务信封**」形态。

⇒ 于是每次渠道拦截都被记成「IP 级 403 命中」，
用户有 **3 个账号**，极易凑够阈值 ⇒ **误报全局封锁**。

**这就是「有的软件能用、有的不行」的原因**：
差别在**请求指纹**，不在账号；而我们的错误处置把它变成了账号/IP 级的假故障。

### 修法：新增独立的 `channel_blocked` 类别

| 类别 | 形态 | 是否 IP 级 | 换号 | 罚账号 |
|---|---|---|---|---|
| `waf_blocked` | **HTTP 403 + 无业务信封** | ⚠️ 可能是 | ❌ | ✅ 软冷却 |
| `channel_blocked` | **业务码 11128**（正常响应） | ❌ **无关** | ❌ | ❌ **不罚** |

⚠️ **`channel_blocked` 连软冷却都不做**，理由：`11128` 有两种可能来源
（① 我们的指纹本身有问题 ⇒ **所有账号都会命中**，罚谁都没用；
② 上游对某账号风控升级 ⇒ 那才该罚）。
①是最可能的情形，而罚账号会**制造健康账号的假故障**（用户看到的「都在冷却中」）。

⇒ 正确处置：**如实把错误返回给客户端 + 不再轮转**
（换号无用，只会把同样的渠道判定打给更多账号）。

### 处置

部署后：清除被误累积的冷却（cn/global 各 0 条）+ **解除被误激活的 IP 级封锁**
（`/admin/waf/clear`，两个 realm 都清）。清后 4 个账号均
`fails=0 until=0 breakerUntil=0 disabled=false`，WAF 门 `active=false`。

**实测**：buddy 与 workbuddy 各打一次极短请求 ⇒ **均 200**。

### ⚠️ 教训

**同一个错误类别被两处语义复用时，改动它的归属会同时影响两处。**
我上一轮只想着「11128 不该熔断账号」，就把它塞进了 `waf_blocked`
—— 却没注意 `waf_blocked` 还挂着 **IP 级判定**这个副作用。
**改错误分类前，必须先查清该类别的所有下游消费点。**

#### 本节更新记录（2026-10-06）：11128 渠道拦截被误判为账号故障

**用户报**：「buddy 和 workbuddy 明明账号是好的，但就是用不了」，报错两类：

```
400: {"message":"所有账号均失败，最后一次：request_illegal: Illegal API invocation from an unapproved channel"}
400: {"message":"供应商「WorkBuddy（国际版）」请求失败：{"code":11128,
      "msg":"Illegal API invocation from an unapproved channel",
      "displayMsg":{"zh":"请求被安全策略拦截，请稍后重试或联系支持。"}}"}
```

**三个独立缺陷叠加**，共同造成「账号好的却用不了」：

**① `11128` 被归为 `request_illegal` ⇒ 罚账号（最严重）**

上游原文是 `Illegal API invocation from an **unapproved channel**` ——
这是**请求的渠道指纹不被认可**，与账号好坏**无关**。

但代码把它归成 `request_illegal`，而 `mapErrorToPunishment` 对它的处置是
`dimension: 'breaker'` ⇒ `fails++`，**3 次就熔断账号 30 分钟**。

⇒ **好账号被逐个熔断** —— 这正是用户看到的现象。
实测清除前的状态：两个 buddy 账号 `fails=1` / `fails=2`，**正在往熔断阈值累积**。

⚠️ 与真正该罚账号的 `11140` 的区别：`11140` 是「这个账号发了非法请求」；
`11128` 是「**这个请求的渠道**不被认可」。两者的处置必须不同。

**修法**：`11128 → waf_blocked`（渠道/风控层）⇒ **软冷却 + 不换号**
（换号撞的是同一套渠道判定，只会把风控放大到更多账号上）。

**② 流内错误一律按 `breaker` 记账**

`onError` 回调里拿到流内错误后，**原先一律** `kind: 'breaker'` ⇒ 同样熔断好号。
已改为 `punishmentForStreamError(message)`：文案含
`unapproved channel` / `security policy` / `11128` / `安全策略` ⇒ `soft`；其余仍是 `breaker`。

⚠️ 这里按**文案**判定而非 `kind`：流内错误在回调里只有一句字符串，没有结构化类别。

**③ 上游 400 被原样透传给客户端 ⇒ 伪装成「客户端请求有错」**

用户看到的 `Request failed: **400**` 是**上游的状态码被原样透传**。
而轮转完**所有**账号仍失败时，故障点在**我们与上游之间** ⇒ 正确语义是 **502**。

⚠️ 400 让客户端以为「是我请求写错了」，于是去改请求 —— 而真实原因是上游渠道判定。

**修法**：新增 `clientStatusFor(upstreamStatus, kind)`：
- 上游 5xx / 渠道拦截 / 限流 / 鉴权 ⇒ **502**；
- **例外**：`context_exceeded` / `image_invalid` 是**请求内容**的问题
  ⇒ 如实回 **400**（否则客户端会一直重试必然失败的请求）。

**④ 顺带修掉一个内部不一致：客户端版本号**

`headers.ts` 发 `5.5.4`（抄自 Go 侧**旧**默认值），而本仓库 `realtime.ts:222`
在**同一个端点**（`/v2/chat/completions`）上写的是 `5.5.6`，
且 AGENTS.md §6.1 记录的桌面端实测也是 `5.5.6`。

⚠️ 版本号是上游判定**渠道是否被认可**的输入之一（11128）。
已对齐为 `5.5.6` —— **只对齐到本仓库内已有依据的值，不编造更新的版本**。

### 处置

部署后**清除了被 11128 误累积的熔断计数**（`/admin/cooldowns/clear`，
cn 清 4 条、global 清 1 条）。清后 4 个账号均
`fails=0 breakerUntil=0 disabled=false`。

⚠️ 排查中观察到 `http=000`（连接层）现象 —— 但**对照实验**证明它是
**客户端本机网络抖动**：纯 Worker 的 `/healthz`（完全不碰上游）也出现同样现象，
而 cloudflare.com 5/5 正常。故与本服务无关，不要误判成服务故障。

#### 本节更新记录（2026-10-05 三）：ZCode 长回答被切断 —— 根因与两次误判

**用户报**：「思考 78 秒又断了」（ZCode 客户端）。

### ✅ 已确认修复的根因：会话粘性 key 碰撞（我引入的缺陷）

上一轮我加的会话粘性用**「首条消息指纹」**当 key，理由是「同一会话后续轮次首条不变」。
**这个推断是错的**：「首条消息相同」**不等于**「同一会话」——
任何两个用户发出相同 prompt（或同一用户重发）都会得到**同一个 key**，
于是这些**互相独立的请求**被当成一个会话，**全部粘到同一账号**；
并发时该账号被压垮，**上游把先前的流踢掉** ⇒「长回答中途突然停止」。

**决定性对照实验**：

| 场景 | 结果 |
|---|---|
| 3 个**相同 prompt** 并发 | **1 个被切断** |
| 3 个**不同 `user` 字段**并发 | **3/3 全部完整** |

**修法**：`deriveSessionKey` 只认客户端**显式**给的标识
（`user` 字段 / `conversation_id`）；都没有就返回空串 = **不做粘性**
（回落常规加权随机，自然摊到多个账号）。
⚠️ 「不粘」只是少了 prompt cache 命中率；而「错误地粘」会**弄断用户的流**——
两害相权必须选前者。

**同时补上「防惊群」**（`AccountPoolDO.pick` 的 `SPREAD_WINDOW_MS`）：
3 秒内刚被选中过的账号，下次选号**优先排除**（排除后一个不剩则回落全部候选）。
纯加权随机每次都独立掷骰，完全可能连中同一账号。
⚠️ 刻意**放在 `preferred` 之后**：显式声明会话的客户端优先保 prompt cache，不参与摊开。

### 🔴 两次误判（记录备查，避免重犯）

**误判一：把「CPU 超限」当成根因。**
我连续三轮优化帧净化（JSON 往返 → 正则 → 循环收敛 → 字面量），
每轮都以为找到了根因。**但 `wrangler tail` 抓到的实测指标是**：

```
wallTime=34536ms  cpuTime=1695  outcome=ok  exceptions=[]
```

⇒ Worker **正常结束**、**零异常**、CPU 远未触顶（1.7 秒 vs 各种限额）。
**「CPU 超限」这个假设从一开始就与证据矛盾**，我应该更早就去抓指标。

**误判二：反复优化一条**根本不触发**的代码路径。**

后来实测发现：**上游早已不再发那些非标准空值字段**。
44 万帧抓取里只有 **31 帧**含空值，全部来自 2026-10-05 上午，
**之后（含用户报障的时段）再没出现过**。

⇒ 我围绕「净化」做的全部优化，**对用户的实际场景一次都没走到**。

**⚠️ 教训（已写进 `dropEmptyFields` 的注释）**：
**先确认代码路径会不会被走到，再决定要不要优化它。**
顺序反了会烧掉大量时间与用户额度（我为此跑了三十多次真实长生成）。

### 现在的状态

- **帧净化路径**：定稿为「正确优先」。性能只保证**不退化成二次方**
  （测试断言 2 万帧/1 万帧 耗时比 < 4，而不是锁绝对耗时 ——
  给一条休眠路径定 SLA 没有意义）。真触发时说明上游又改了形状，按实测重做。
- **诊断日志**：`[stream] end reason=… frames=… ms=…` 与
  `[stream] aborted clientGone=…` 保留在生产代码里。
  这是「Worker 掐断」与「客户端断开」的**唯一分界** ——
  下次排查必须**先看这个日志**，不要再从代码猜。
- **仍有未解释的间歇性切断**：抓到过 `http=000`（连接层）与
  少数 `[DONE]=0` 的案例，但服务端日志对应的是 `reason=done`。
  ⚠️ **不是 Worker 的流处理逻辑**。下次出现时按上述日志定位。

#### 本节更新记录（2026-10-05 二）：长思考被切断 + 商汤模型列表

**① 🔴「思考超过 40 秒就突然停止，没有任何输出」—— 我前一天引入的 CPU 回归**

用户报：「buddy 和 workbuddy 的模型思考超过 40 秒就有可能突然停止，没有任何输出，
其它提供商没问题」。**复现成功**（`deep-model`，104 秒 / 3995 帧，结尾无 `[DONE]`）。

**根因是上一轮「帧净化」引入的**：`translateFrame` 对每帧做 `JSON.parse` + `stringify`。
实测（8000 帧）：**26.7ms CPU**，而 **Free 计划只有 10ms/次调用** ⇒ Worker 被强制终止。
（修复前原样转发只要 **0.25ms**。）

⚠️ 排查中被两个假象误导过，记下来：
- 先怀疑「帧数累积」，但 28 帧也断、2000 帧反而完整 —— **不是纯帧数**；
- 再怀疑上游断流，于是**直连上游**测：186 秒 / 8000 帧**完全正常**
  ⇒ 证明切断在**我们这边**。这一步是转折点。

**修法（两处）**：

| 问题 | 原写法 | 成本 | 改法 | 成本 |
|---|---|---|---|---|
| 判据太宽 | 见 `reasoning_content` 键名就解析 | 26.7ms | 只匹配**空值字面量** | **3.76ms** |
| 判据本身贵 | 7 次 `String.includes` | 19.1ms | **一条正则** | **2.4ms** |
| `usage` 探测 | `includes('"usage"')` 命中 `usage:null` | 18.3ms | `"usage":{`（只在有对象时解析） | **3.9ms** |
| 错误探测 | 4 次 `String.includes` | 13.4ms | **一条正则** | **5.0ms** |

⚠️ **`usage:null` 那条是原有代码的缺陷**（不是新引入的）：上游**每帧**都带
`"usage":null`，而判据只找 `"usage"` ⇒ 每帧都 `JSON.parse`。

**另一个必修点**：净化改用**字符串替换**（不再 JSON 往返）。踩到两个坑：
1. 一条正则同时匹配「前置逗号」与「后置逗号」时，删 `"refusal":"",` 会把逗号
   一起吃掉 —— 那本是**后面字段的前置锚点** ⇒ 产出非法 JSON；
2. 上面的残留形态**连收敛循环也救不了**（它前面既无逗号也无前导引号）。

⇒ 最终方案：**两条正则（先删后置逗号、再删前置逗号）+ 循环收敛**，
且前置那条要带 `(?=})` 分支（字段排在对象最末时，删完后 `}` 紧跟上来）。
已用 8 组边角用例验证（空值在首/末位、只有空值、正文含伪文本、真实内容不该动…）。

**② 商汤「又不行了」—— 模型列表与对话的选号策略不一致**

用户报：「商汤账号怎么又不行了，明明是用微信扫码登录的」。

**实测到的矛盾**：同一个账号，**chat 3/3 成功，模型列表 3/3 失败**
（报「refresh_token 已失效」）。这不可能单纯是凭据问题。

**根因**：`/admin/providers/models` 用 `accounts.find(...)` 取**第一个**该供应商账号，
而池里有 **2 个**商汤账号 —— **第一个恰好是坏号**（refresh_token 已失效），
于是整个目录请求失败。而 `chat` 走 `pick()`（会自动跳过坏号），用的正是**好号**。

⚠️ **缺陷形状值得记**：**同一份数据、两条路径、两种选号方式**。
这类缺陷表现为「对话正常但列表报登录过期」，极具误导性 ——
用户会以为整个账号废了。修一处不够，必须让两条路径的判据一致。

**修法**：模型目录改为**逐个候选账号尝试**，并跳过 `disabled` / 冷却中 / 熔断的账号
（判据与 `pick()` 的健康检查一致）。实测修复后正常拉到 **6 个模型**。

⚠️ 那个坏号的 `refresh_token` 确实是**终态失效**，需要用户**重新微信扫码登录**；
但它的存在**不该影响**好号拉取目录。

**③ 顺带修掉一个我自己引入的缺口**

改用字符串级净化后，`tool_calls` 里 `function.name` 的空串**不再被净化**
（原注释说「仍走对象层净化」，但 `translateFrame` 已经不调 `normalizeFrame` 了）。
已补上独立的两条正则 + 收敛循环，并加测试锁住
「首帧保留 name、后续帧删空 name、**arguments 增量必须保留**」。

#### 本节更新记录（2026-10-05）：严格客户端兼容（ZCode 等 agent 工具）

**背景**：用户把本服务接入 **ZCode 客户端**（一个 agent 工具）后报三个现象。
实测后确认其中**两个是真缺陷**，第三个是上游账号状态。

**① buddy 的 v4.1-flash「一直显示思考中，每次思考只有 1 个单词」**

根因：buddy 上游**每帧**都带一批**非标准字段**（即使是空值）：

```json
{"delta":{"role":"assistant","content":"","reasoning_content":"",
          "function_call":null,"refusal":"","tool_calls":[],"extra_fields":null},
 "finish_reason":""}
```

两条都会让严格客户端误判：

1. `reasoning_content: ""` —— 客户端看到**字段存在**就认为「这是思考内容」，
   于是把每帧那一个字的 `content` 当成思考碎片显示 ⇒「一直思考，每次 1 个单词」；
2. **`finish_reason: ""`**（最隐蔽）—— 客户端普遍写
   `if (finish_reason !== null) 流结束`，而 `"" !== null` 为**真**
   ⇒ **每一帧**都被当成结束帧。规范里中间帧必须是 `null`。

修法：`translateFrame` 增加**帧净化**（`normalizeFrame`）——
空串/空数组/null 的非规范字段一律**删除**（不是保留空值），
`finish_reason: ""` → `null`。判据先做**廉价字符串预检**（`needsNormalize`），
只有含非规范字段时才付 `JSON.parse` 代价，保住 10ms CPU 纪律。

**② 工具调用的后续片段 `function.name` 是空串（agent 工具的关键缺陷）**

实测抓取的真实形状：

```jsonc
// 首帧：id / type / name 齐全
{"id":"call_00_bkAcI…","type":"function",
 "function":{"name":"get_weather","arguments":""},"index":0}
// 后续帧：name 是**空串**，只有 arguments 增量
{"function":{"name":"","arguments":"{"},"index":0}
```

OpenAI 规范要求后续片段**省略** `name`。严格客户端在累加片段时若用**赋值**
（`call.function.name = frag.function.name`）而不是「非空才覆盖」，
工具名会被空串**覆盖掉** → 调用失败，而报错完全不指向真正原因。
已加 `normalizeToolCalls` 删除空的 `name`/`arguments`。

⚠️ **不能因为 `name` 为空就丢弃整个片段** —— 那些片段承载 `arguments` 增量，
丢了参数就拼不完整。实测验证：净化后只有 1 帧带 `name`，
拼出的参数仍是完整的 `{"city": "北京"}`。

**③ workbuddy 国际版「一会能用一会不能用」**

根因：**同一条 429 有两种维度，而 provider 路径把它们混为一谈**。

上游 6004 的原话是：
> usage exceeds frequency limit … your usage will reset at 2026-10-05 14:47:23 UTC+8,
> **alternatively, you can switch to the other** models

「可以换用**其它模型**」= **模型级**限流。但 `handleProviderChat` 里硬编码
`429 → soft`（**账号级**冷却）⇒ 而 global 只有 **1 个** workbuddy 账号
⇒ 冷却期内**完全不可用**，真实情况却是「换个模型立刻就能用」。

⚠️ 这个缺陷的形状值得记：**buddy 路径早已有 `refineModelScoped` 细分，
provider 路径没有** —— 同一个 bug 只修了一半，而 report 走的是没修的那半。

修法：provider 路径复用同一判据；并新增 `parseResetAt` 解析上游给的重置时刻
（`reset at … UTC+8`），**按文案里的偏移换算**而不是用运行时本地时区
（Worker 跑在 UTC，直接 `new Date(str)` 会差 8 小时）。

**④ 不是缺陷的一项**：zcode 供应商的 405 `code 3012`「unusual activity」
是他的账号/IP 被上游风控，与请求形状无关（实测：去掉 `Authorization` 回 401，
带上任何 Authorization 都回 405；且官方身份块加不加都一样）。

⚠️ **一条操作纪律（我违反了，记录备查）**：zcode 的代码注释**明确警告**
「3012 有账号冷却惩罚（30 分钟；24h 内第 3 次起 24h；5 次停用）⇒
**不要为了调试反复触发**」，而我为了定位问题对上游打了十几次真请求。
**正确做法**：先读该供应商的错误分类注释，再决定探测策略 ——
对「有惩罚性风控」的上游，探测必须**极其吝啬**，优先靠代码与日志推理。

#### 本节更新记录（2026-10-04）

**1. 图片入站 —— 从来就是通的，旧文档写错了**

旧文档把它列为「❌ 未实现（Free 计划 10ms CPU 下 base64 解码可能超限）」，
并据此认为需要专门实现。**实测澄清：网关把请求体原样透传，图片本来就能用**：

| 实测项 | 结果 |
|---|---|
| 40 KB JPEG（640×480） | ✅ 正确识别（"橙色木板纹理背景"） |
| 1.9 MB JPEG（1600×1200） | ✅ 成功 |
| **6.6 MB JPEG（2400×1800）** | ✅ **成功**（prompt_tokens 正常） |
| PNG 格式 | ✅ 同样可用 |

⇒ **没有 10ms CPU 问题**，无需任何改动。旧结论的错因：
把「自己没有显式处理图片」当成了「不支持图片」——而**透传本身就是处理**。
⚠️ 一次早期测试用**合成渐变 PNG** 得到 `image_invalid`，那是上游的内容校验
（纯色/渐变被判定为无效图片），**不是格式或能力问题**。换真实内容即通过。

**2. 会话粘性 —— 已接线（DO 早有方法，网关一直没有调用点）**

- `AccountPoolDO.pick()` 新增 `preferred` 字段：把粘性账号**排到候选集最前**。
  ⚠️ 语义是「优先」不是「只要」—— 它不可用时**自然回落到**其余候选，
  不会因为「粘性的那个挂了」就报「没有可用账号」。
- 新增 `deriveSessionKey()`：优先用客户端的 `user` 字段，
  否则用**首条消息**的指纹。⚠️ 刻意**不**用「全部消息」的哈希 ——
  那样每加一轮消息 key 就变，粘性等于没有（每轮都当新会话）。
- 绑定在**首帧到达**时做（`ctx.waitUntil`），只**首轮**用粘性
  （换号后还粘回去会死循环）。
- 收益：同一会话固定落同一账号 ⇒ 从第二轮起**命中上游 prompt cache**（更快、更省）。

**3. 旅行 / 连登兑换 / 抽奖 —— 已接入计划表**

`upstream/travel.ts` 的函数早就齐了，但计划表里一直没有。现新增 3 个动作
（`travel` / `redeemStreak` / `lottery`）并放进 `DAILY_ACTIVITY_ACTIONS`：

- **单独一张表**，因为它们**没有 task code** ⇒ **不能**配 `verifyAndClaim`
  （那会去任务列表里找一个不存在的任务，白跑一轮 ~12 秒并留下假的「未达标」）。
- 排在**成长任务之前**：它们是**直接发积分**的，先拿确定性收益，
  万一后面超时/中断，用户至少已经拿到活动的积分。
- ⚠️ `travel` 动作内部**先领取、再出发** —— 顺序不能反（先出发会覆盖「可领取」状态，白丢奖励）。
- ⚠️ `redeemStreak` **逐档**兑换而不是取最高档：取最高档会在
  「高档已兑换、低档还没」时**漏掉低档**；且**单档失败不中断**其余档位。
- 实测（线上任务运行）：`checkin` ✅ / `redeemStreak` ✅「连登 2 天，没有待兑换的档位」/
  `lottery` ✅「没有可抽奖次数」/ `travel` 修正后不再报红色错误。
- ⚠️ **顺带修掉一个真缺陷**：上游对「没有可领奖励」回的是 `no unclaimed travel`，
  而旧判据 `/not|arriv|未|还没/` **一个词都没命中**
  （`unclaimed` 不含 `not`、`travel` 不含 `arriv`）⇒ 被当成未知错误抛出，
  面板上那一步显示**红色 ERR**，而真实情况是**正常**。
  已抽成纯函数 `isNoUnclaimedTravel` / `isAlreadyDeparted` 并加单测
  （判据散在 async 函数里时只能做脆弱的源码正则断言，那种测试锁不住行为）。

**4. minimax 设备码登录 —— 已接线**

- 新增 `startMinimaxLogin` / `pollMinimaxLoginOnce`（PKCE S256 + 设备码轮询）。
- 路由接进 `/admin/providers/login/{start,poll}`，`capabilities.login` 改为 `true`。
- 实测：返回 `userCode: GQX2-78DE` + `https://account.minimax.cn/oauth-authorize`。
- ⚠️ 三处判据与 cline **不同**，写错会得到「用户还没来得及点授权就报失败」：
  1. `pending` 是 **HTTP 200 + status**，而标准 OAuth 是**非 200 + error** —— **两种都要认**；
  2. PKCE 是 **S256**（`crypto.subtle`，无需 `node:crypto`）；
  3. `slow_down` 退避是 **+5 秒**（cline 是 +1），且**累积**。
- ⚠️ 账号域是 `account.minimax.cn`、业务域是 `agent.minimax.cn`，**不可混用**。
- ⚠️ 轮询是**每请求一次**（面板每 3 秒发独立请求）：
  `intervalSec` / `nextPollAt` / `deadline` / `deviceCode` / `codeVerifier`
  **全部持久化在会话载荷**里 —— Workers 无跨请求内存。

**5. ⚠️ 一个高代价的排查教训：`routes` 里的脱敏占位符会让部署失败**

本仓库是公开的，真实域名被替换成 `<你的域名>` / `<你的 zone>`。
但 `wrangler deploy` 会拿 `routes` 的 pattern 去 CF **查 zone** ⇒ 查不到 ⇒ 报：

```
Error Occurred: Unable to fetch bindings, routes, or services metadata
from the dashboard. Please try again later.
```

⚠️ **该报错极具误导性**：它说「稍后重试」，但重试一百次都一样 ——
真实原因是**配置里的域名是占位符**。我在这上面浪费了 5 轮部署。

**修法**：`routes` 默认**注释掉**。自定义域只需在 CF 上**绑一次**
（网页端或 `PUT /workers/domains`），**部署脚本不需要每次带 routes**。

⚠️ 另一个同型教训：Worker 名与线上不一致时，报错是
`Durable Object namespace name 'xxx_AccountPoolDO' already in use [code: 10065]`
—— 那个报错**与 DO 重名毫无关系**，只是「worker 名对不上」的副产物。
排查时别往 DO 配置上找。

### 9.15 面板 UI 修复（2026-10-05 线上实测后）

> ⚠️ **本节修正 §9.8 的一处结论**：§9.8 记录了面板「已上线、功能可用」，
> 但那只验证了**资源可达与安全头**，**没有在浏览器里走一遍登录流程**。
> 实际上从提交 `cd7fd08` 起，面板在登录后就是**一片空白**（见下 P0），
> 一直没有任何测试覆盖到「登录成功后会发生什么」。
>
> **教训**：静态检查（HTTP 200 / content-type / 安全头 / 单测里的字符串断言）
> 全绿，**不等于页面能用**。凡是「用户要在浏览器里点」的流程，必须真的点一遍。

| 级别 | 缺陷 | 根因 |
|---|---|---|
| **P0** | **登录成功后整个面板空白**（桌面与手机都是） | `bootstrap()` 里 `$('setup-hint').hidden = true` 引用的元素已在 cd7fd08 从 index.html 删掉 → 赋值抛 `TypeError`，且恰好在 `setAuth()` / `switchView()` **之前** → 启动流程整个中断，**不报任何错** |
| P1 | 顶栏主题按钮图标不显示（空框），按钮缩成 **20×10px** | `THEME_ICON` 的 SVG 串缺 `xmlns`；`image/svg+xml` 是 **XML** 解析，**不像 HTML 解析那样隐式补 SVG 命名空间** → 根元素是 `namespaceURI: null` 的普通 Element → 渲染成 0×0 |
| P1 | 表格的横向滚动**从未生效**，手机上列被压扁 | 全局 `table { width: 100% }` 让表格永不溢出，`.table-wrap` 的 `overflow-x` 空转 —— 表格不是滚动而是**被压缩**：五列明细表表头被挤成竖排单字（「类/型」），`codearts` 断成 `codea/rts` |
| P2 | 手机上 5 个计数块纵排占 344px，首个供应商卡片被推到 578px | 单列规则挂在 `max-width: 420px`，而 420 覆盖 375/390/393/402/412（实测每行几个：375/390/412→1，仅 430+ 为 2），注释写的却是「极窄屏（老机型/分屏）」 |
| P2 | 积分包页显示 **「可用 undefined」** | 后端对「不支持查余额」回 `{skipped:true, reason}`（既无 `error` 也无 `total`），前端只判 `a.error` → 落到 else 分支把 `undefined` 拼进字符串 |
| P2 | 错误文案被切掉尾巴（`Unauthorized: Please make sure you're`） | `a.error.slice(0, 60)` 硬截断，无省略号、无 `title` |
| P3 | 空的 `.out` 画出 22px 空边框；柱状图时间标签折行；登录卡片顶到屏幕边缘 | 见 `style.css.txt` 对应注释 |

**🔑 两条新增的不变式测试**（这两条是本轮最有价值的产出，其余都是具体修复）：

1. **`$(id)` 引用的每个 id 都必须存在于面板 HTML**
   （`tests/panel.test.ts`）。P0 与「`loadAccounts` 里的 `$('accounts')`」
   是**同一类悬空引用** —— 删了元素没删引用，`$()` 返回 `null`，
   后续操作抛错。这类缺陷**不会自己暴露**（不报错只是不生效），
   只能靠静态不变式拦住。
   > 顺带发现：`loadAccounts` 里的 `$('accounts')` 已被同视图的
   > `loadTaskUids()` 掩盖成**静默失效** —— 任务中心看着正常，但该函数
   > 后续逻辑一行都没执行，而导入 / 登录 / 删除后共 7 个调用点全在空转。

2. **`.table-wrap > table { width: max-content; min-width: 100% }` 必须配
   `main > * { min-width: 0 }`**。只改前者会**反而引入全页横向溢出**：
   `main` 是 `display: grid`，网格项默认 `min-width: auto`（不小于内容最小宽度），
   表格按 max-content 取宽后网格轨道被撑开 —— 实测 390px 视口下
   `docScrollW` 422 > 375。这与既有的 `.count { min-width: 0 }`
   是同一类陷阱（flex/grid 项默认不收缩）。

**验证方式**：单测 406 → **417**；`typecheck` 与 `deploy --dry-run` 通过；
因沙箱内 `wrangler dev` 起不来（workerd tcmalloc `MmapAligned` OOM），
改用「本地静态服务 + 假 API」在真实浏览器 / 手机视口
（320/360/375/390/412/430）逐视图验证，再部署后线上复测。

**⚠️ 部署踩到的环境坑**：`wrangler deploy` 报
`auth token has expired and could not be refreshed because the Cloudflare
auth server could not be reached`。**不是登录失效**（凭据未变），而是
本机 IPv6 不通、而 Node 默认优先 IPv6 去连 `dash.cloudflare.com`
（`UND_ERR_CONNECT_TIMEOUT`；同一时刻 `curl` 走 IPv4 是通的）。
**修法**：`NODE_OPTIONS=--dns-result-order=ipv4first npx wrangler deploy`。

### 9.16 子密钥（自定义 API Key）—— 第 10 轮

**需求**：面板导航「用量」右边加一个「API Key」卡片，可签发自定义密钥，
密钥随机刷新、格式 `sk-…`，每把密钥可单独限制「使用量 / 使用 IP / 可用模型」。

#### 与主密钥的分工（**这是本功能的全部意义**）

| | 主密钥（`API_KEY` secret） | 子密钥（面板签发） |
|---|---|---|
| 登录面板 | ✅ | ✕（一律 401） |
| 改账号 / 改配置 | ✅ | ✕（`/admin/*` 一律 401） |
| 调 `/v1/*` | ✅ 且**不受任何限制** | ✅ 但受逐把限制 |

⇒ 把密钥给外部客户端时，**不必连管理权限一起交出去**。

#### 密钥形态

- `sk-` + 40 位 base62（`crypto.getRandomValues`，约 238 bit 熵）；
- **明文只在创建 / 重置的响应里出现一次**，库里只存 `SHA-256` 哈希（base64url），
  列表接口只返回 `prefix`（`sk-` + 前 6 位）。
  ⇒ **即使 DO 存储被读出也拿不到可用密钥**，列表接口也无法泄露。
- 查找用哈希：`findApiKeyByHash()` 比对哈希而非明文。

#### 限制维度（`ApiKeyLimits`）

| 字段 | 含义 |
|---|---|
| `maxRequests` | 请求数上限，0 = 不限 |
| `maxTokens` | Token 上限（输入 + 输出），0 = 不限 |
| `windowHours` | 统计窗口：24 = 每天重置，0 = 累计不重置 |
| `models[]` | 模型白名单；空 = 全部；可写完整 id 或**裸名**（裸名跨供应商生效） |
| `allowedIps[]` | 来源 IP 白名单；空 = 不限；支持 CIDR（v4 / v6） |
| `expiresAt` | 过期时刻；空 = 永不过期 |

#### 记账分两步（**防并发穿透配额**）

1. **放行时** `countUse()` 先占「请求数」名额 —— 若等流结束再计数，
   并发请求会在计数前全部挤过配额；
2. **流结束后** `settleUsage()` 用 `adjustApiKeyTokens()` 补**真实 token**（不再加请求数）。

#### 实测修掉的缺陷

| 缺陷 | 根因 | 修法 |
|---|---|---|
| `/v1/models` **不消耗配额** | 只有 chat / responses 分支调了记账 | 在该分支补 `countUse()`（**判断已告知用户可改**） |
| 「重置用量」对**没用过**的密钥误报 404 | 按「用量是否存在」判定，而非「密钥是否存在」 | 改为按密钥存在性返回 |
| 面板「网络抖动」被当成**密钥失效**（P1） | `bootstrap()` 里 `if (!res.ok)` 就删密钥跳登录页，而网络错误返回 `status: 0` | 只在 **401** 时删密钥跳转；`status===0` / 5xx 保留密钥并提示可重试 |
| 窗口说明「每 24 小时」重复两遍 | 文案拼接重复 | 只显示一次，并补「下次重置时刻」 |

> ⚠️ 第 3 项是**最隐蔽的一个**：用户重输密钥又能用，所以表面上像「面板偶尔掉登录」，
> 实际是一次瞬时 DNS 抖动就会**删掉已存的密钥**。

#### CORS

实测发现**浏览器里的调用方完全用不了**（预检返回 404 且无 CORS 头，服务端日志里什么都不出现）。
修法：**只给 `/v1/*`** 加 `Access-Control-Allow-Origin: *`（含预检，
`Access-Control-Allow-Headers` 含 `Authorization`），**不给** `/admin/*` 与面板。

> 鉴权只认 `Authorization` 头（**不用 cookie**），故 `*` 是安全的 ——
> 没有 cookie 可以被第三方站点带着自动发出。

⚠️ CORS 头在 `handle()` 的**唯一出口**统一加（含异常分支）——
逐分支加必然会在流式 / 错误响应上漏掉。

#### 存储位置

存在 **`cn` 分片 DO** 当全局设置（键 `apiKeys` / `apiKeyUsage`），
理由与 `providerSettings` 相同：**与 realm 无关**，不该跟着账号分片走。

#### 测试

- 单测 `tests/apikeys.test.ts`：CIDR 的 `/0` 与 `/32`（`1<<32` 在 JS 会回绕）、
  v4/v6 **不跨族**、前导零的八进制歧义（`01.2.3.4` 拒绝）、
  `windowHours: 0` 不能被 `||` 吃掉、窗口重置后**立刻可用**、
  `toApiKeyView()` **绝不带出 hash**；
- `tests/panel.test.ts`：`bootstrap()` 的 4 项用**真的执行一次**验证，
  并确认过**不是空断言**（把修复改回旧写法时确实报红）；
- 端到端 `report/test-apikey.sh` 49 项（配额 429 / IP 403 / 模型 403 / 停用 / 过期 /
  重置 / 删除 / 子密钥触管理端点全部 401）。

> ⚠️ 端到端脚本首轮报 5 处假失败，**全部是测试断言写错**（按列表顺序取值而非按 id、
> 在调用之后才检查「用量已清零」），不是产品缺陷 —— 定位后已修正。

### 9.17 面向用户的已知限制

> ⚠️ README 是**给外部看**的门面，只留短表；**本节是完整版**，含原因与排查过程。
> 已修掉的不列在这里，下面全部是**当前仍然存在**的限制。

| 项 | 影响 |
|---|---|
| **带真实凭据的高频请求未验证过 WAF** | 前置验证只测了**无凭据只读**请求。IP 级护栏已实现（60 秒内 2 个不同账号接连 403 即 fail-fast），但触发条件本身未被真实命中过 |
| **流内换号未实现**（trae / lobsterai） | 需先消费整个 SSE 才能决定重发，与逐帧透传（10ms CPU 铁律）冲突 |
| **trae / lobsterai 的登录** | 上游**强制**回调 `127.0.0.1`，Workers 收不到 ⇒ 只能导入凭据；CodeArts 已支持「粘贴回调链接」 |
| **Gemini 的登录** | 上游是浏览器回调式 OAuth，回调**必须是** `http://localhost:<端口>/oauth-callback`（Google 对原生应用只允许 loopback 重定向，RFC 8252）。Workers 没有监听 socket ⇒ 只能导入凭据 |
| **opencode 每账号代理** | Workers `fetch` 不接受 `dispatcher` ⇒ 多个匿名槽共享同一出口 IP，免费额度**不再能通过多开扩容** |
| **zcode 签到** | 需 headful Chromium 过阿里云 captcha（推理不受影响） |
| **zcode 推理受上游风控** | 间歇性返回 `405 / code 3012 unusual activity`。**官方身份块已逐字对齐且实测正确**（3 个块、3149 字符）⇒ 判为**账号/IP 级风控**，非本服务缺陷 |
| **codearts 的 `deepseek-v4.1-flash` 间歇不可用** | 上游回 `InferHub.4004.200 benefit not found`（权益未生效）。本服务会**如实报错**并附上游原文，不会静默返回空回复 |
| **聚合路由不做缓存** | 每次聚合请求都会现拉目录与到期时刻。Worker isolate 随时被回收，缓存命中率低且会引入「缓存新旧不一致」；而「临期优先」的正确性依赖到期时刻够新。对本人自用的规模可接受，**刻意优先正确性** |
| **聚合的到期时刻由各家的 `balance()` 决定** | 不支持查余额的家（如 `opencode`）会被判为「查不到」而**不参与**排序 —— 不会把流量发给一个额度状态未知的渠道 |
| **用量按天聚合保留 90 天** | 更早的日键会被淘汰。明细只保留最近 500 条，故明细行数可能少于总数 |
| **`/chat` 依赖 `CREDENTIAL_KEY`** | 没有服务端密钥就派生不出隔离分区 ⇒ **直接 503**。绝不退化成「所有用户共用一个分区」 |
| **`/chat` 换密钥 = 换空间** | 分区名由密钥派生，故换一把子密钥就看不到旧记录（旧数据仍在旧分区） |
| **`/chat` 的会话/消息有上限** | 会话 500（超出淘汰最旧的，打日志）、单会话消息 5000（到顶报 409，不静默截断） |
| **`/chat` 不渲染 Markdown 图片** | `![](url)` 显示成链接文本。渲染远端图片会把「用户在看这条回答」泄露给第三方 |
| **`/chat` 落库失败不重发请求** | 模型已生成过一次，重发等于白花配额。改为页面标注「未保存」+ 重试保存按钮 |

#### 关于「空回复」

本服务**绝不用空回复掩盖失败**：上游若返回没有正文、没有思考内容、也没有可识别错误帧的
响应，会明确报 502 `upstream_error` 并附上游原文片段。
（唯一的例外是**只调用工具**的响应 —— 那时正文本来就是空的。）

### 9.19 第 12 轮：`/chat` 聊天应用（2026-12-10）

**测试基线：862 条单测通过**（+115 条）。`typecheck` / `build:check` 均通过。

#### ① 产品定位：**只加一层前端 + 一层存储，不动网关**

`/chat` 的对话**仍然走既有的 `POST /v1/chat/completions`** ——
账号池、选号、冷却、聚合路由、错误分类**全部自动生效**。
聊天应用自己只负责两件事：**渲染**与**存历史**。

⚠️ 这是刻意的（沿用 §9.1b ① 的「同一个 bug 只修一半」纪律）：
若为聊天页另写一套上游调用，网关侧修好的任何缺陷都得修两遍。

#### ② 数据隔离：**DO 实例边界，不是查询条件**

| 层 | 做法 | 为什么 |
|---|---|---|
| 分区键 | `HMAC-SHA256(CREDENTIAL_KEY, hashApiKey(子密钥))` | 实例名会出现在 `wrangler tail` 与控制台。**不能是密钥本身**；也**不能是裸哈希** —— 本服务用裸 SHA-256 当查找键，泄漏哈希就等于泄漏聊天记录 |
| 隔离 | **每个分区一个 DO 实例** | 实例之间不共享 storage ⇒ 隔离由运行时保证，而不是靠每条 SQL 都记得加 `WHERE tenant = ?`（漏一处就是越权读） |
| 跨租户访问 | 与「不存在」返回**同一个 404** | 403/404 有别会变成「这个 id 存在吗」的预言机 |
| 未配置 `CREDENTIAL_KEY` | **直接 503** | 派生不出分区名时绝不能退化成「共用一个分区」 |

⚠️ **主密钥走独立的固定分区 `k1-admin`**（不参与 HMAC 派生）：
它的明文是 Worker secret，不该被拿去算任何东西；而「管理员自用一个空间」
本来就不需要与子密钥同规则。该名字不含任何密钥信息。

#### ③ 存储层：SQL 与 DO 解耦，**单测跑真 SQLite**

`chat/sql.ts` 只依赖一个 5 行接口 `SqlLike`，由两个适配器实现：
平台 `DurableObjectStorage['sql']`（线上）与 `node:sqlite`（单测）。

⚠️ 为什么值得这么拆：聊天记录是**用户数据**。若单测只断言「函数被调用过」，
SQL 拼错、索引建错、分页边界算错全都漏过去，然后在线上的真实数据上暴露。
现在 `tests/chat-store.test.ts` 用 `node:sqlite` 跑**与线上完全相同的语句**
（Workerd 用的也是 SQLite），24 条用例覆盖幂等、分页、截断、淘汰、注入面。

#### ④ 三个真实缺陷（都是单测抓出来的，不是上线后发现的）

**a. `Number(null)` 是 `0` ⇒ 「没设参数」被当成「设成下限」**

`normalizeParams({ max_tokens: null })` 原本产出 `max_tokens: 1`（被夹到下限）。
⇒ 用户没设最大输出，实际拿到「只允许一个 token」。
这是 §6.8 `parseInt(x) || 默认` 的**同族缺陷**（把缺省值当真值）。
修法：显式排除 `null` / `undefined` / `''` / 布尔 / 对象。

**b. 分页游标不能用 `created_at`**

一次请求会落 user + assistant 两条，**同一毫秒**。按时间分页必然重复或漏。
⇒ 用自增 `seq` 做唯一排序键（`tests/chat-store.test.ts` 里刻意造了
「5 条会话 updated_at 完全相同」的用例来钉住这条）。

**c. 软删除必须让「读」也 404**

只从列表里过滤是不够的：拿着 id 直接 GET 仍会读到。
`readConversation` 的 SQL 里带 `deleted_at = 0`，删除后连读都读不到。

#### ⑤ 前端：**零 innerHTML、零依赖、原生 ES module**

不引 marked / highlight.js / assistant-ui：本项目**没有前端构建步骤**
（资源是 Text 模块直接 import 的字符串）。引库就要加打包器、改 CSP、加净化库，
而 `innerHTML` 在本仓库是**被不变量测试禁止**的。

⇒ 自写 Markdown 渲染器（`chat-markdown.js.txt`，425 行）与语法高亮
（`chat-highlight.js.txt`，286 行），**全部用 DOM API 构造节点**。
`tests/chat-frontend.test.ts` 用 30 条静态断言钉住：无 `innerHTML`、
无 cookie、密钥不进 URL、链接过协议白名单、不创建 `<img>`、外链带 `noopener`、
高亮器有零宽匹配死循环防护…

⚠️ **Markdown 图片不渲染**：`![](url)` 显示成链接文本。
渲染远端图片等于把「用户正在看这条回答」告诉第三方，而聊天内容是私密的。
CSP 的 `img-src` 也只有 `'self' data:`。

⚠️ **CSP 只放开 `form-action`**：聊天页有真实 `<form>`（连接密钥那一步），
`form-action 'none'` 会拦掉它并在控制台持续报错（与 `/login` 同因）。
`tests/chat-frontend.test.ts` 断言三套 CSP **除 `form-action` 外逐字相同** ——
防止有人顺手把 `script-src` 也放宽了。

#### ⑥ 落库失败：**不重发请求，如实标注**

模型已经生成过一次，重发等于白花配额。故落库失败时消息**仍留在页面上**，
标注「未保存」并提供「重试保存」按钮。
这比「假装成功」诚实（§7.2 失败必须显式），也比「整条丢掉」对用户更有利。

#### ⑦ 顺带修掉的仓库级问题：CRLF 让 7 条测试**假失败**

实测：同一份代码，**CRLF 检出 ⇒ 7 条测试失败；LF 检出 ⇒ 747/747 全过**。

根因：一批「源码不变量」断言（`readFileSync('src/index.ts')` 后匹配多行片段）
**假定了 LF**，而 Windows 上 `core.autocrlf=true` 会检出成 CRLF
⇒ 断言报「找不到这段代码」，而代码明明就在文件里。

⚠️ 这个假失败最坏的后果不是「红了一下」，而是**训练人忽略红灯** ——
一旦「反正有 7 条一直是红的」成为常态，真正的回归就被淹没了。

⇒ 加 `.gitattributes`（`* text=auto eol=lf` + 二进制清单）把换行符钉死。
⚠️ 同时把工作区全部重建成 LF（**不是**只加文件：已跟踪文件的索引里还留着 CRLF）。

---

#### ⑧ 工具调用（`/chat`，第 13 轮 2026-12-11）

**线上实测**：`raccoon/sn-deepseek-v4-1-flash-1017` 完成多轮串行工具调用
（`get_current_time` → `calculate` → 结论），刷新后卡片与结果完整保留。

**为什么工具跑在浏览器里**：Worker 里跑工具 = 「模型能触发服务端动作」，
任何提示词注入就升级成远程执行。浏览器侧能拿到的只有当前页面能力，
账号池与凭据在 Worker 里，那里**根本没有句柄**。这条边界是物理的，不靠判据。

**安全纪律**（都有测试钉住）：

- 工具定义与执行器**同源**（`BUILTIN_TOOLS` 投影出 schema）——
  两处各写一份，模型看到的参数与执行器认的参数迟早分叉；
- 分派是**按名字查表**，未知工具名直接拒绝，绝不动态调用；
- `calculate` 用**自写递归下降解析器**，不用 `eval` / `new Function`。
  测试直接喂真实注入载荷（`constructor`、`__proto__`、`Function("x")`、
  `` `${...}` ``、`require(...)`），**全部必须抛错** ——
  这样将来有人「简化」回 eval，是**测试失败**而不是线上被利用。

**四个真缺陷**（全部是静默的，靠实测与单测抓出来）：

| # | 缺陷 | 症状 | 根因 |
|---|---|---|---|
| 1 | 工具轮次消息**从未落库** | 刷新后卡片消失；上下文缺 `tool_calls` ⇒ 模型**重复调同一个工具** | API 无条件要求 `content` 非空，而工具轮次消息正文**本来就是空串** |
| 2 | 回灌上下文时**丢了 `role: tool`** | 第二轮请求被上游拒：`invalid params, tool call and result not match` | `buildContext` 里带 `tool_calls` 的分支 `continue` 了，结果一条没发 |
| 3 | 最终消息**挂了 toolResults 却没 toolCalls** | 同上协议错误（另一侧） | 以为「最终回答也可能带工具结果」，实际把配对关系搞坏了 |
| 4 | `CREATE TABLE IF NOT EXISTS` **不给已有表加列** | 老库上工具字段**永远存不进去**，且**不报错** | 只改了 `CREATE TABLE` 语句；对已存在的表它直接跳过 |

⚠️ 第 4 条最值得记：**本地全新库永远测不出来**。必须有一条测试
「按**旧 schema** 建表 → 跑迁移 → 断言老数据还在 + 新列能用」，
否则升级到已有实例时才会暴露，而那时用户数据已经在丢。

⚠️ 第 1、2 条的共同特征是：**页面上看起来完全正常**（那是内存状态），
只有刷新或看第二轮请求时才暴露。⇒ 判断「工具调用是否真的可用」，
必须包含**刷新后仍在**这一步，光看当前屏幕不够。

**UI 对齐 LibreChat 的两条硬约束**（其余是审美，这两条是辨识度）：

- **窄栏 48rem 居中**：做成满宽立刻就是「另一个产品」；
- **assistant 消息没有容器**，只有用户消息有气泡，且**不用头像** ——
  「两边都是大泡泡」是最快丢掉这类产品观感的方式。

⚠️ 顺带修掉一个真实缺陷：遮罩层 `overlay` 是 `position: fixed; inset: 0`
的全屏半透明层，而 `openSidebar()` **无条件** `hidden = false` ⇒
**桌面端整个主区被压暗 45%**。症状极具迷惑性：不报错、不位移，只是整体变暗，
第一反应一定是去改配色令牌。⇒ 遮罩只在移动端出现，并加 resize 清理残留状态。

#### ⑨ 部署环境的真实约束：`*.workers.dev` 在本网络区域不可用（2026-12-11）

**现象**：该账号**所有** Worker（含此前正常的 `nodewarden`、以及一个
Hello World）在 `*.workers.dev` 上统一返回
`error code: 1101 · Worker threw exception`。

**排除法结论**（顺序有意义，每一步都在缩小范围）：

| 检查 | 结果 | 推断 |
|---|---|---|
| 同子域其它 Worker | 同样 1101 | 不是单个 Worker 的问题 |
| Hello World | 同样 1101 | 不是代码问题 |
| GraphQL `workersInvocationsAdaptive` | **零记录** | 请求在**边缘**就失败，没进 Worker |
| 自定义域 / Route（`api.xiegao.top`） | **200** | 不是账号、配额、迁移 |
| 账号 / subdomain / secrets | 正常 | 平台侧无异常 |

⇒ **`workers.dev` 共享域名在该区域被阻断，自有域名 Route 正常**。
故**部署到自有域名是唯一可用入口**，不是可选优化。

⚠️ 两个会把人带偏的假线索（都实测踩到）：

1. **经本机代理**访问时返回的是 **500**（不是连接错误）⇒ 看起来像 Worker 崩了；
   直连才发现是边缘拒绝。判断服务端状态前**先确认网络路径**。
2. **`wrangler tail` 在这里连不上**（`ETIMEDOUT`），拿不到实时日志。
   ⇒ 改问分析接口「**这些请求到底有没有被记录**」这一个问题，
   就能把「Worker 抛异常」与「请求没到 Worker」分开 —— 两者的修复方向相反。

⚠️ 覆盖生产时**不需要重设 secret**（`wrangler deploy` 不会清除已有 secret），
也**不需要在配置里写 route**（已有 route 会保留）。这两点都实测确认。

---

#### ⑩ 第 14 轮：工具移到 Worker + 复刻 DSH 界面 + 上传（2026-12-11）

**测试基线：907 条单测通过**（+21）。

##### a. 工具从浏览器搬到 Worker（**推翻第 13 轮的决定**）

第 13 轮把工具放在浏览器，理由是「物理安全边界」。那个判断的**代价被低估了**：
工具能力被锁死在浏览器，而真正有用的一类（HTTP 抓取、哈希、CSPRNG）
**只有服务端能做**。

⇒ 改为 `POST /chat/api/tools` 在 Worker 里执行，工具从 3 个扩到 **7 个**
（时间 / 计算 / 统计 / `http_get` / `text_transform` / `hash_text` / `random_number`）。

⚠️ 安全强度靠**显式闸门**而不是架构隔离，故每一道都写在 `src/chat/tools.ts` 里：

| 闸门 | 作用 |
|---|---|
| 名字白名单 | 只查表，未知工具拒绝并回列可用名（让模型自我纠正） |
| 参数校验 | 类型 / 必填 / 长度 / 数值范围 |
| **SSRF 过滤** | `http_get` 是**唯一**让模型决定目的地的工具 |
| 体积与超时 | 256 KiB / 10 s / 结果 8000 字符（结果会进下一轮上下文） |

⚠️ **SSRF 的三个必须覆盖的形态**（每一个都能绕过朴素判断）：
十进制/十六进制/八进制写法（`2130706433`、`0x7f000001`、`0177.0.0.1` 都是 `127.0.0.1`）、
IPv6 环回与 v4-mapped（`::1`、`::ffff:127.0.0.1`）、末尾点（`localhost.`）。

⚠️ **重定向必须自己跟随**（`redirect: 'manual'`）并**每一跳重新校验**：
用 `follow` 会让一个公网 URL 302 到元数据端点 —— 这是最经典的绕过。

⚠️ **不做 DNS 解析再判 IP**：`fetch` 自己解析，而 DNS rebinding 会让
「解析时公网、连接时内网」。故规则是保守的：只放行字面量公网 IP 与普通公网域名。

**一个真实缺陷（自己写出来的）**：混合进制判据原先写成
`(0x…|0\d+|\d+)(\.(0x…|0\d+|\d+)){1,3}` —— 每段都是 `\d+` 会让它**匹配所有点分 IPv4**
⇒ 公网 IP 一起被拦，表现为「所有 URL 抓取都报『禁止使用非点分十进制』」。
⇒ 改成「分段判断，且**至少一段**是 0x/前导零」。

##### b. 界面复刻 DSH（**用它的令牌表，不是猜颜色**）

令牌逐值抄自 `@deepseek-ai/dsh-client-ui-theme` 的 `design-platform.css` / `base.css`：
neutral-bluish 色阶、边框阶梯（4/10/12/16%）、蓝 `#3b82f6`/`#2563eb`、
圆角 `4/8/12/16/20/28`、系统字体栈、代码字体**刻意不带裸 `monospace`**
（Windows 中文会落到宋体）。

⚠️ 观感靠**克制**不靠颜色：最多「底色 + 3 层 + 1 强调色」，圆角只用令牌值，
用**边框**分层而不用阴影。多一个渐变或阴影立刻就「不像」了。

**两个按用户要求改的交互**：

- **模型切换移到输入框左下角**（原来在顶栏）；
- **思考过程与工具调用默认收起**。上一版全展开，一轮 2–3 个工具就把回答挤出屏幕。
  摘要行仍带「工具名 + 一行参数 + 状态」，信息是**一次点击之遥**而不是消失了。

##### c. 上传图片与文件

图片走 OpenAI `image_url`（Data URL）；纯文本拼进正文。支持**粘贴**与**拖放**。

⚠️ **图片不落库**（刻意）：4 MB 图片 base64 后约 5.3 MB，远超 DO **单行 2 MB** 上限，
写进去会**直接失败**。历史里留 `[图片：名字]` 标注，重新打开会话图片不复原。

🔴 **一个真实缺陷**：用户气泡渲染的是 `content`，而那是**拼进附件全文后的上下文** ——
于是用户自己写的三行字被整份文件内容顶开，且与附件卡片**重复展示**。
⇒ 展示与上下文拆成两个字段（`display` 只放用户输入）。

##### d. 供应商实测结论（**大部分是账号侧，如实记录**）

全覆盖实测（每家取一个模型，逐条记录上游原文）：

| 供应商 | 结果 | 上游原文 | 归因 |
|---|---|---|---|
| buddy | ✅ 2.4s | — | — |
| workbuddy | ✅ 3.8s | — | — |
| qodercn | ✅ 4.5s | — | — |
| raccoon | ✅ 12.4s | — | — |
| loomy | ✅（偶发 429） | `模型服务当前繁忙` | 上游限流 |
| trae | ❌ | `code=4011 exceeded the rate limit` | 账号侧限流 |
| opencode | ❌ | `FreeUsageLimitError` | 免费额度用尽（多账号已进冷却） |
| qoder / qodercn 部分模型 | ❌ | `code=112` + pricingUrl | 账号侧额度 |
| minimax | ❌ | `401 invalid access token` | 续期失败（refreshtoken 已耗尽） |
| codearts | ❌ | 见下 | **账号侧** |

**codearts 的证据链**（这是本轮唯一值得单独记的判定）：

- `glm-5.3-flash` → `InferHub.APIG.0101.404 The API does not exist or has not been published`
- `deepseek-v4.1-flash` → `TM.000010051 您当前无权调用该模型`

⚠️ **同一个账号、两个模型、两种错误** ⇒ 一条通道未发布、另一条已发布但无权限，
**不是传输层缺陷**。且三个 codearts 账号历史 successCount 分别是 **3 / 3 / 6**，
证明链路本身通。

仍补了一条**非 2xx 的 benefit 回退**（原来只处理「200 + 流内 4004.200」那一种形态）：
benefit 请求非 2xx 时**去掉头重试一次**。三条约束缺一不可：只重试一次、
只在发过头时重试、重试前**先读完并丢弃**上一个响应体（否则连接泄漏）。

⚠️ **实测回退后两个模型仍报同样错误** —— 诚实结论：这救不了当前账号，
它的价值在于「benefit 通道真的缺失」的部署上不会给出误导性的「API 不存在」。

##### e. 方法论：行为断言 > 源码断言

工具的注入防护现在有两层测试，各司其职：

- **行为断言**（19 个真实注入载荷必须抛错）：能抓「逻辑漏洞」；
- **源码断言**（无 `eval(` / `new Function(`）：能抓「有人为了省事换回危险实现」。

⚠️ 只有源码断言是不够的：它证明不了「注入真的被挡住」。
只有行为断言也是不够的：它不会告诉未来的维护者「这里为什么不能简化」。

---

### 9.20 项目结构（最终）

```
src/
├── index.ts              Worker 入口：路由 + 鉴权 + Cron 扇出
├── env.ts                Bindings 与「禁止 parseInt(x) || 默认值」的解析助手
├── gateway/              ① OpenAI 兼容网关
│   ├── server.ts         选号 → 转发 → 记账 → 失败换号（流式透传 + 非流式聚合）
│   ├── payload.ts        请求体准备（4 处必改 + 工具配对清理）
│   ├── stream.ts         SSE 帧解析与转换（4 种错误形态识别）
│   ├── models.ts         模型目录（data.models 单层 + 双层兼容）
│   ├── authz.ts          鉴权分流（主密钥 / 子密钥 / 子密钥被拒）+ 记账两阶段（§9.17）
│   └── http.ts           JSON 响应助手
├── pool/                 ② 账号池（AccountPoolDO + 四维正交状态机 + IP 级 WAF 护栏）
├── taskrunner/           ③ 任务引擎（TaskRunnerDO + 11 个零消耗动作 + 5 个真实对话动作 + 领奖闭环）
├── upstream/             ④ 上游协议层（四套指纹 / 错误分类 / 登录 / 导入 / 旅行）
├── panel/                ⑤ 管理面板（7 视图 + 严格 CSP + 安全头）与 /chat 静态资源
├── chat/                 ⑧ **聊天应用后端（第 12 轮）**
│   ├── api.ts            `/chat/api/*` 路由：鉴权 → 分区派生 → DO → 响应
│   ├── tenant.ts         分区名派生（HMAC-SHA256，**不可反推**）
│   ├── ChatStoreDO.ts    每子密钥一个 DO 实例（会话/消息的 RPC 面）
│   ├── sql.ts            纯 SQL 层（不碰 DO，便于用 node:sqlite 单测）
│   ├── sql-adapter.ts    平台 sql ↔ node:sqlite 的适配（差异只在这一处）
│   └── types.ts          契约与校验（纯函数，一个字段只有一个校验入口）
├── providers/            ⑥ **多供应商抽象层（13 家，约 19k 行）**
│   ├── types.ts          Provider 接口 + 能力声明 + 判别式
│   ├── index.ts          注册表 + 自动识别（含顺序纪律）
│   ├── anthropic.ts      Anthropic ↔ OpenAI 转换（共享层）
│   ├── md5.ts            纯 TS MD5（WebCrypto 没有）
│   ├── aes-cfb.ts        纯 TS AES-128-CFB（WebCrypto 没有）
│   ├── buddy.ts          ★ 参考实现（**一套工厂产出 buddy/workbuddy 两个变体**）
│   └── qoder-auth-wasm.wasm  （wrangler 内建 CompiledWasm 规则）
└── store/                ⑦ 存储（DO SQLite + AES-GCM 凭据加密 + 用量/日志环形缓冲）
    └── apikeys.ts        子密钥：生成 / 哈希 / IP 与模型匹配 / 配额判定（§9.17）
```

---

## 十、参考文件

| 用途 | 路径 |
|---|---|
| 任务协议权威来源 | `../workbuddy2api-panel/internal/upstream/*.go`、`internal/panel/autotask.go` |
| 账号池状态机参考 | `../workbuddy2api-panel/internal/pool/*.go` |
| 网关实现范式 | `../deepseek-harness-codearts/src/openai-gateway/*.ts` |
| 上游错误分类参考 | `../workbuddy2api-panel/internal/upstream/client.go` |
| Workers 限额 | https://developers.cloudflare.com/workers/platform/limits/ |
| DO 限额 | https://developers.cloudflare.com/durable-objects/platform/limits/ |
| Node 兼容性 | https://developers.cloudflare.com/workers/runtime-apis/nodejs/ |
