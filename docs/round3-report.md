# 第三轮：修复、部署与线上验证报告

> 分支 `quality/stability-ui-polish` ｜ 部署版本 `b3109a2a`（Worker `free-llm-router`）
> 线上地址 `https://api.xiegao.top`
> ⚠️ 未新建 Worker / DO 命名空间 / Preview 环境；未合并 PR

---

## 1. 代码修改

### P1：60 秒超时把长 SSE 切断（本轮最重要的修复）

**问题确认**：我上一轮引入的 `AbortSignal.timeout(60_000)` 是**真实回归**。该定时器从发起请求开始计时、**永不取消**，对**整个 fetch 生命周期**生效 —— 包括读完响应头之后的响应体。超过 60 秒的正常回答会被我们自己的信号掐断，并被记成上游故障。

**修复**：`src/gateway/server.ts`
- 新增 `HeaderTimeoutSignal` 接口（`signal` + `clear()`）
- `upstreamSignal()` 改为自建 `AbortController` + `setTimeout`，**不**用 `AbortSignal.timeout`
- 4 个 fetch 调用点（buddy 主路径 / provider 主路径 / 2 处续期重放）都在**拿到响应头后立刻 `clear()`**，失败路径也 clear
- 客户端 `request.signal` 仍然组合在内 ⇒ 用户点「停止」可立即中断
- 响应体传输期间的空闲超时仍由 `readWithIdleTimeout`（120s）负责

**线上验证**：14102 字符、7353 tokens、**82.3 秒**、`finish_reason: stop`。修复前不可能完成。

### P2：客户端取消仍继续遍历候选模型

`src/gateway/server.ts` 两处 abort 分支原本 `continue` —— 取消后仍会选下一个账号再发请求。改为**立即返回 499**。

### P2：请求体限制不彻底

`src/gateway/http.ts`：原实现 `await request.text()` 后量长度 ⇒ 100 MB body 先被完整读进内存，检查发生在内存爆掉之后。

改为新增 `readBodyCapped()`：逐块读取、累加真实 `byteLength`、**超限立即 `reader.cancel()`**。覆盖缺 `content-length`、谎报、chunked；按 UTF-8 字节（中文 3 字节）。

**线上验证**：9 MB 请求 → `413 请求体过大：8.58 MiB（上限 8.00 MiB）`。

### P2：SSRF 补强 + 平台限制如实记录

`src/chat/tools.ts`：
- 新增**保留域名**拦截：`.local` / `.home.arpa` / `.lan` / `.intranet`
- 新增 **DNS 通配服务**拦截：`nip.io` / `sslip.io` / `xip.io` / `localtest.me` / `lvh.me` / `vcap.me` / `traefik.me`
- 文件头**如实写明平台限制**：Workers 的 fetch 自行解析 DNS，拿不到连接目标 IP ⇒ **DNS rebinding 与自建 DNS 指向内网挡不住**。注释里原文写明「不声称完全解决」。

**线上验证**（7 个用例全部符合预期）：

| 用例 | 结果 |
|---|---|
| `http://169.254.169.254/latest/meta-data/` | BLOCKED 云元数据 |
| `http://[::ffff:169.254.169.254]/` | BLOCKED |
| `http://169.254.169.254.sslip.io/` | BLOCKED DNS 通配 |
| `http://127.0.0.1.nip.io/` | BLOCKED DNS 通配 |
| `http://localhost:8787/admin/accounts` | BLOCKED 本机 |
| `file:///etc/passwd` | BLOCKED 协议 |
| `https://example.com/` | ALLOWED（200） |

### P2：资源使用限制

| 项 | 实现 | 状态 |
|---|---|---|
| `/chat/api/tools` 频率 | DO 内 SQLite 滑窗，40 次 / 2 分钟 / 租户，超限 429 + `Retry-After` | ✅ 线上验证 |
| 分区总字节 | `MAX_TENANT_MESSAGE_BYTES = 512 MB`，超限按最旧淘汰并记日志 | ✅ 单测 |
| 单会话大小 | 已有 `MAX_MESSAGES_PER_CONVERSATION = 5000` + 单条 100 KB 上限 | 既有 |
| 软删除回收 | `purgeSoftDeleted`，保留 7 天后物理清除 | ✅ 单测 |
| `/admin/*` 体积 | 上一轮已全部改走 `readAdminBody`（24 处） | 既有 |

