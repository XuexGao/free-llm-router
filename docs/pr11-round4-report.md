# PR #11 第二轮质量修复报告（2026-12-14）

> 分支 `quality/stability-ui-polish` ｜ 生产 Worker `free-llm-router` ｜ 域名 `https://api.xiegao.top`
> PR #11 对应 Git HEAD：`a5706b0d39fde5bb3e7f1e26637362454f049c6f`。
> Cloudflare Worker Version ID：`bda7027a-4ad5-4d6e-b61c-b4fe2789050f`（不是 Git commit SHA）。
> **未合并 PR**，保持 OPEN 等你审核

---

## 1. 修复清单

### P1：模型白名单在所有入口一致生效

**排查结果**：`/v1/responses` 与 `/v1/messages` 原本就通过
`guardV1` → `handleChatCompletions(subkey)` 走同一条完整解析后校验，
**不是漏洞**。但 `/v1/messages/count_tokens` **接受 `model` 参数，却只做了
`peekModel()` 预检**（只读前 64 KiB 的正则）—— 那是授权缺口，因为受限子密钥
可以借它探测模型是否存在。

**改动**：
- `src/gateway/messages.ts`：`handleCountTokens` 增加 `subkey` 形参，在**完整解析之后**
  用 `modelAllowed()` 校验，越权回 403。
- `src/index.ts`：调用点传 `guard.key`。

**行为测试**（`tests/behavior-model-authz.test.ts`，直接调用真实 handler）：

| 用例 | 断言 |
|---|---|
| chat 未授权模型 | 403，且 `ACCOUNT_POOL` **零访问** |
| chat 重复 `model` 键 | 403（`JSON.parse` 取最后一个） |
| chat model 藏在 64 KiB 之后 | 403（peek 读不到 ≠ 放行） |
| chat 授权模型 / 主密钥 | 非 403 |
| chat 畸形 JSON | 400 |
| responses 三条同上 | 403 / 403 / 非 403 |
| messages 三条同上 | 403 / 403 / 非 403 |
| **count_tokens 未授权** | **403**（本轮新修） |
| count_tokens 授权 / 空白名单 | 200 / 200 |

### P2：聊天存储配额

**问题确认（两条都成立）**：
1. `evictByBytes` 只在 `createConversation` 里跑 —— 在**已存在**的会话里持续发消息，
   配额**永远不被检查**。
2. `totalMessageBytes` 用 SQLite `length(TEXT)` = **字符数**，中文低估 3 倍、Emoji 4 倍。

**改动**：
- `src/chat/sql.ts`：改 `length(CAST(x AS BLOB))` 取**真实 UTF-8 字节**；
  新增 `utf8ByteLength()`。
- **新建 `src/chat/append.ts`**：把「幂等 → 会话上限 → 字节配额 → 截断 → 插入」
  整个写入流程收成一个纯函数 `appendMessageWithQuota()`。
  - `ChatStoreDO.appendMessage()` 变成薄包装（只做视图转换）；
  - **测试直接调这个函数** —— 跑的是同一份生产代码。
- **改为拒绝写入，不删历史**：配额满返回 `{ok:false, reason:'storage_quota', usedBytes, limitBytes}`，
  API 翻成 **507**，文案明确「你的历史记录不会被自动删除」。
- **建会话也不再静默淘汰**：会话数超上限时抛 `ChatCapacityError` → API 回
  **507 `conversation_limit_reached`**，让用户自己删。
- `src/chat/views.ts`：把 `MessageView`/`ConversationView` 从 DO 移出
  （共享模块不能 import DO，否则测试被 `cloudflare:workers` 拖死）。

**行为测试**（`tests/behavior-chat-quota.test.ts`，真实 SQLite）：

| 用例 | 结果 |
|---|---|
| 1000 汉字 ≥3000 字节（按字符只有 1000） | ✅ |
| 100 Emoji ≥400 字节 | ✅ |
| 单会话持续追加达配额 → **拒绝**，历史一条不少 | ✅ |
| 多会话达总配额 → 拒绝，两个会话都还在 | ✅ |
| 并发 20 次写入 → 用量不超上限 | ✅ |
| 幂等命中**不受**配额限制（否则重试会丢消息） | ✅ |
| 被拒绝的写入不改变字节/条数 | ✅ |
| 用户 A 打满不影响用户 B | ✅ |
| `maxTenantBytes=0` = 不限 | ✅ |

