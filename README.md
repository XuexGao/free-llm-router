<h1 align="center">free-llm-router</h1>

<p align="center">
  <strong>多家大模型供应商的账号池，聚合成一个 OpenAI / Anthropic 兼容入口</strong><br />
  网关、聊天应用、任务自动化共用一个账号池，跑在 Cloudflare Workers 上，Free 计划即可。
</p>

<p align="center">
  <img src="https://img.shields.io/github/stars/XuexGao/free-llm-router?style=flat-square&logo=github&label=stars" alt="GitHub stars" />
  <img src="https://img.shields.io/badge/Cloudflare%20Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/OpenAI%20%E5%85%BC%E5%AE%B9-412991?style=flat-square&logo=openai&logoColor=white" alt="OpenAI 兼容" />
  <img src="https://img.shields.io/badge/Anthropic%20Messages%20API-D97757?style=flat-square" alt="Anthropic Messages API" />
  <img src="https://img.shields.io/badge/License-MIT-3DA639?style=flat-square" alt="MIT" />
</p>

<p align="center">
  <b>API 基址</b> <code>https://&lt;你的域名&gt;/v1</code> ·
  <b>管理面板</b> <code>/panel/</code> ·
  <b>聊天应用</b> <code>/chat/</code>
</p>

![供应商与账号](docs/images/providers.png)

---

## 功能

- **OpenAI 兼容网关** —— `GET /v1/models`、`POST /v1/chat/completions`，流式与非流式，
  含工具调用。请求会经过账号池（选号 / 记账 / 失败换号 / 会话粘性）。
- **Responses API** —— `POST /v1/responses`，给 Codex CLI 这类只发 `input` 的客户端用。
  内部复用 Chat 路径，所以 Chat 侧修好的缺陷它自动受益。
- **Anthropic Messages API** —— `POST /v1/messages`（含 `count_tokens`），
  给 **Claude Code / Anthropic SDK** 用。鉴权支持 `x-api-key` 与 `Authorization` 两种头。
- **聊天应用 `/chat/`** —— 完整的 ChatGPT 式界面：多会话、流式输出、停止生成、
  重新生成、Markdown + 代码高亮、会话搜索与自动命名、深浅主题、移动端抽屉。
  **聊天记录按子 API Key 隔离**，存在 Durable Object 里，换设备输入同一把密钥即可接着聊。
- **工具调用（function calling）** —— 7 个工具在 **Worker 里**执行：时间、计算、统计、抓网页、文本变换、哈希、随机数。
  调用参数与结果以卡片展示（默认收起），支持多工具串行。
- **上传文件与图片** —— 图片可直接发给模型看，纯文本文件拼进消息；支持粘贴与拖放。
- **15 家供应商** —— 统一 `Provider` 接口，模型名用 `provider/model` 前缀路由。
- **聚合路由** —— `aggregate/…` 把各家的**同一个真实模型**归到一个规范名下，
  按「积分最快作废」自动选渠道，失败自动换下一家。
- **子密钥（API Key）** —— 可签发给外部客户端的受限密钥：逐把限制用量、来源 IP 与
  可用模型，且**只能调 `/v1/*`**，不能登录面板、不能改账号。
- **任务自动化** —— 一键签到 + 成长任务 + 自动领奖。真实账号实测过 growth 计划
  **23/23 步全成功**。
- **凭据自动续期** —— **12 家**支持（`opencode` / `zcode` / `loomy` 上游确实没有
  续期端点，如实声明为不支持）。每小时 cron 在**过期前 1 小时**主动换新，
  401 时另有兜底续期重放；腾讯两系另有「距上次刷新满 7 天」的**保活**腿
  （它们令牌寿命以天计，闲置 28 天会被上游作废）。
- **凭据加密** —— AES-GCM 落 Durable Object SQLite，不落明文；未配置密钥时拒绝写入。
- **用量统计** —— 今日 / 近 7 天 / 近 30 天 / 全部，含按天趋势、按模型、按账号。
- **管理面板** —— 7 个视图：供应商与账号 / 任务中心 / 用量 / API Key / 模型 / 配置 / 日志。
  深浅双主题，移动端可用。面板带 `X-Robots-Tag: noindex`，不会被搜索引擎收录。

用量页（今日窗口，含按小时与按模型分布）：