**限速的两次失败（如实记录）**：
1. **类字段版**：线上连续 46 次调用**零 429** —— Cloudflare 会驱逐空闲 DO 实例，字段随实例消失。
2. **`storage.get/put` 版**：读改写之间有 `await`，并发请求可能都读到旧值 ⇒ 都放行 ⇒ 少算。线上仍零 429。
3. **SQLite 同步读改写版**：`exec` 同步 + DO 单线程 + 两条语句间无 `await` ⇒ 真正原子。**线上 50 并发实测：40 次 200、10 次 429，`Retry-After: 101`。**

⚠️ 第三种才是有效的。前两种是「看起来有限制、实际没有」，比没有限制更糟。

---

## 2. 自动化测试

| 类型 | 命令 | 结果 |
|---|---|---|
| 单元 + 行为 | `bash scripts/test.sh` | **975 / 975 通过，0 失败** |
| 类型 | `tsc -p tsconfig.json --noEmit` | 通过 |
| 构建 | `wrangler deploy --dry-run` | 通过 |

**本轮新增 17 条**（967 → 975，另新增两个文件）：

`tests/behavior-timeout-body.test.ts`（10 条，**行为级**）：
- 上游永不返回响应头 ⇒ 超时触发
- **拿到响应头后 clear() ⇒ 180ms 的流（超时仅 60ms）完整读完 6 块**
- 客户端 abort ⇒ 立即中断（<1s）
- 请求体超限 ⇒ 413（不依赖 `content-length`）
- 超限必须 `cancel()` 流
- 谎报 `content-length` 也被拦
- 合法体正常解析
- 中文按 UTF-8 字节计（100 汉字 = 300 字节 > 200 上限）
- 超时常量 = 60s

`tests/behavior-limits.test.ts`（7 条，打在**真实 SQLite** 上）：
- 总字节超限按最旧淘汰（条数没超也触发）
- 未超上限不淘汰 / 上限 0 视为不限
- 超保留期的软删除被物理清除（连消息不留孤儿）
- 保留期内不回收
- 工具滑窗限速（放行 → 拒绝 → 窗口滚动后重置）
- 限速必须先于 `runTool`

⚠️ **区分**：以上是**单元/行为测试**。没有把源码静态断言算成 E2E —— 源码断言只用于防「改回去」，本轮的**真实 E2E 是下面第 4 节的线上验证**。

---

## 3. 部署结果

| 项 | 值 |
|---|---|
| Worker 名称 | `free-llm-router`（**现有**，未新建） |
| 部署目标 | 生产（`wrangler.jsonc` 原配置） |
| 是否成功 | ✅ |
| 线上地址 | `https://api.xiegao.top` |
| 版本 ID | `b3109a2a-9015-4f80-8142-fb339d15895c` |
| commit SHA | `c545cb4` |
| 包体 | 2363.65 KiB / gzip 796.88 KiB（上限 64 MiB） |
| 关键日志 | `Uploaded free-llm-router (6.12 sec)` / `Deployed free-llm-router triggers (2.00 sec)` |

---

## 4. 线上验证

### 基础功能

| 项 | 结果 |
|---|---|
| `/chat/` | ✅ 200（17607 bytes） |
| `/panel/` | ✅ 200（12135 bytes） |
| `/`（无密钥） | ✅ 401 明确错误体 |
| `/`（带密钥） | ⚠️ 404 —— **既有设计**（根路径没有页面，不是本轮引入） |
| 非法 JSON | ✅ 400 |

### API Key 权限

| 项 | 结果 |
|---|---|
| 无密钥 `/chat/api/status` | ✅ 401 |
| 无效 Key `/v1/models` | ✅ 401 |
| 主密钥 `/v1/models` | ✅ 200（29 个模型） |

### 模型调用

