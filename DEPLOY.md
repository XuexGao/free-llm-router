# 部署说明

## 当前线上状态

| 项 | 值 |
|---|---|
| **对外入口** | **`https://api.xiegao.top`**（Worker Route，`api.xiegao.top/*` → `free-llm-router`） |
| **管理面板** | <https://api.xiegao.top/panel/> |
| **聊天应用** | <https://api.xiegao.top/chat/> |
| 备用入口 | ⚠️ **`*.workers.dev` 在当前网络区域已不可用** —— 见下 |

## 🔴 `*.workers.dev` 不可用时的排查与结论（2026-12-11 实测）

**现象**：`https://<worker>.<subdomain>.workers.dev` 一律返回
`error code: 1101 · Worker threw exception`，浏览器标题就是
「Worker threw exception | …workers.dev | Cloudflare」。

**排除过程**（每一步都在缩小范围，不要跳步）：

| 检查 | 结果 | 说明 |
|---|---|---|
| 同一子域下的**其它** Worker（含此前正常的 `nodewarden`） | 同样 1101 | ⇒ 不是我这一个 Worker 的问题 |
| 部署一个 **Hello World** Worker | 同样 1101 | ⇒ 不是代码问题 |
| Cloudflare GraphQL `workersInvocationsAdaptive` | **这些请求一次都没被记录** | ⇒ 请求在**边缘**就失败，压根没进 Worker |
| 换 **自定义域 / Route**（`api.xiegao.top`） | **立即 200** | ⇒ 不是账号、不是配额、不是代码 |
| 账号状态 / subdomain / 迁移 / secrets | 全部正常 | ⇒ 平台侧账号无异常 |

**结论**：`workers.dev` 这个**共享域名**在该账号所处的网络区域被阻断，
而**自有域名走 Route 完全正常**。

**⇒ 部署到自有域名是这里唯一可用的入口，不是「可选优化」。**

⚠️ 排查时两个**假线索**会把人带偏，都实测遇到过：

1. 经本机代理访问时返回的是 `500`（而不是 1101），**看起来像 Worker 崩了**；
   而直连才发现是连接超时 / 边缘拒绝。⇒ 判断「服务端是否正常」时，
   **先确认网络路径**，不要拿代理返回的状态码当结论。
2. `wrangler tail` 在这个网络下**连不上**（`ETIMEDOUT`），拿不到实时日志。
   ⇒ 改问 GraphQL 分析接口：**「请求有没有被记录」**这一个问题，
   就能把「Worker 抛异常」与「请求没到 Worker」区分开 —— 而这两者的
   修复方向完全相反。

## 重新部署

```bash
# 认证（二选一）
npx wrangler login
# 或
export CLOUDFLARE_API_TOKEN=<token>   # 需 "Edit Cloudflare Workers" 权限

npm install
npm run deploy
```

**secret 已设置**，重新部署不需要重设（`wrangler deploy` 不会清除已有 secret）。

⚠️ **`/chat` 需要一个额外的 DO 迁移**：`ChatStoreDO` 是通过
**追加的 `v2` tag** 落地的，见 `wrangler.jsonc` 的 `migrations`。
不要改 `v1`（它已应用过，改动会被拒绝；删掉会丢账号池存储）。

```bash
# 部署后自检（含 /chat）
BASE=https://api.xiegao.top
KEY=<你的 API_KEY>
curl -s "$BASE/healthz"
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/chat/"
curl -s -H "Authorization: Bearer $KEY" "$BASE/chat/api/status"   # {"ok":true,...}
```