![用量](docs/images/usage.png)

任务中心 —— 一键签到与每日任务，所有任务幂等，重复点安全：

![任务中心](docs/images/tasks.png)

浅色主题：

![浅色主题](docs/images/theme-light.png)

---

## 供应商

腾讯有两个变体（国内版 `buddy` 与国际版 `workbuddy`），**同源但端点与模型池不同**；
MiniMax 与 Qoder 也各有国内 / 国际两个变体，逻辑同此。

**登录方式**一列写的是「从本服务怎么拿到凭据」：

- **设备码 / 用户码** —— 点登录后给你一个链接与（可能有的）用户码，在浏览器完成授权，
  面板自动等结果。**不需要粘贴任何东西。**
- **粘贴回调链接** —— 上游把回调写死在本机端口，Worker 收不到。浏览器授权完会停在
  `127.0.0.1` 打不开，**把地址栏那一整段链接粘回面板**即可（详见下一节）。
- **短信 / 微信扫码** —— 面板内直接完成。
- **API 密钥** —— 面板内填「自定义名称 + API 密钥」完成（OpenCode Zen）。
  保存前会先校验 key；匿名通道可填 `public`。

| 供应商 | id | 面板登录 | 签到 | 续期 |
|---|---|---|---|---|
| Buddy（腾讯国内版） | `buddy` | 设备码 | ✅ | ✅ |
| WorkBuddy（腾讯国际版） | `workbuddy` | 设备码 | ✅ | ✅ |
| Cline | `cline` | 用户码 | ✕ | ✅ |
| MiniMax Code（中国版） | `minimax` | 用户码 | ✅ | ✅ |
| MiniMax Code（国际版） | `minimaxintl` | 用户码 | ✅ | ✅ |
| CodeArts（华为云码道） | `codearts` | 粘贴回调链接 | ✅ | ✅ |
| LobsterAI（有道龙虾） | `lobsterai` | 粘贴回调链接 | ✅ | ✅ |
| TRAE（字节跳动） | `trae` | 粘贴回调链接 | ✅ | ✅ |
| Qoder | `qoder` | 设备码 | ✅ | ✅ |
| Qoder（中国版） | `qodercn` | 设备码 | ✅ | ✅ |
| OpenCode Zen | `opencode` | API 密钥 | ✕ | ✕ |
| Raccoon（商汤） | `raccoon` | 粘贴回调链接 | ✅ | ✅ |
| ZCode（智谱） | `zcode` | 设备码 | ✅ | ✕ |
| Loomy（讯飞） | `loomy` | 短信 / 微信扫码 | ✅ | ✕ |
| Gemini（Cloud Code Assist） | `gemini` | 粘贴回调链接 | ✕ | ✅ |

**默认供应商是 `trae`**：请求里用裸模型名（不带前缀）时会回落到它。
（换默认值只需改 `src/providers/index.ts` 的 `DEFAULT_PROVIDER` 一个字符串。）

另有虚拟供应商 **`aggregate`** —— 它没有账号、没有凭据，只是把各家的模型归到一起
再挑一个发出去。传 `aggregate/auto` 则不指定模型，在所有渠道的所有模型里挑。

### 面板登录的两条路

**绝大多数家点一下就能登录**（设备码 / 用户码 / 短信 / 扫码），不需要手工搬运。

有五家（`codearts` / `trae` / `lobsterai` / `gemini` / `raccoon`）的上游**把回调写死在
`127.0.0.1`**，而 Worker 没有监听端口 —— 于是浏览器那一跳必然失败。**但那条地址里
带着完整凭证**，这就是「粘贴回调链接」的由来：

1. 点「添加账号」，面板给一个授权页链接；
2. 在浏览器完成授权，最后会停在「无法访问此网站 / `127.0.0.1`」；
3. **把地址栏里那一整段 URL 复制，粘到面板的输入框里提交**；
4. 面板自动换取凭据并加密保存。

这一步不是绕过安全：链接里的 `state` 必须与本次登录会话一致，服务端会校验。

### OpenCode Zen：API 密钥登录

- **`opencode`** —— 上游只有匿名槽与 API key 两种用法，没有 OAuth / 设备码。
  面板的「添加账号」页提供 **API 密钥登录**：填「自定义名称 + API 密钥」即可；
  保存前会先用这个 key 打一次只读模型目录（无效 key 会回 401，当场拒绝，不落盘）。