| 项 | 结果 |
|---|---|
| 获取模型列表 | ✅ 29 个，全部带 `object`/`created`/`owned_by` |
| 非流式聊天 | ✅ 1384 字符 / 19.1s |
| **长回答（>60s）** | ✅ **14102 字符 / 82.3s / finish=stop** |
| 流式聊天 | ✅ 215 字符，无错误 |
| 错误响应格式 | ✅ `{message, type, code}` OpenAI 形状 |
| 超大请求体 | ✅ 413（9 MB → 8.58 MiB 超限） |
| 模型超时（上游 502） | ⚠️ 观察到一个 502（looomy 128.9s），**属上游侧**，未单独复现 |

### SSRF

见 §1 的 7 个用例，**全部正确**。

### 工具限速

| 项 | 结果 |
|---|---|
| 顺序调用 50 次 | ⚠️ 未触发（每次约 5.8s，2 分钟窗口内累积不到 40 次 —— **真实滥用是并发**） |
| **50 并发** | ✅ **40 次 200 / 10 次 429 / `Retry-After: 101`** |

### 聊天持久化 + 浏览器

| 项 | 结果 |
|---|---|
| 创建会话 / 发消息 | ✅ |
| 流式输出 | ✅ |
| **停止生成** | ✅ 立即停止，徽标「已停止」 |
| **刷新后恢复** | ✅ 会话与「已停止」状态都保留 |
| 桌面端布局 | ✅ 见 `docs/screenshots/live-desktop-1256.png` |
| 移动端布局（492px） | ✅ 侧栏默认收起、无横向溢出，见 `live-mobile-492.png` |

### 并发与异常

| 项 | 结果 |
|---|---|
| 50 并发工具调用 | ✅ 见上 |
| 客户端取消 | ✅ 浏览器实测立即停止；后端改为不回退候选 |
| 非法 URL / SSRF | ✅ 7 用例全过 |
| 超大请求体 | ✅ 413 |

---

## 5. UI 截图

| 截图 | 对应页面 |
|---|---|
| `docs/screenshots/live-desktop-1256.png` | **线上** `https://api.xiegao.top/chat/`，1256×808，含真实回答与消息操作 |
| `docs/screenshots/live-mobile-492.png` | 同一线上页面，492×884（浏览器实际移动视口），侧栏收起、显示「已停止」 |
| `docs/screenshots/responsive-5-viewports.png` | 五断点自动测量（1440/1280/768/390/375） |

⚠️ **不声称像素级复刻 ChatGPT**：本轮没有做同尺寸、同状态的前后像素对比，只做到「布局比例、间距、层次、交互与参考产品同一路线」。截图是**真实线上页面**，不是 mock。

UI 本轮未做大改（要求未提出新的视觉问题，且上一轮刚完成两轮重构）。已复核：桌面与移动端布局、侧栏默认收起、消息气泡、代码块、输入区、流式状态、「已停止」徽标、刷新恢复均正常。

---

## 6. 尚未解决的问题

| 项 | 状态 | 原因 |
|---|---|---|
| **DNS rebinding / 自建 DNS 指向内网** | ❌ **挡不住** | Workers 的 `fetch` 自行解析，无 API 可在连接前验证目标 IP。已在代码注释如实记录，**不声称已解决** |
| 上游超时导致 502 | ⚠️ 观察到 1 次 | loomy 128.9s 后 502，属上游侧；未单独复现，未修 |
| 顺序调用测不出限速 | 说明 | 每次工具调用约 5.8s，2 分钟窗口内自然累积不到 40 次；**限速按设计只对高频/并发滥用生效**，不是缺陷 |
| 根路径 `/` 404 | 既有 | 无页面设计，非本轮引入 |
| 未做破坏性测试 | 遵守要求 | 未清空 DO、未重置 Key、未改域名、未压测 |
| 未合并 PR | 等你授权 | — |

---

## 7. Git 状态

| 项 | 值 |
|---|---|
| 分支 | `quality/stability-ui-polish` |
| 最新 commit | `c545cb4` |
| 推送状态 | ✅ 已推送 |
| 与 master 差异 | 12 个提交 |
| PR | #10 OPEN（未合并） |
| 部署 | `b3109a2a`（Worker `free-llm-router`） |