> ⚠️ **绑定方式为什么是 Route 而不是 Custom Domain**（2026-10-11 变更）
>
> **Custom Domain 会由 Cloudflare 自己托管那条 DNS 记录** —— 你改不了它，
> 一改绑定就失效。而 **Route 只按 pattern 匹配，DNS 记录完全归你**。
>
> ⇒ 若要做**优选 IP / 优选域名**，**必须**用 Route：优选的前提就是你
> 自己控制那条 DNS 记录（指到自己选的 IP / CNAME）。
>
> ⚠️ 迁移步骤（已执行）：
> 1. 删除 Custom Domain 绑定
>    （`DELETE /accounts/{id}/workers/domains/{domain_id}`）
>    —— ⚠️ 它**会连带删掉 CF 自动建的那条 DNS 记录**，故必须先准备好替代记录，
>    否则域名会立刻解析失败；
> 2. 自己加一条 DNS 记录指向 Worker；
> 3. Route 保持不动（本例中它**早已存在**，无需新建）。
>
> ⚠️ **Route 通常要求 DNS 记录是「已代理」（橙云）** ——
> Worker Route 只在**经过 Cloudflare 网络**的流量上触发。
> 实测：本域名在特定优选配置下（未开橙云）**仍然可用且返回 200**，
> 但 `cf-ray` / `server: cloudflare` 仍在，说明流量确实经过 CF。
> 若你的优选方案改成灰云后 Route 不触发（表现为 404 / 连不上），
> 那就必须开橙云，或改用 Custom Domain 放弃优选。

> `/` 根路径返回 **401**（需密钥）—— 这是刻意的，避免被扫到。
> 面板在 `/panel/`，它本身不含敏感数据，但所有数据接口都要 `Authorization`。

## ⚠️ 两个容易踩的坑（都实测踩过）

### 1. 一旦配置里出现 `routes`，`workers.dev` 会被默认关闭

若此时自定义域的 DNS 还没生效，服务会**完全不可达**（workers.dev 404 + 域名解析失败）。
故 `wrangler.jsonc` 里**显式保留** `"workers_dev": true` 作为兜底入口。不要删。

### 2. 自定义域用 `PUT` 而不是 `POST`

绑定域名时 `POST /accounts/{id}/workers/domains` 返回
`405 Method not allowed for this authentication scheme`，
**改用 `PUT` 同一个端点即可成功**：

```bash
curl -X PUT -H "Authorization: Bearer $CF_TOKEN" -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/domains" \
  -d "{\"zone_id\":\"$ZONE\",\"hostname\":\"<你的域名>\",\"service\":\"workbuddy-gateway\",\"environment\":\"production\"}"
```

**用自定义域 API 不需要 DNS 写权限** —— Cloudflare 会自动创建对应的 DNS 记录。
（本项目 token 没有 DNS 权限，用 `routes` 配置时就得手工建 DNS；用自定义域 API 则不需要。）

## secret 说明

| secret | 用途 | 未设置的后果 |
|---|---|---|
| `API_KEY` | 面板与全部 API 的口令 | 所有请求 401（fail-closed） |
| `CREDENTIAL_KEY` | 凭据 AES-GCM 加密密钥，**同时**用于派生 `/chat` 的隔离分区 | **拒绝写入凭据**（不静默明文落盘）；`/chat` 返回 503 |

> ⚠️ `API_KEY` 请用上面的命令生成**至少 32 字符的随机值**，不要用短口令：
> 它是面板与全部 API 的唯一主口令。短于 32 字符时服务只打警告、不拒绝
> （避免存量部署升级后全站 401），但可被在线爆破的风险显著更高；
> 鉴权失败另有按 IP 限速（5 分钟 30 次）兜底，不能替代强口令。
>
> ⚠️ `CREDENTIAL_KEY` **定下来就不要换**：换掉之后已有凭据解不开，
> 且 `/chat` 的分区名全部变化 —— 表现为「聊天记录全没了」
>（其实还在旧分区里，只是再也走不到）。

```bash
openssl rand -base64 32 | npx wrangler secret put API_KEY
openssl rand -base64 32 | npx wrangler secret put CREDENTIAL_KEY
```

### `/chat` 需要额外的 DO 迁移（**已包含在 `wrangler.jsonc` 里**）

`/chat` 用一个新的 Durable Object 类 `ChatStoreDO`（每个子 API Key 一个实例）。
它的迁移是**追加**的 `v2`：

```jsonc
"migrations": [
  { "tag": "v1", "new_sqlite_classes": ["AccountPoolDO", "TaskRunnerDO"] },
  { "tag": "v2", "new_sqlite_classes": ["ChatStoreDO"] }
]
```