- 匿名免费通道可在密钥框直接填 `public`（仅免费模型可用）。
- 仍然支持通过 `POST /admin/import` 导入（面板的粘贴输入框保持隐藏）。

> **CodeArts（华为）** 现在支持「粘贴回调链接」登录 —— 用的是新版 IAM OAuth
> （`client_id=codearts-agent`，授权码 + PKCE + DPoP），与旧的 ticket 跳转链
> **不是同一套协议**。浏览器会停在
> `http://127.0.0.1:<端口>/oauth/callback?code=…`（页面打不开是正常的），
> 把地址栏里的完整 URL 粘回面板即可。
>
> 登录后账号名取自华为的 `GET /v5/caller-identity`。⚠️ 该端点**没有 `user` 对象**，
> 用户名在 `principal_urn` 的最后一段（`iam::<账号>:user:<用户名>`），
> 早期实现只读 `user.name` 导致昵称恒为 `CodeArts` —— 已修。

`GET /admin/providers` 会返回完整能力矩阵，以及每项不可用的具体原因。

![添加账号](docs/images/add-account.png)

---

## 部署

### 前置条件

- **Node.js**（跑 `npm install` 与 `wrangler`）
- **Cloudflare 账号** —— Free 计划足够（Durable Objects 在 Free 计划可用，仅 SQLite 后端）
- 首次部署需要认证：`npx wrangler login`，或 `export CLOUDFLARE_API_TOKEN=<token>`
  （需 "Edit Cloudflare Workers" 权限）

### 三步

```bash
# 1. 安装依赖
npm install

# 2. 设置两个必须的 secret
openssl rand -base64 32 | npx wrangler secret put API_KEY        # 面板与 API 的口令
openssl rand -base64 32 | npx wrangler secret put CREDENTIAL_KEY # 凭据加密密钥

# 3. 部署
npm run deploy
```

| secret | 用途 | 漏设的后果 |
|---|---|---|
| `API_KEY` | 登录面板用的主密钥，也是 `/v1/*` 的管理口令 | 所有请求 401（fail-closed） |
| `CREDENTIAL_KEY` | 凭据的 AES-GCM 加密密钥，**同时**用于派生 `/chat` 的隔离分区 | **拒绝写入凭据**（不静默明文落盘）；`/chat` 直接 503 |

> ⚠️ `API_KEY` 请用上面的命令生成**至少 32 字符的随机值**，不要用短口令：
> 它是面板与全部 API 的唯一主口令。短于 32 字符时服务只打警告、不拒绝
> （避免存量部署升级后全站 401），但可被在线爆破的风险显著更高；
> 鉴权失败另有按 IP 限速（5 分钟 30 次）兜底，不能替代强口令。
>
> ⚠️ `CREDENTIAL_KEY` **一旦设定就不要更换**：换掉之后已有的凭据解不开
> （GCM 认证会失败），而且 `/chat` 的分区名会全部变化 ——
> 表现为「聊天记录全都不见了」（其实还在旧分区里，只是再也走不到）。

### 打开面板

浏览器访问 `https://<你的域名>/panel/`，会跳转到登录页，填 `API_KEY` 即可。
聊天应用在同域的 `https://<你的域名>/chat/`，用它签发的**子密钥**登录。

> 根路径 `/` 与 `/favicon.ico` 之外的所有接口都要 `Authorization` 头。
> `/` 返回 **401** 是刻意的，避免被扫到。

![登录页](docs/images/login.png)

部署完成后，「配置与状态」页可以直接确认各部件是否就绪（账号数、IP 级拦截状态、
凭据加密方式、Cron 时点）：

![配置与状态](docs/images/config.png)

域名绑定（Route / Custom Domain / 优选 IP）、`workers.dev` 兜底、GitHub 自动部署、
自检与移除服务，见 [DEPLOY.md](DEPLOY.md)。

---

## 快速上手

### 调用对话接口

```bash
curl -N https://<你的域名>/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"buddy/deepseek-v4.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

### Responses API

只发 `input` 的客户端（Codex CLI 等）走这个端点：

```bash
curl -N https://<你的域名>/v1/responses \
  -H "Authorization: Bearer $API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"buddy/deepseek-v4.1-flash","input":"你好"}'