### P2：工具配额测试必须测生产代码

**原先的问题**：测试自己复刻了一套内存滑窗 —— 即使全绿也不能证明生产 SQLite 逻辑。

**改动**：`tests/behavior-limits.test.ts` 改为直接调用 `src/chat/sql.ts` 的
`takeToolQuotaRow()`（生产里 `ChatStoreDO.takeToolQuota()` 就是调它），打在真实 SQLite 上。

覆盖：配额内放行 / 超限拒绝并给 `retryAfterMs` / 窗口滚动重置 /
**拒绝不消耗配额** / 两个分区独立 / `limit=0` 不限 / **表不存在时抛错**（不静默放行）。

### P2：清理必须让用户知情

- 移除「建会话时静默淘汰最旧会话」的逻辑，改为拒绝 + 507。
- 前端新增 `showActionableError()`：507 停留 **12 秒**、429 停留 6 秒并显示
  `Retry-After` 秒数；`api()` 现在解析 `Retry-After` 头。
- 用户消息与助手消息的保存失败路径都接上（不再只显示「未能保存」）。

### P2：SSRF 与平台限制

- 复查确认：`http_get` 用 `redirect: 'manual'` **自己跟**，且**每一跳**都重新
  `isAllowedFetchUrl`。
- 新增 2 条行为测试：公网 302 → `169.254.169.254` **第二跳不发出**；
  协议相对 `//localhost` 同样拦下。
- **平台限制如实记录**（不声称已解决）：Workers 的 `fetch` 自行解析 DNS，
  拿不到连接目标 IP，**DNS rebinding / 自建 DNS 指向内网挡不住**。

### 额外发现并修复：切后台会丢回答

线上实测发现：上一轮我加的 `visibilitychange` 钩子只要 `hidden` 就 `abort()` ——
用户**切一下标签页**回来，回答已经变成「（已停止生成，没有收到任何内容）」。

改为 **60 秒宽限期**：进入后台后 60 秒仍在后台才停；回到前台取消计时器。
并加回归测试（断言 `abort` 必须在 `setTimeout` 内、同步分支不得 abort）。

---

## 2. 测试报告

| 命令 | 结果 |
|---|---|
| `bash scripts/test.sh` | **1011 通过 / 0 失败**（本轮 975 → 1011） |
| `tsc -p tsconfig.json --noEmit` | 通过 |
| `wrangler deploy --dry-run` | 通过（2380.96 KiB / gzip 803.00 KiB） |
| `node --check`（chat-app.js） | 通过 |

**关键测试实际测了什么生产逻辑**（不是源码匹配）：

| 类别 | 测的生产代码 |
|---|---|
| 模型授权 | 直接调用 `handleChatCompletions` / `handleResponses` / `handleMessages` / `handleCountTokens`，用**会记录访问**的 env 桩证明「拒绝发生在选号之前」 |
| 存储配额 | 直接调用 `appendMessageWithQuota()` + 真实 `node:sqlite` |
| 工具配额 | 直接调用 `takeToolQuotaRow()` + 真实 SQLite |
| SSRF 重定向 | 直接调用 `runTool()`，用 fetch 桩验证第二跳**没有发出** |
| 请求体上限 | 用 `ReadableStream` 驱动 `readJsonCapped()`，断言超限时 `cancel()` 被调用 |
| SSE 超时 | 用 fetch 桩驱动 `upstreamSignal()`，断言「头已返回、流持续 180ms（超时 60ms）不被切断」 |

⚠️ 仍有**源码断言**（如「不得再用 `AbortSignal.timeout`」），它们只用于防回退，
**不计入上面的行为验证**。

---

## 3. 安全审查（当前状态）