> ⚠️ **不要改 `v1`**：那个 tag 已经在线上应用过，改动会被 Cloudflare 拒绝；
> 而删掉它会让两个**已有 DO 的存储**失去归属 —— 那会丢账号池。
> 新增的类一律**追加新 tag**。

> ⚠️ 用 `new_sqlite_classes`（**不是** `new_classes`）：Free 计划只支持 SQLite 后端。

部署后验证：

```bash
BASE=https://<你的域名>
KEY=<你的 API_KEY>

curl -s "$BASE/chat/" -o /dev/null -w '%{http_code}\n'                       # 200
curl -s -H "Authorization: Bearer $KEY" "$BASE/chat/api/status"            # {"ok":true,...}
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/chat/api/status"           # 401（未带密钥）
```

## 其他可选配置

这些**不是 secret**，直接写进 `wrangler.jsonc` 的 `vars`：

| 配置项 | 缺省 | 说明 |
|---|---|---|
| `MAX_REQUEST_BYTES` | `8388608`（8 MiB） | 数据面请求体上限，**单位是字节**。`0` = 不限制。超限返回可读 413 |
| `UPSTREAM_CHAT_BASE` / `UPSTREAM_BILLING_BASE` / `UPSTREAM_WEB_BASE` | 见 `wrangler.jsonc` | 上游域名（国内版），**必须 HTTPS**（本地 mock 可用 loopback HTTP，配置不合规会直接报错）。国际版恒用官方域名，不走这里 |

⚠️ `MAX_REQUEST_BYTES` 只接受**纯十进制整数**。`8MiB` / `1e9` 这类会被当作
未设置而回落默认 —— 刻意不猜（`Number('0x10')` 是 16，那种「猜对了」反而危险）。
超过 1 GiB 也按误填处理。

## 绑定 GitHub 自动部署（可选）

Dashboard → Workers & Pages → `free-llm-router` → **Settings** → **Build** →
Connect to Git → 选 `XuexGao/free-llm-router`。

> ⚠️ **Worker 名是 `free-llm-router`，必须与 `wrangler.jsonc` 的 `name` 一致** ——
> 它是 Worker 在 Cloudflare 上的身份，而 Durable Object 存储**按 Worker 隔离**。
> 在这里改名的后果见 `wrangler.jsonc` 开头的说明（**会新建一个空 Worker，
> 账号池里的全部账号读不到**）。改名请在网页端做，然后同步那一行。

- Build command：`npm ci`（**不要用 `npm install`**，理由见下）
- Deploy command：`npx wrangler deploy`

### ⚠️ 构建环境用 `npm ci` —— 一次真实的构建失败（2026-10-17）

Cloudflare 的构建默认执行 `npm clean-install`（即 `npm ci`），
它在 **npm 10.9.2** 下会做**严格的 peer 依赖校验**：

```
npm error code ERESOLVE
npm error While resolving: wrangler@4.147.0
npm error Found: @cloudflare/workers-types@4.20260702.1
npm error Could not resolve dependency:
npm error peerOptional @cloudflare/workers-types@"^5.20261001.1" from wrangler@4.147.0
npm error Conflicting peer dependency: @cloudflare/workers-types@5.20261016.1
```

**根因**：`wrangler@4.147.0` 把 `@cloudflare/workers-types` 的 peer 要求提到了
**主版本 `^5`**，而项目当时锁的是 `^4` ⇒ **主版本不相容**。

⚠️⚠️ **两个值得记住的点**：

1. **它标着 `peerOptional`，但 `npm ci` 照样报错** ——
   「optional」不等于「不校验」。我一度因为看到 `optional: true` 而以为无关。
2. **本地 `npm ci` 通过，Cloudflare 却失败** —— 本地是 **npm 11**（行为更宽松），
   Cloudflare 是 **npm 10.9.2**。
   ⇒ **验证构建问题的唯一可靠办法是用同款 npm 版本复现**：
   ```bash
   npx -y npm@10.9.2 ci        # 与 Cloudflare 构建环境一致
   ```