```

不支持 `previous_response_id` 与 `store: true`（本服务无状态），传了会**明确报 400**，
而不是静默忽略 —— 静默忽略会让客户端以为有上下文。

### Anthropic Messages API（Claude Code 用这个）

```bash
curl -N https://<你的域名>/v1/messages \
  -H "x-api-key: $API_KEY" \
  -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"buddy/deepseek-v4.1-flash","max_tokens":256,
       "messages":[{"role":"user","content":"你好"}]}'
```

- **鉴权两种头都认**：`x-api-key`（Anthropic SDK / Claude Code 用的）与
  `Authorization: Bearer`。**两个都带且值不同会拒绝**，不允许「任选一个能过的」。
- `anthropic-version` 头**不校验**（客户端都会带，我们原样忽略）—— 上面那行只是为了
  与官方文档一致，删掉也能通。
- **流式**发标准 Anthropic SSE 事件：
  `message_start → content_block_start → content_block_delta(…) → content_block_stop
  → message_delta → message_stop`，工具调用用 `input_json_delta` 传参数片段。
- **`POST /v1/messages/count_tokens`** —— Claude Code 启动时会调。
  这是**本地估算**，不碰上游；拿不到官方 tokenizer，所以给的是保守估值
  （宁高不低：低估会让客户端发出超限请求）。
  它返回的数值**不是精确 token 数**，只用于客户端做余量提示。

接 Claude Code：把 `ANTHROPIC_BASE_URL` 指向本服务、`ANTHROPIC_API_KEY` 填你的密钥即可。

> ⚠️ `usage` 的**口径与 Responses 相反**：Anthropic 的 `input_tokens` **不含**
> 缓存命中（单列 `cache_read_input_tokens`），而 OpenAI 是含的。本服务两边各自换算正确 ——
> 写反会让客户端的上下文占用**虚高近一倍**，因而过早触发自动压缩。

### 请求体上限

缺省 **8 MiB**，超限返回可读的 413（不会变成平台掐断的 500）。

需要更大的话（多图 Base64、超长上下文）在 `wrangler.jsonc` 的 `vars` 里加一行，
**单位是字节**：

```jsonc
"vars": {
  "UPSTREAM_CHAT_BASE": "https://copilot.tencent.com",
  // …
  "MAX_REQUEST_BYTES": "33554432"   // 32 MiB
}
```

改完重新 `npm run deploy` 生效。`0` = 不限制。

⚠️ 它**不是 secret**（`wrangler secret put` 也能用，但没必要）—— 它只是个普通配置值，
写进 `vars` 会随仓库一起走，也能在面板「配置」页看到。

非纯数字（如 `8MiB` / `1e9`）会被当作**未设置**而回落默认 —— 刻意不猜：
`Number('0x10')` 是 16 这种事一旦「猜对了」反而危险。

### 模型名怎么填

```jsonc
"model": "buddy/deepseek-v4.1-flash"   // 带前缀 → 指定供应商
"model": "deepseek-v4.1-flash"        // 裸名 → 回落到默认供应商 trae
"model": "aggregate/deepseek-v4-1-flash"  // 聚合 → 该模型所有渠道里挑最该先烧的
"model": "aggregate/auto"              // 聚合 → 所有渠道的所有模型里挑
```

`GET /v1/models` 返回的目录一律带 `provider/` 前缀（多家有同名模型，裸名分不清是哪家），
且**只列有账号的供应商**的模型。

![模型目录](docs/images/models.png)

打错的聚合名会**报错并列出可用键** —— 规范名是从上游推导出来的，不该让用户猜。

### 聚合路由的选路规则

同一个真实模型在各渠道叫法完全不同。以 DeepSeek V4.1 Flash 为例（线上实测）：

| 渠道 | 真实 id |
|---|---|
| `buddy` / `workbuddy` / `trae` / `codearts` / `cline` | `deepseek-v4.1-flash` |
| `lobsterai` | `deepseek-flash` |
| `raccoon` | `sn-deepseek-v4-1-flash` |
| `loomy` | `DeepSeek-V4.1-Flash` |

聚合把它们归到一个规范名，并按**积分最快作废**挑渠道 —— 临期的先用掉，长期的留着。
失败会自动换下一家，但只在**还没开始输出内容**时换：一旦开始流式输出就不再切换，
否则会把两个模型的半截回答拼成乱码。

聚合也会遵守面板里的模型停用设置：停用的模型不会出现在聚合目录里，也调不到。

### 子密钥（API Key）

在面板「API Key」页签发。密钥格式 `sk-` + 40 位随机字符，**明文只在创建 / 重置时
出现一次** —— 服务端只存 SHA-256 哈希，列表里只显示前 9 位前缀。

![API Key](docs/images/apikeys.png)

每把密钥可以单独限制：

- **请求数上限** 与 **Token 上限**（0 = 不限）
- **统计窗口**：24 = 每天重置，0 = 累计不重置
- **可用模型**：每行一个，可写完整 id 或裸名；留空 = 全部
- **来源 IP**：每行一个，支持 CIDR（IPv4 / IPv6）；留空 = 不限
- **过期时间**：留空 = 永不过期

![限制项](docs/images/apikey-limits.png)

子密钥**只能**调 `/v1/*`：`/admin/*` 一律 401，无法登录面板、无法改账号。
被拒时返回 403（停用 / 过期 / IP / 模型）或 429（请求数或 Token 超限）。

```bash
curl -N https://<你的域名>/v1/chat/completions \
  -H "Authorization: Bearer sk-xxxxxxxx..." \
  -H 'content-type: application/json' \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

### 添加账号

**① 面板登录**（**15 家支持**，见上面的供应商表）：点「添加账号」按提示完成。
设备码 / 用户码 / 短信 / 扫码 / API 密钥**全在面板内完成**；五家需要「粘贴回调链接」的，
面板里会有输入框（流程见上一节）。凭据自动加密保存。

**② 导入凭据**（所有供应商都可用，**走 API**）：`POST /admin/import`，body 直接给凭据 JSON
（三种形态都认，见下）。面板里对应的粘贴输入框已隐藏，但接口与解析逻辑完全保留。

```jsonc
// 嵌套形
{ "auth": { "accessToken": "...", "refreshToken": "...", "expiresAt": 1700000000, "realm": "cn" },
  "account": { "uid": "...", "nickname": "..." } }

// 扁平形 camelCase
{ "accessToken": "...", "uid": "...", "expiresAt": 1700000000 }

// 扁平形 snake_case
{ "access_token": "...", "user_id": "...", "expires_at": 1793427699000 }
```

也接受数组或 `{"accounts":[...]}`。系统靠各家的判别式**自动识别**供应商，
无需声明；也可以显式指定 `"provider":"codearts"` 覆盖。

> ⚠️ 自动识别靠各家的**判别式**（独有字段）。形状重叠的家有顺序依赖
> （例如 `lobsterai` 与 `raccoon` 的 `user_id` 都是纯数字）。若导入后账号出现在
> **别家**名下，那是判别式缺陷 —— 请显式指定 `"provider"` 覆盖。
>
> ⚠️ 两个**同族变体无法靠形状区分**（`qoder` / `qodercn`、`minimax` / `minimaxintl`
> 的凭据字段逐字相同），它们**只能显式指定** —— 这是刻意的：宁可要求你说明，
> 也不要把凭据存错家（拿 A 站令牌贴 B 站端点必然 401，而看起来像「凭据坏了」）。

---

## 聊天应用 `/chat/`

浏览器打开 `https://<你的域名>/chat/`，粘一把**子 API Key** 就能用。

它不是另一个后端：对话仍然走既有的 `/v1/chat/completions`，
所以**账号池、路由、冷却、聚合全部自动生效**，聊天应用只额外负责「把历史存下来」。

### 怎么隔离数据（这一段值得读）

聊天记录是私有数据，所以：

- **每个子 API Key 一个独立的 Durable Object 实例** —— 隔离由运行时保证，
  不是靠每条 SQL 都记得加 `WHERE key = ?`（漏一处就是越权读）。
- 实例名是 **`HMAC-SHA256(CREDENTIAL_KEY, 子密钥哈希)`** 派生的，**不是密钥本身**。
  这样即使某处泄漏了子密钥的 SHA-256（本服务用它做查找键），也算不出分区名。
- 主密钥（登录面板那个）有**自己的独立空间**，看不到任何子密钥的记录。

> ⚠️ 所以**换一把密钥就换了一个空间**。想让多台设备共享同一份历史，用**同一把**密钥。

### 能做什么

| 功能 | 说明 |
|---|---|
| 多会话 | 新建 / 重命名 / 删除 / 搜索，侧边栏按最近更新排序 |
| 流式输出 | 逐帧渲染，带「停止生成」 |
| 重新生成 | 从该回答处**截断**再重跑（不会留下两条并列的回答） |
| Markdown | 标题、列表、表格、引用、行内代码、代码块（含语法高亮与一键复制） |
| 会话自动命名 | 用首条消息生成标题；**你手动改过之后就不再自动覆盖** |
| 参数 | temperature / max_tokens（只暴露网关确实支持的字段） |
| 主题 | 跟随系统 / 浅色 / 深色 |
| 移动端 | 侧边栏变抽屉，输入框自适应高度 |
| **工具调用** | 8 个工具，**在 Worker 里执行**：时间 / 计算 / 统计 / 抓网页 / 文本变换 / 哈希 / 随机数 / **Python** |
| **上传** | 图片（发给模型看）与纯文本文件（拼进消息），支持粘贴与拖放 |

#### 工具调用

设置页可以开关（默认开）。模型选择调用后，**服务端**执行并把结果回灌给模型，
再拿它的最终回答 —— 一轮里可以连调多个工具。

| 工具 | 做什么 |
|---|---|
| `get_current_time` | 当前时间（可指定 IANA 时区） |
| `calculate` | 算术表达式：`+ - * / % ^`、括号、`sqrt/abs/round/floor/ceil/min/max/pow` |
| `count_text` | 字符数 / 词数 / 行数 / UTF-8 字节数 |
| `http_get` | 抓取**公网** URL 的正文（上限 256 KiB，10s 超时） |
| `text_transform` | 大小写 / Base64 / URL 编解码 / JSON 格式化 / 正则提取 |
| `hash_text` | SHA-256 / SHA-1 / SHA-512 摘要 |
| `random_number` | 密码学安全的随机数（含随机挑选） |
| `run_python` | **执行 Python 代码**（真 MicroPython WASM，见下） |

⚠️ **工具在 Worker 里执行**，因此 `http_get` 必须挡住 SSRF：

- **只允许公网**。本机、内网段、链路本地、云元数据（`169.254.169.254`）、
  `.internal` 域名一律拒绝；
- 连**非点分十进制**写法也拦（`2130706433`、`0x7f000001`、`0177.0.0.1`
  都等于 `127.0.0.1`，但字符串里没有 "127"）；
- 重定向**自己跟随**（`redirect: 'manual'`）且**每一跳都重新校验**——
  用 `follow` 会让一个公网 URL 302 到元数据端点，这是经典绕过。

⚠️ `calculate` 用的是**自写的递归下降解析器**，不是 `eval`。
模型给的表达式是不可信输入，一句注入就能变成任意代码执行。
解析器只认数字、运算符、括号和上面那几个函数名，其余一律抛错。

> 某些家对 `tools` 字段过敏（实测 `qodercn` 带 tools 会回空响应）。
> 遇到「加了工具之后这个模型就不说话了」，把工具开关关掉再试。

#### Python 执行（`run_python`）

模型可以写并运行**真正的 Python**（MicroPython，编译为 439 KB WASM），不是子集模拟。
适合跑算法验证、数据处理、脚本演示。

**语法**：`if/elif/else`、`for`/`while`（含 `else`）、`break/continue`、`def`（默认参数、递归）、
`lambda`、三元表达式、推导式（列表/字典/集合，可多层）、生成器表达式、元组与解包、
多重比较、切片、f-string（含格式说明符）、`try/except/else/finally`、`class`。

**标准库**：`math`、`json`、`time`、`random`、`string`、`re`、`itertools`、`collections`、
`heapq`、`hashlib`、`functools`。常用的 `permutations`、`Counter`、`nlargest`、
`findall`、`match.start()/end()`、`hexdigest()`、`lru_cache` 均已补齐。

**输出**：用 `print()`，不会自动打印表达式的值。

**限制**

| 项 | 限制 |
|---|---|
| 递归深度 | 约 150 层 |
| 堆内存 | 16 MB |
| 单次 CPU | Free 计划 10 ms ⇒ 约 10 万次基本操作 |
| 文件 / 网络 | 无（`open`、`os.listdir` 报 `ENOENT`；无 `socket`/`urllib`/`subprocess`） |
| 第三方包 | 无 |
| 正则 | 不支持前瞻 / 后顾 / 命名分组 |

```python
from functools import lru_cache

@lru_cache(maxsize=None)
def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)

print(fib(50))                      # 12586269025
print([x * x for x in range(5)])    # [0, 1, 4, 9, 16]
```

#### 公式渲染

回答里的 `\[...\]` / `$$...$$` / `$...$` / `\(...\)` 都会渲染：
`\frac{a}{b}` 变成**竖排分数**，`x^2` 变上标，`\times`/`\alpha`/`\leq` 等变成对应符号。

⚠️ 没有引 KaTeX（1 MB+，为偶尔出现的公式不值得）—— 自己做结构，
**不认识的命令原样保留**，不会渲染成空白。

#### 上传文件与图片

- **图片**：以 OpenAI 的 `image_url`（Data URL）发给模型，气泡里可直接看大图；
- **纯文本**（`.md` / `.json` / `.txt` / 代码等）：正文拼进消息；
- 支持**粘贴**（截图后 Ctrl+V）与**拖放**；单文件 4 MiB 上限、最多 6 个。

⚠️ 图片**不落库**：4 MB 的图片 base64 后约 5.3 MB，远超 Durable Object
单行 2 MB 上限，写进去会直接失败。历史里保留 `[图片：名字]` 标注，
重新打开会话时图片不会复原 —— 这是刻意取舍，不是 bug。
文本附件的内容会完整保留在消息里。

### 它**不**做什么（如实说明）

- **不新增账号系统** —— 身份就是子 API Key，没有注册、登录、邮箱验证。
- **不渲染 Markdown 图片** —— `![](url)` 会显示成链接文本。
  渲染远端图片等于把「你正在看这条回答」告诉第三方，而聊天内容是私密的。
  同理 CSP 里 `img-src` 只有 `'self' data:`。
- **不做服务端会话记忆** —— 每轮请求都把完整上下文重新发一遍（OpenAI 协议本来如此）。
  故超长会话会受模型上下文窗口限制。
- **落库失败不会重发请求** —— 模型已经生成过一次，重发等于白花配额。
  这时消息仍显示在页面上，标注「未保存」并给一个「重试保存」按钮。

### 接口

聊天记录的读写都在 `/chat/api/*`，**一律要 `Authorization: Bearer`**：

| 方法与路径 | 作用 |
|---|---|
| `GET /chat/api/status` | 密钥自检（前端用它判断密钥是否可用） |
| `GET /chat/api/conversations?q=&before=&limit=` | 会话列表（游标分页 + 搜索） |
| `POST /chat/api/conversations` | 新建会话 |
| `GET /chat/api/conversations/:id` | 读单个会话 |
| `PATCH /chat/api/conversations/:id` | 改标题 / 模型 / 参数 |
| `DELETE /chat/api/conversations/:id` | 删除（软删除） |
| `GET /chat/api/conversations/:id/messages?before=&limit=` | 消息（尾部优先分页） |
| `POST /chat/api/conversations/:id/messages` | 追加消息（带 `clientToken` 幂等） |
| `POST /chat/api/messages/:id/truncate` | 从某条消息起截断（重新生成用） |

> ⚠️ 跨租户访问（拿别人的会话 id）与「不存在」**返回同一个 404** ——
> 否则接口就成了「这个 id 存在吗」的预言机。

---

## CPU 预算

Free 计划每次调用 CPU 上限 **10 ms**（Paid 才是 30 s）。超了报 `CPU time limit exceeded`，
表现为「用着用着就报错」—— 不是服务挂了，是这一次请求的计算量越界。

主路径为此做了针对性优化（`peekModel` 只读前 64 KiB、流式逐帧透传、不整包编码 body），
实测 514 KiB 请求的模型预读从 **14.5 ms 降到 3.6 ms**。

> ⚠️ 超大请求体叠加超大图片时**仍可能撞线**（base64 解码是纯 CPU）。
> 经常发送接近上限的请求，建议改走 Paid 计划或在客户端压缩。

---

## 已知限制

当前仍然存在的限制，完整版（含原因与排查过程）见
[AGENTS.md §9.17](AGENTS.md#917-面向用户的已知限制)。

| 项 | 影响 |
|---|---|
| **trae / lobsterai / gemini / raccoon 的登录** | 回调落在 `127.0.0.1`，Worker 收不到 ⇒ 只能「粘贴回调链接」；CodeArts 也走同一方式 |
| **opencode 每账号代理** | Workers 的 `fetch` 不接受 `dispatcher` ⇒ 多个匿名槽共享出口 IP，免费额度不能再靠多开扩容 |
| **流内换号未实现** | 需先消费整个 SSE 才能决定重发，与逐帧透传冲突（换号由 HTTP 状态驱动） |
| **zcode 签到 / 推理** | 签到需 headful Chromium 过阿里云 captcha；推理间歇返回 `405 / code 3012`，判为账号 / IP 级风控 |
| **`count_tokens` 是估算** | 拿不到官方 tokenizer，给的是保守估值（宁高不低），不是精确值 |
| **聚合路由不做缓存** | 每次请求现拉目录与到期时刻；「临期优先」的正确性依赖到期时刻够新，刻意优先正确性 |
| **聚合的到期时刻由各家 `balance()` 决定** | 查不到余额的家不参与排序 —— 不会把流量发给额度状态未知的渠道 |
| **用量按天聚合保留 90 天** | 更早的日键会被淘汰；明细只保留最近 500 条，故明细行数可能少于总数 |
| **带真实凭据的高频请求未验过 WAF** | IP 级护栏已实现，但触发条件本身没被真实命中过 |
| **`/chat` 未配置 `CREDENTIAL_KEY` 时不可用** | 没有服务端密钥就派生不出隔离分区，故**直接 503** —— 绝不退化成「所有用户共用一个分区」 |
| **`/chat` 的历史不上跨模型共享** | 每个会话记住自己的模型；换模型不会删消息，但上下文窗口取决于所选模型 |
| **`/chat` 的会话数有上限（500）** | 超出后**拒绝新建**并回 507 `conversation_limit_reached`。**不会自动删除任何已有会话** —— 由你自己决定删哪个。单会话消息上限 5000，到顶报 409 而不是静默截断 |
| **`/chat` 的分区总存储上限 512 MB** | 按真实 UTF-8 字节核算（中文 3 字节、Emoji 4 字节）。写满时**拒绝写入**并回 507，附已用量与上限；同样**不代删**历史。软删除的会话保留 7 天后才物理回收 |
| **`/chat/api/tools` 有频率上限** | 每个子密钥 2 分钟最多 40 次工具调用，超限回 429 并带 `Retry-After`。`http_get` 是模型可触发的出站通道，这是必要的闸门 |

本服务**绝不用空回复掩盖失败**：上游若返回没有正文、没有思考内容、也没有可识别错误帧的
响应，会明确报 502 `upstream_error` 并附上游原文片段（唯一例外是只调用工具的响应，
那时正文本来就是空的）。

---

## 使用边界

本项目**仅限本人授权账号自用**，明确反对：

- 批量注册小号 / 收购账号；
- 账号池出租、对外提供付费 API、二次加壳售卖。

技术方案不阻止这些用法，但本项目的开发意图不包含它们。批量注册与转售接口配额
违反目标平台的服务条款。

---

## 文档

| 文件 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | **唯一权威设计文档**：项目目标、可行性、架构、协议事实、实施记录与踩坑 |
| [DEPLOY.md](DEPLOY.md) | 部署细节：域名绑定、GitHub 自动部署、自检、移除服务 |
| [probe/](probe/) | 独立的出口 IP / WAF 验证探针 |

## License

MIT

---

## Star 趋势

<p align="center">
  <a href="https://star-history.com/#XuexGao/free-llm-router&Date">
    <picture>
      <source
        media="(prefers-color-scheme: dark)"
        srcset="https://api.star-history.com/svg?repos=XuexGao/free-llm-router&type=Date&theme=dark"
      />
      <source
        media="(prefers-color-scheme: light)"
        srcset="https://api.star-history.com/svg?repos=XuexGao/free-llm-router&type=Date"
      />
      <img
        alt="Star History Chart"
        src="https://api.star-history.com/svg?repos=XuexGao/free-llm-router&type=Date"
        width="720"
      />
    </picture>
  </a>
</p>