| 项 | 状态 | 残留限制 |
|---|---|---|
| 模型白名单 | ✅ 四个入口统一在完整解析后校验 | 主密钥不受限（设计如此） |
| 存储配额 | ✅ 每次写入都检查；按 UTF-8 字节 | 淘汰已移除，改为拒绝；用户需自行清理 |
| 工具配额 | ✅ 40 次 / 2 分钟 / 租户，SQLite 原子读改写 | 顺序请求因延迟天然打不满（只对并发滥用生效） |
| SSRF | ⚠️ 覆盖 IP 字面量、IPv6 映射/NAT64/6to4、保留域名、DNS 通配服务、**逐跳重定向** | ❌ **DNS rebinding 与自建 DNS 解析到内网挡不住**（Workers 无预解析 API），代码注释已写明 |

---

## 4. GitHub 信息

| 项 | 值 |
|---|---|
| PR | [#11](https://github.com/XuexGao/free-llm-router/pull/11)（OPEN） |
| 本轮新增提交 | `5d92a7842d1ceff1432418ee58ef9883df107c5f`（后端修复）、`a5706b0d39fde5bb3e7f1e26637362454f049c6f`（前端宽限期） |
| 报告对应 PR HEAD | `a5706b0d39fde5bb3e7f1e26637362454f049c6f` |
| Cloudflare Worker Version ID | `bda7027a-4ad5-4d6e-b61c-b4fe2789050f`（独立版本标识，不能据此推断 Git SHA） |
| 修改文件 | `src/chat/{append,views}.ts`（新增）、`src/chat/{ChatStoreDO,api,sql,types}.ts`、`src/gateway/{messages,server,http}.ts`、`src/chat/tools.ts`、`src/index.ts`、`src/panel/assets/chat-app.js.txt`、6 个测试文件 |
| CI 状态 | ⚠️ 仓库未配置 GitHub Actions（`wrangler.jsonc` 与仓库根无 workflow），**没有 CI 结果可报** |

---

## 5. Cloudflare 部署信息

| 项 | 值 |
|---|---|
| Worker | `free-llm-router`（现有，未新建） |
| 生产版本 ID | `bda7027a-4ad5-4d6e-b61c-b4fe2789050f` |
| 部署时间 | 2026-12-14（UTC ~11:2x） |
| 对应 Git 提交 | 未从 Cloudflare 版本元数据独立验证；报告记录的 PR HEAD 为 `a5706b0d39fde5bb3e7f1e26637362454f049c6f`，不将其视为已证明的生产部署 SHA |
| 部署日志 | `Uploaded free-llm-router (6.48 sec)` / `Deployed triggers (1.31 sec)` |
| 回滚基点 | 部署前版本 `b77af780` 之前为 `b3109a2a`（均已记录） |

**证明线上跑的是本轮代码**（不是旧版）——用**本轮才新增**的行为验证：

| 探针 | 结果 |
|---|---|
| 受限 key 打 `count_tokens` + 未授权模型 | **403**（旧版是 200） |
| 同一 key 打授权模型 | 200 |
| 重复 `model` 键 | 403 |
| 畸形 JSON | 400 |
| 中文消息写入 → 读回 | 201 / 1 条 |
| 不存在会话写入 | 404 |
| 工具并发 50 | **40×200 + 10×429** |
| `/chat/` `/panel/` `/healthz` | 200 / 200 / 200 |
| 模型列表 | 31 个，字段齐全 |
| 非流式聊天 | 200，9.4s，回复「正常」 |
| 浏览器流式 | ✅ 671 字完成，无错误徽标 |

---

## 6. 最终结论

**可以合并**（就本轮要求的四项而言），但有两项需要你知情：

1. **DNS rebinding 仍无法防范** —— 这是 Workers 平台限制，已在代码里如实记录，
   没有声称解决。若这是阻断项，需要换运行时（例如自建 Fly.io 出网代理）。
2. **CI 未配置** —— 仓库没有 GitHub Actions，我无法提供 CI 状态；
   本地 `1011/1011` + 类型检查 + 构建 + 线上 12 项探针是我的替代证据。

建议你在合并前自己跑一次 `npm test` 并抽查
`tests/behavior-model-authz.test.ts` 与 `tests/behavior-chat-quota.test.ts`
—— 它们是本轮「测试是否真的测生产代码」的核心。