**修法**：把 `@cloudflare/workers-types` 升到 `^5`（`wrangler` 要求的主版本）。
升级后 typecheck 0 错误、单测全过 —— 说明 v5 对本项目**无破坏性变更**
（它只经 `tsconfig.json` 的 `types` 数组全局引入，代码里没有直接 import）。

⚠️ **secret 不会随 Git 部署带入**，需在 **Settings → Variables and Secrets** 手工加。

## 自检

```bash
BASE=https://<你的域名>
KEY=<你的 API_KEY>

curl -s "$BASE/healthz"                                          # {"ok":true}
curl -s -H "Authorization: Bearer $KEY" "$BASE/admin/pool?realm=cn"
curl -s -H "Authorization: Bearer $KEY" "$BASE/admin/waf?realm=cn"   # IP 级护栏状态
curl -s -H "Authorization: Bearer $KEY" "$BASE/v1/models" | head -c 200
```

## 移除

```bash
npx wrangler delete workbuddy-gateway
# 验证探针（不需要可删）
npx wrangler delete workbuddy-egress-probe
```
## 发布、版本标记与回滚（PR8）

- 版本标记：每次生产部署打 tag `v<package.json version>-<yyyymmdd>`（如 `v0.1.0-20261216`），
  并以 `npx wrangler deploy --var BUILD_SHA:$(git rev-parse HEAD)` 注入版本，
  部署后 `curl https://<域名>/healthz` 核对 `version` 与 tag 对应 commit 一致。
  升版本时同步改 `package.json` 的 `version` 并在同一 commit 打 tag，不要只改一边。
- 部署后冒烟清单：`/healthz` 200 且 version 正确 → 面板可登录 → `/v1/models` 带子密钥 200、
  不带 401 → 一次最小 chat 请求成功 → `/chat/` 可打开并能列会话 → Cron 下一整点无异常日志。
- 回滚：`git checkout <上一个 tag> && npx wrangler deploy --var BUILD_SHA:$(git rev-parse HEAD)`，
  再跑冒烟清单。或用 Cloudflare 控制台 Workers → Deployments 回滚到上一版本。
- **不可回滚清单**（回滚代码救不回，部署前单独评估）：
  - DO 迁移 tag 一旦应用不可改/删（新增类只能追加 tag）；
  - 已写入的新格式状态（配额 SQL 表、加密登录会话、备份快照格式）旧代码可能不认识；
  - 已轮换的一次性 refresh token、已消费的回调 state；
  - `CREDENTIAL_KEY` 更换后旧密文不可解（见下轮换流程）。
- source maps 已开启上传（`upload_source_maps: true`），线上堆栈可映射回 TS 源码。

## 备份、恢复与密钥轮换（PR8）

- 导出：`BASE_URL=https://<域名> API_KEY=<主密钥> BACKUP_PASSPHRASE=<≥16 字符口令> npm run export:do cn`
  生成加密文件 `do-export-cn.enc`（账号状态 + 凭据密文，口令 AES-256-GCM 再加密）。
  `global` 域同理传 `global`。建议存到 R2/离线介质，**口令与 `CREDENTIAL_KEY` 分开保管**。
- 校验：`BACKUP_PASSPHRASE=... node scripts/do-export.mjs --decrypt do-export-cn.enc`
  只打印账号/凭据条数，不落明文。恢复演练至少每季度在 Preview 做一次。
- 恢复：解密得到快照 JSON 后，以主密钥 `POST /admin/backup/import`
  （body `{realm, snapshot}`）导入；upsert 语义，不删快照外账号。导入后跑冒烟清单。
- `CREDENTIAL_KEY` 轮换（双钥过渡，当前为人工清单）：
  1. 先导出备份并校验；2. 新部署同时配置新钥为 `CREDENTIAL_KEY`、旧钥为待实现的
  `CREDENTIAL_KEY_OLD`（代码支持双钥读、新钥写后再执行，**未支持前不要直接换钥**）；
  3. 全量重加密凭据与登录会话后移除旧钥；4. 冒烟 + 再导出一份新备份。
  在双钥支持落地前，`CREDENTIAL_KEY` 丢失 = 凭据全量不可解，只能逐个重新登录，
  因此它必须与备份口令一起进密码管理器离线保存。
