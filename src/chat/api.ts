/**
 * `/chat/api/*` 的实现：鉴权 → 分区 → DO → 响应。
 *
 * ## 鉴权顺序（**不可调换**，每一层都在缩小攻击面）
 *
 * 1. **子密钥必须有效**（`authenticate`，复用既有实现，含配额/IP/过期检查）；
 * 2. **主密钥也能用**（管理员自用；语义是「管理员自己的聊天空间」）；
 * 3. 派生**分区名**（HMAC）—— 拿不到就 503，**绝不退化成共用分区**；
 * 4. 每个会话操作都**先确认该会话在本分区里存在**，否则 404。
 *
 * ## 为什么「不存在」与「不属于你」必须是同一个响应
 *
 * 如果别人的会话 id 返回 403、不存在的返回 404，那就成了一个**存在性预言机**：
 * 攻击者能逐个探测「这个 id 是不是别人的会话」。
 * ⇒ 两者统一 404，且**先查本分区**（跨分区的 id 在本分区根本查不到，天然 404）。
 *
 * ## 与 `/v1/*` 的关系
 *
 * 聊天**不自己调模型**：前端直接打既有的 `/v1/chat/completions`。
 * 故这里只负责**聊天记录的读写**，不碰上游、不碰账号池、不碰路由。
 * 这条边界让 `/chat` 天然继承网关的一切修复（AGENTS.md 的「同一个 bug 只修一半」纪律）。
 */

import type { Env } from '../env.js'
import { authenticate, clientIpOf, reserveQuota, type SubkeyContext } from '../gateway/authz.js'
import { jsonError, readBodyCapped } from '../gateway/http.js'
import { hashApiKey } from '../store/apikeys.js'
import type { ChatStoreDO } from './ChatStoreDO.js'
import { chatPartitionName, isChatPartitionName } from './tenant.js'
import { MAX_CONVERSATIONS } from './types.js'
import { runTool, toolBudget, toolCatalog, toolDefinitions } from './tools.js'

/**
 * 工具调用的速率限制：**每租户**每 2 分钟最多 40 次。
 *
 * 取值依据（不是拍脑袋）：
 * - 一次正常的工具密集对话，一轮里最多 3–5 次工具调用；
 * - 真人打字节奏下，2 分钟内连续不超过 8 轮 ⇒ 上限 24 次；
 * - 取 40 次留出「同一会话里连续重试」的余量，同时把
 *   「拿它当免费 HTTP 代理」的收益压到很低（40 × 256 KiB ≈ 10 MiB / 2 分钟）。
 */
const TOOL_RATE_LIMIT = 40
const TOOL_RATE_WINDOW_MS = 2 * 60 * 1000
/**
 * 高成本工具桶（PR3）：python 扣 3、http_get/正则扣 2，
 * 每 2 分钟 18 单位（约 python 6 次或 http_get 9 次）。
 * 总量桶仍是全部工具 40 次/2 分钟，两桶原子一起扣。
 */
const TOOL_HIGH_COST_LIMIT = 18
import {
  MAX_CHAT_BODY_BYTES,
  deriveTitle,
  isConversationId,
  isMessageId,
  newConversationId,
  newMessageId,
  normalizeClientToken,
  normalizeContent,
  normalizeCursor,
  normalizeLimit,
  normalizeModel,
  normalizeParams,
  normalizeQuery,
  normalizeRole,
  normalizeStatus,
  normalizeTitle,
} from './types.js'

/** JSON 响应（**聊天 API 专用**：统一 no-store，绝不缓存用户数据）。 */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // ⚠️ 聊天记录**绝不能**被任何中间层缓存：它是按密钥隔离的私有数据。
      'cache-control': 'no-store, private',
      // 明确禁止搜索引擎索引（与面板同口径）
      'x-robots-tag': 'noindex, nofollow',
    },
  })
}

/** 统一的错误形状（与网关一致：`{error:{message,type,code}}`）。 */
function fail(status: number, message: string, code: string): Response {
  return jsonError(status, message, code)
}

/** 单条工具记录的最大字符数（与 DO 侧的裁剪配合，双重保险）。 */
const MAX_TOOL_FIELD_CHARS = 20_000

/** 截断一个字符串字段（超长时保留头部并标注）。 */
function clip(value: string): string {
  return value.length > MAX_TOOL_FIELD_CHARS
    ? `${value.slice(0, MAX_TOOL_FIELD_CHARS)}…（已截断，原长 ${value.length}）`
    : value
}

/**
 * 规范化 `toolCalls`（**只保留已知字段，全部转成字符串**）。
 *
 * ⚠️ 客户端能往这里塞任何东西（包括深层嵌套对象）。逐个字段重建而不是
 * 直接透传，是这一层唯一的职责 —— 下面的 DO 存储不该为不可信形状兜底。
 */
function normalizeToolCalls(raw: unknown): Array<{ id: string; name: string; arguments: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ id: string; name: string; arguments: string }> = []
  // 上限 20 个：一轮里真调 20 个以上工具，几乎必然是异常输入
  for (const item of raw.slice(0, 20)) {
    if (item === null || typeof item !== 'object') continue
    const call = item as Record<string, unknown>
    const id = typeof call.id === 'string' ? call.id.slice(0, 200) : ''
    const name = typeof call.name === 'string' ? call.name.slice(0, 64) : ''
    const args = typeof call.arguments === 'string' ? clip(call.arguments) : ''
    // 名字为空就没法执行/重放，直接丢弃
    if (name === '') continue
    out.push({ id, name, arguments: args })
  }
  return out
}

/** 规范化 `toolResults`。 */
function normalizeToolResults(raw: unknown): Array<{
  id: string
  name: string
  arguments: string
  content: string
  ok: boolean
}> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ id: string; name: string; arguments: string; content: string; ok: boolean }> = []
  for (const item of raw.slice(0, 20)) {
    if (item === null || typeof item !== 'object') continue
    const result = item as Record<string, unknown>
    out.push({
      id: typeof result.id === 'string' ? result.id.slice(0, 200) : '',
      name: typeof result.name === 'string' ? result.name.slice(0, 64) : '',
      arguments: typeof result.arguments === 'string' ? clip(result.arguments) : '',
      content: typeof result.content === 'string' ? clip(result.content) : '',
      // ⚠️ 严格判 `false`：缺字段时按**成功**处理（历史数据没有这个字段），
      // 而 `undefined` 会让前端显示成一个既不是成功也不是失败的灰色状态。
      ok: result.ok !== false,
    })
  }
  return out
}

/**
 * 读请求体（带上限）。
 *
 * ⚠️ 上限用聊天自己的 `MAX_CHAT_BODY_BYTES`（4 MiB），不共用数据面的
 * `MAX_REQUEST_BYTES`（缺省 8 MiB）—— 两个不同语义的上限不该共用配置项。
 * 但**流式计数读取**复用网关的 `readBodyCapped`：原实现先
 * `request.text()` 全量读入再查长度，无/谎报 content-length 时超大体
 * 会先吃满内存才被判超限，等于没限。流式版逐块按字节累计、超限立即
 * cancel，且中文按 UTF-8 字节计（旧版按 UTF-16 长度预判还会漏判）。
 */
async function readBody(request: Request): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const declared = request.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared.trim())) {
    const bytes = Number.parseInt(declared.trim(), 10)
    if (Number.isSafeInteger(bytes) && bytes > MAX_CHAT_BODY_BYTES) {
      return {
        ok: false,
        response: fail(413, `请求体过大（上限 ${Math.round(MAX_CHAT_BODY_BYTES / 1024 / 1024)} MiB）`, 'request_too_large'),
      }
    }
  }
  const capped = await readBodyCapped(request, MAX_CHAT_BODY_BYTES)
  if (!capped.ok) {
    // 错误形状保持聊天 API 既有口径（413 文案不提数据面的环境变量）
    return capped.response.status === 413
      ? {
          ok: false,
          response: fail(413, `请求体过大（上限 ${Math.round(MAX_CHAT_BODY_BYTES / 1024 / 1024)} MiB）`, 'request_too_large'),
        }
      : { ok: false, response: fail(400, '无法读取请求体（连接中断）', 'invalid_request_error') }
  }
  const text = new TextDecoder('utf-8').decode(capped.value)
  if (text.trim() === '') return { ok: true, value: {} }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, response: fail(400, '请求体必须是 JSON 对象', 'invalid_request_error') }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, response: fail(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
}

/**
 * 解析出「这次请求属于哪个聊天分区」。
 *
 * @returns `stub` 或一个**可直接返回**的错误响应。
 */
async function resolveStore(
  request: Request,
  env: Env,
): Promise<
  | { stub: DurableObjectStub<ChatStoreDO>; subkey?: SubkeyContext }
  | { response: Response }
> {
  // ① 鉴权。⚠️ `model` 传空串：聊天记录接口与模型白名单无关 ——
  //    传一个模型名会让「某把密钥限制了模型」意外影响它**能不能读自己的历史**。
  const auth = await authenticate(request, env, '')
  if (auth.kind === 'none') {
    return { response: fail(401, '缺少或无效的 API Key（聊天记录需要子密钥或主密钥）', 'authentication_error') }
  }
  if (auth.kind === 'subkey-denied') {
    return { response: fail(auth.status, auth.reason, 'permission_error') }
  }
  if (auth.kind === 'rate-limited') {
    const seconds = Math.max(1, Math.ceil(auth.retryAfterMs / 1000))
    const response = fail(429, `鉴权失败次数过多，请 ${seconds} 秒后再试`, 'rate_limit_exceeded')
    response.headers.set('retry-after', String(seconds))
    return { response }
  }

  // ② 服务端密钥必须存在。⚠️ 没有它就派生不出分区名 ——
  //    此时**必须 503**，绝不允许退化成「所有用户共用一个分区」（那等于没有隔离）。
  const secret = env.CREDENTIAL_KEY
  if (secret === undefined || secret.trim() === '') {
    return {
      response: fail(
        503,
        '服务端未配置 CREDENTIAL_KEY，聊天记录无法分区存储。'
          + '请先执行 wrangler secret put CREDENTIAL_KEY 再使用聊天功能。',
        'chat_not_configured',
      ),
    }
  }

  // ③ 分区名：主密钥用固定字符串（管理员自己的空间），子密钥用 HMAC 派生。
  //
  // ⚠️ 主密钥**不参与** HMAC 派生：它的明文是 Worker secret，不该被拿去算任何东西；
  //    而「管理员自用一个分区」本来就不需要与子密钥的派生规则一致。
  //    这个固定名**不含密钥信息**，泄露了也只能证明「存在管理员空间」。
  let partition: string
  if (auth.kind === 'admin') {
    partition = 'k1-admin'
  } else {
    // ⚠️ 复用鉴权时已算过的哈希：**明文密钥不进入本模块**。
    //    `authenticate` 内部已经算过一次 SHA-256，这里再算一次是 1 次 SHA-256
    //    的成本（约微秒级），但换来的是「不把明文往下传」——
    //    值得，因为 DO 名会出现在日志里。
    partition = await chatPartitionName(secret, await hashApiKey(subkeyPlaintext(request)))
  }

  /*
   * 🔴 **分区名必须过形状校验**（真实缺陷，2026-12-13，安全审计 P3）。
   *
   * `isChatPartitionName` 早就写好、注释也写着「拿不到就 503」，
   * 但**全仓库没有任何调用点** —— 它是一条死代码，守卫从未生效。
   *
   * 若 `chatPartitionName` 因任何原因返回空串/异常形状，
   * `idFromName('')` 会把**所有租户**落进同一个默认 DO 而没有任何断言拦截，
   * 那是「隔离静默失效」的最坏形态。
   *
   * ⇒ 在这里接上：形状不符一律 503（与 `CREDENTIAL_KEY` 缺失同一条纪律：
   *   宁可拒绝服务，也不允许退化共用分区）。
   */
  /*
   * ⚠️ 管理员走的是**固定名 `k1-admin`**（不是 HMAC 派生），
   * 而 `isChatPartitionName` 的语义是「校验**子密钥**派生名」——
   * 故这里只对子密钥校验，管理员单独放行。
   * 把 `k1-admin` 塞进那个函数会让它失去意义（任何固定串都能伪装成派生名）。
   */
  if (auth.kind !== 'admin' && !isChatPartitionName(partition)) {
    return {
      response: fail(
        503,
        '聊天分区名派生异常，已拒绝服务（这不会损坏已有数据，请稍后重试或联系管理员）',
        'chat_not_configured',
      ),
    }
  }
  return {
    stub: env.CHAT_STORE.get(env.CHAT_STORE.idFromName(partition)),
    ...(auth.kind === 'subkey'
      ? { subkey: { record: auth.record, ip: clientIpOf(request) } }
      : {}),
  }
}

/**
 * 从请求里取子密钥明文（**只在本函数内使用，不返回给任何日志**）。
 *
 * ⚠️ 与 `clientKeyOf` 同口径（优先 `Authorization`，其次 `x-api-key`）。
 * 之所以再解析一次而不是让 `authenticate` 返回它：`AuthResult` 刻意**不含明文**
 *（那会让「不小心打日志」变成一个真实风险）。这里的返回值只在 `resolveStore`
 * 内部转成哈希，用完即弃。
 */
function subkeyPlaintext(request: Request): string {
  const header = request.headers.get('authorization') ?? ''
  const bearer = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  if (bearer !== '') return bearer
  return (request.headers.get('x-api-key') ?? '').trim()
}

/** 记录一次聊天 API 的用量（占用子密钥配额，与 `/v1/*` 同口径）。 */
/**
 * ⚠️ **刻意不在这里记配额**。
 *
 * 聊天元数据操作（列会话 / 改名 / 删除）不该消耗**模型**配额：那些配额是
 * 「调用模型的名额」，而一次改名用掉一个名额会让用户的可用次数莫名其妙地少。
 *
 * 真正的 token 记账发生在 `/v1/chat/completions` 那条路径上，且已经完整实现
 * （`settleUsage`）。在这里再记一次会让「请求数」翻倍 —— 而一个对不上的配额表
 * 比没有配额表更糟（`src/gateway/authz.ts` 文件头同一结论）。
 *
 * 故这里**什么都不做**，保留函数是给将来「独立的聊天操作配额」留位置时，
 * 唯一需要改动的地方只有这里。
 */

/**
 * 处理 `/chat/api/*`。
 *
 * @returns 响应；`undefined` 表示不是聊天 API 路径（由上层继续路由）。
 */
export async function handleChatApi(request: Request, env: Env, path: string): Promise<Response | undefined> {
  if (!path.startsWith('/chat/api/')) return undefined

  const rest = path.slice('/chat/api/'.length)
  const method = request.method

  // ── GET /chat/api/status ── 鉴权自检（前端用来判断密钥是否可用） ──
  if (rest === 'status' && method === 'GET') {
    const resolved = await resolveStore(request, env)
    if ('response' in resolved) return resolved.response
    const stats = await resolved.stub.stats()
    return json({
      ok: true,
      conversations: stats.conversations,
      // ⚠️ 不回显密钥，也**不回显分区名** —— 前端只需要知道「能用了」。
      // 分区名是隔离边界的一部分，连它也不该出现在任何响应体里。
    })
  }

  /*
   * ── /chat/api/tools ── 服务端工具（**在 Worker 里执行**）
   *
   * ## 为什么工具走这个端点而不是浏览器
   *
   * 浏览器执行需要把工具能力复制到前端；而真正的工具（HTTP 抓取、哈希、
   * 密码学随机）依赖 Worker 侧能力。放在这里还有一个安全收益：
   * **工具实现不在客户端**，模型输出无法通过改前端绕过 SSRF 校验。
   *
   * ## 鉴权口径与聊天记录一致
   *
   * 同样要求有效子密钥/主密钥 —— 工具会发起出站请求，
   * 不鉴权的话它就是一个人人可用的开放代理。
   */
  if (rest === 'tools') {
    if (method === 'GET') {
      const resolved = await resolveStore(request, env)
      if ('response' in resolved) return resolved.response
      // ⚠️ 返回**完整定义**（OpenAI `tools` 形状）而不仅是名字：
      // 前端要用它原样放进 `/v1/chat/completions` 的请求体。
      // 让前端自己抄一份 schema 必然与执行器漂移（这正是之前记录过的教训）。
      return json({ tools: toolCatalog(), definitions: toolDefinitions() })
    }

    if (method === 'POST') {
      const resolved = await resolveStore(request, env)
      if ('response' in resolved) return resolved.response
      const body = await readBody(request)
      if (!body.ok) return body.response

      const name = typeof body.value.name === 'string' ? body.value.name : ''
      if (name === '') return fail(400, '缺少 `name`（要执行的工具）', 'invalid_request_error')

      // ⚠️ 参数**必须**是字符串：模型给的就是 JSON 字符串，
      // 这里再接受对象形态会让「谁来 parse」变成两处逻辑。
      const rawArguments = typeof body.value.arguments === 'string'
        ? body.value.arguments
        : JSON.stringify(body.value.arguments ?? {})

      const model = typeof body.value.model === 'string' ? body.value.model : ''

      /*
       * 🔴 **必须限速**（真实缺口，2026-12-14 要求 P2）。
       *
       * 这个端点是本产品**唯一**由模型输出驱动、又能访问公网的通道
       *（`http_get` 每次最多 256 KiB，还可跟 3 跳重定向）。原先它只校验
       * 密钥有效性、**不计任何配额** ⇒ 一把有效子密钥就能把它当免费代理无限用。
       *
       * ⇒ 在 DO 侧做**按租户**的滑动窗口（每租户一份，互不影响）。
       * ⚠️ 必须在 `runTool` **之前**判定：超限的那一次不能产生出站流量。
       */
      const budget = toolBudget(name, rawArguments)
      const quota = await resolved.stub.takeToolQuotas(Date.now(), [
        { bucket: 'all', limit: TOOL_RATE_LIMIT, windowMs: TOOL_RATE_WINDOW_MS, cost: 1 },
        ...(budget === undefined
          ? []
          : [{ bucket: 'high', limit: TOOL_HIGH_COST_LIMIT, windowMs: TOOL_RATE_WINDOW_MS, cost: budget.cost }]),
      ])
      if (!quota.allowed) {
        const seconds = Math.max(1, Math.ceil(quota.retryAfterMs / 1000))
        const response = fail(
          429,
          `工具调用过于频繁（每 ${Math.round(TOOL_RATE_WINDOW_MS / 60000)} 分钟最多 ${TOOL_RATE_LIMIT} 次，`
            + `高成本工具另有更严上限），请 ${seconds} 秒后再试`,
          'rate_limit_exceeded',
        )
        // ⚠️ 带上 `Retry-After`，让客户端知道该等多久（而不是盲目重试）
        response.headers.set('retry-after', String(seconds))
        return response
      }

      /*
       * http_get 计入子密钥配额（PR3）：占 1 次请求数（不预留 token），
       * 与 /v1/* 同一原子预留。字节量由高成本桶 + 256 KiB 单次上限约束。
       * 主密钥不受限（与网关口径一致）。预留失败不产生出站流量。
       */
      if (name === 'http_get' && resolved.subkey !== undefined) {
        const reserved = await reserveQuota(env, resolved.subkey, model, 0)
        if (!reserved.ok) {
          return fail(reserved.status, reserved.message, 'rate_limit_exceeded')
        }
      }

      // 高成本工具并发租约：限速挡不住同一瞬间的并发洪泛
      let leaseId: string | undefined
      if (budget !== undefined) {
        leaseId = await resolved.stub.acquireToolLease(budget.leaseBucket, budget.leaseLimit, 120_000)
        if (leaseId === undefined) {
          const response = fail(429, '同类高成本工具正在并发执行，请稍后再试', 'rate_limit_exceeded')
          response.headers.set('retry-after', '5')
          return response
        }
      }
      try {
        const outcome = await runTool(name, rawArguments, {
          model,
          allowNetwork: true,
          // 自身域名从请求 Host 推导（不硬编码部署域名）
          selfHost: new URL(request.url).hostname,
        })
        return json({
          ok: outcome.ok,
          content: outcome.content,
          ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
        })
      } finally {
        if (leaseId !== undefined) {
          await resolved.stub.releaseToolLease(leaseId).catch(() => {})
        }
      }
    }

    return fail(405, `不支持的方法 ${method}`, 'method_not_allowed')
  }

  // ── /chat/api/conversations ──
  if (rest === 'conversations') {
    const resolved = await resolveStore(request, env)
    if ('response' in resolved) return resolved.response
    const stub = resolved.stub

    if (method === 'GET') {
      const url = new URL(request.url)
      const result = await stub.listConversations({
        query: normalizeQuery(url.searchParams.get('q')),
        before: normalizeCursor(url.searchParams.get('before')),
        beforeId: normalizeQuery(url.searchParams.get('beforeId')),
        limit: normalizeLimit(url.searchParams.get('limit')),
      })
      return json(result)
    }

    if (method === 'POST') {
      const body = await readBody(request)
      if (!body.ok) return body.response
      // ⚠️ 客户端可以自带 id（离线新建后同步），但**必须校验形状** ——
      // 否则任意字符串都能成为主键，既污染数据也让「非法 id」无从判定。
      const rawId = body.value.id
      const id = typeof rawId === 'string' && isConversationId(rawId) ? rawId : newConversationId()
      const model = normalizeModel(body.value.model)
      /*
       * 🔴 **容量拒绝必须翻译成可解释的 507**（2026-12-14 审查 P2）。
       *
       * 原来会话数超上限时后端会**静默删除最旧的会话**（只打日志）。
       * 现在改为拒绝新建并抛 `ChatCapacityError`：
       * 用户看到的是「请先删除一些会话」，而不是「我的历史莫名其妙少了」。
       */
      let result: Awaited<ReturnType<typeof stub.createConversation>>
      try {
        result = await stub.createConversation({
          id,
          title: normalizeTitle(body.value.title),
          model,
          params: normalizeParams(body.value.params),
          now: Date.now(),
        })
      } catch (error) {
        const name = (error as { name?: string })?.name
        if (name === 'ChatCapacityError') {
          const reason = (error as { reason?: string }).reason
          if (reason === 'conversation_count') {
            return fail(
              507,
              `会话数量已达上限（${MAX_CONVERSATIONS} 个）。`
                + '请删除一些不需要的会话后再新建 —— 我们不会自动删除你的历史记录。',
              'conversation_limit_reached',
            )
          }
          return fail(
            507,
            '聊天存储配额已用满，无法新建会话。请删除一些不需要的会话后重试。',
            'storage_quota_exceeded',
          )
        }
        throw error
      }
      return json({ conversation: result.conversation, created: result.created }, result.created ? 201 : 200)
    }

    return fail(405, `不支持的方法 ${method}`, 'method_not_allowed')
  }

  // ── /chat/api/conversations/:id[/messages] ──
  const conversationMatch = /^conversations\/([^/]+)(\/messages)?$/.exec(rest)
  if (conversationMatch !== null) {
    /*
     * ⚠️ decodeURIComponent 对畸形百分号编码会抛 URIError（真实缺陷，2026-12-13）。
     *
     * GET /chat/api/conversations/% 原本会穿过整个路由、落到 Worker 异常边界，
     * 回一个 **500 + 内部错误原文** —— 而正确答案是 **404**（这个 id 不存在）。
     * 500 既误导排查方向，又让未鉴权者能触发异常路径。
     */
    let id: string
    try {
      id = decodeURIComponent(conversationMatch[1] ?? '')
    } catch {
      return fail(404, '会话不存在', 'not_found')
    }
    const isMessages = conversationMatch[2] !== undefined

    // ⚠️ **非法 id 直接 404，不产生任何 DO 访问**。
    // 这既挡住探测，也省掉一次 RPC（Free 计划的 DO 请求配额是有限的）。
    if (!isConversationId(id)) {
      return fail(404, '会话不存在', 'not_found')
    }

    const resolved = await resolveStore(request, env)
    if ('response' in resolved) return resolved.response
    const stub = resolved.stub

    if (isMessages) {
      if (method === 'GET') {
        const url = new URL(request.url)
        const page = await stub.listMessages(id, {
          before: normalizeCursor(url.searchParams.get('before')),
          limit: normalizeLimit(url.searchParams.get('limit')),
        })
        if (page === undefined) return fail(404, '会话不存在', 'not_found')
        return json(page)
      }

      if (method === 'POST') {
        const body = await readBody(request)
        if (!body.ok) return body.response

        const role = normalizeRole(body.value.role)
        if (role === undefined) return fail(400, '`role` 必须是 user 或 assistant', 'invalid_request_error')

        const toolCalls = normalizeToolCalls(body.value.toolCalls)
        const toolResults = normalizeToolResults(body.value.toolResults)

        /**
         * 正文校验。
         *
         * 🔴 **工具轮次的消息正文本来就是空的**（真实缺陷，2026-12-11）：
         * 模型只说「我要调 calculate」，`content` 就是 `''`。
         * 原先这里无条件要求非空 ⇒ 落库被 400 拒绝 ⇒ 工具轮次消息**从未保存**
         * ⇒ 刷新后工具卡片消失，而且**上下文里缺了 `tool_calls`**，
         * 于是模型会重复调用同一个工具。
         *
         * ⚠️ 症状极具迷惑性：页面上工具调用**显示完全正常**（那是内存状态），
         * 只有刷新或看第二轮请求时才暴露；上游还会报一句
         * `tool call and result not match`（因为结果挂到了下一轮消息上）。
         *
         * ⇒ 判据改成「**要么有正文，要么有工具调用**」：
         * 两者都空才是非法消息（那确实是一条没有任何信息的记录）。
         */
        const rawContent = body.value.content
        const content = typeof rawContent === 'string'
          ? (rawContent === '' ? '' : normalizeContent(rawContent))
          : normalizeContent(rawContent)
        if (content === undefined) {
          return fail(
            400,
            `\`content\` 必须是非空字符串且不超过 ${MAX_CHAT_BODY_BYTES / 1024}K 字符（工具轮次可传空串 + toolCalls）`,
            'invalid_request_error',
          )
        }
        const hasAnyTool = toolCalls.length > 0 || toolResults.length > 0
        if (content === '' && !hasAnyTool) {
          return fail(400, '消息既没有正文也没有工具调用，无法保存', 'invalid_request_error')
        }
        // ⚠️ reasoning 也限长：它和正文一样会进 UI，无上限等于允许无限存储。
        const rawReasoning = typeof body.value.reasoning === 'string' ? body.value.reasoning : ''
        const reasoning = rawReasoning.length > 100_000 ? rawReasoning.slice(0, 100_000) : rawReasoning

        const rawId = body.value.id
        const messageId = typeof rawId === 'string' && isMessageId(rawId) ? rawId : newMessageId()

        /**
         * 工具调用 / 结果：**从不可信输入里只挑已知字段**。
         *
         * ⚠️ 不能直接把数组透传下去：那等于让客户端往 DO 里塞任意 JSON
         * （体积、深层嵌套、原型污染都得自己兜）。这里逐个字段重建，
         * 并全部强制成字符串 —— 前端与卡片渲染要的就是字符串。
         */

        /**
         * 追加消息。
         *
         * ⚠️ 这里必须显式断言返回类型。原因：`DurableObjectStub<ChatStoreDO>` 会把
         * DO 的方法签名做一次映射，而 `ChatStoreDO.appendMessage` 的入参里有
         * `unknown[]`（工具载荷）—— 映射对该类型处理不好，导致整个返回值被推成
         * `never`，于是后面 `result.created` 报「不存在于 never」。
         *
         * 断言而不是改 DO 签名：`unknown[]` 是这边**刻意**选的（工具载荷是
         * 不可信外部输入，不该给它一个具体形状）。类型映射的瑕疵不该反过来
         * 逼生产代码把类型放宽。
         */
        const appended = await stub.appendMessage({
          conversationId: id,
          id: messageId,
          role,
          content,
          reasoning,
          status: normalizeStatus(body.value.status),
          model: normalizeModel(body.value.model),
          now: Date.now(),
          clientToken: normalizeClientToken(body.value.clientToken),
          toolCalls,
          toolResults,
        }) as
          | { ok: true, message: unknown, created: boolean, messageCount: number }
          | { ok: false, reason: 'conversation_too_large' }
          | { ok: false, reason: 'storage_quota', usedBytes: number, limitBytes: number }
          | undefined
        /*
         * 🔴 **配额满时必须给用户可解释的错误**（2026-12-14 审查 P2）。
         *
         * 三种失败要分别说清，因为用户该做的事完全不同：
         * - 会话不存在 → 404（可能被别的标签页删了）
         * - 会话消息数满 → 409（新建会话即可）
         * - 分区总存储满 → **507**（必须自己删掉一些会话，我们**不代删**）
         *
         * ⚠️ 用 507 Insufficient Storage：语义就是「存储配额不足」，
         * 比 409/429 更准确；同时给 `usedBytes`/`limitBytes` 让客户端能显示进度。
         * ⚠️ 绝不在用户不知情时删除历史 —— 审查明确禁止静默删除。
         */
        if (appended === undefined) {
          const exists = await stub.getConversation(id)
          if (exists === undefined) return fail(404, '会话不存在', 'not_found')
          return fail(409, '这个会话的消息数已达上限，请新建会话继续', 'conversation_full')
        }
        if (appended.ok !== true) {
          if (appended.reason === 'conversation_too_large') {
            return fail(409, '这个会话的消息数已达上限，请新建会话继续', 'conversation_full')
          }
          const usedMb = Math.round(appended.usedBytes / 1048576)
          const limitMb = Math.round(appended.limitBytes / 1048576)
          return fail(
            507,
            `聊天存储配额已用满（${usedMb} MB / ${limitMb} MB）。`
              + '为避免影响其它功能，新的消息暂时无法保存。'
              + '请删除一些不再需要的会话后重试 —— 你的历史记录不会被自动删除。',
            'storage_quota_exceeded',
          )
        }
        const result = appended
        // ⚠️ 幂等命中返回 200（不是 201）：语义是「这条早就存过了」。
        return json(result, result.created ? 201 : 200)
      }

      return fail(405, `不支持的方法 ${method}`, 'method_not_allowed')
    }

    // ── 单会话 ──
    if (method === 'GET') {
      const conversation = await stub.getConversation(id)
      if (conversation === undefined) return fail(404, '会话不存在', 'not_found')
      return json({ conversation })
    }

    if (method === 'PATCH') {
      const body = await readBody(request)
      if (!body.ok) return body.response
      const patch: { title?: string; model?: string; params?: Record<string, number> } = {}
      if (body.value.title !== undefined) patch.title = normalizeTitle(body.value.title)
      if (body.value.model !== undefined) patch.model = normalizeModel(body.value.model)
      if (body.value.params !== undefined) patch.params = normalizeParams(body.value.params)
      if (Object.keys(patch).length === 0) {
        return fail(400, '没有可修改的字段（支持 title / model / params）', 'invalid_request_error')
      }
      const conversation = await stub.updateConversation(id, patch, Date.now())
      if (conversation === undefined) return fail(404, '会话不存在', 'not_found')
      return json({ conversation })
    }

    if (method === 'DELETE') {
      const deleted = await stub.deleteConversation(id, Date.now())
      // ⚠️ 删别人的 / 不存在的都是 404，语义一致（见文件头的「存在性预言机」说明）。
      if (!deleted) return fail(404, '会话不存在', 'not_found')
      return json({ ok: true })
    }

    return fail(405, `不支持的方法 ${method}`, 'method_not_allowed')
  }

  // ── /chat/api/messages/:id（截断，用于「重新生成」） ──
  const truncateMatch = /^messages\/([^/]+)\/truncate$/.exec(rest)
  if (truncateMatch !== null) {
    if (method !== 'POST') return fail(405, `不支持的方法 ${method}`, 'method_not_allowed')
    // ⚠️ 同上：畸形编码 ⇒ 404，而不是 500
    let messageId: string
    try {
      messageId = decodeURIComponent(truncateMatch[1] ?? '')
    } catch {
      return fail(404, '消息不存在', 'not_found')
    }
    if (!isMessageId(messageId)) return fail(404, '消息不存在', 'not_found')
    const body = await readBody(request)
    if (!body.ok) return body.response
    const conversationId = typeof body.value.conversationId === 'string' ? body.value.conversationId : ''
    if (!isConversationId(conversationId)) return fail(404, '会话不存在', 'not_found')

    const resolved = await resolveStore(request, env)
    if ('response' in resolved) return resolved.response
    const removed = await resolved.stub.truncateFromMessage(conversationId, messageId, Date.now())
    if (removed === undefined) return fail(404, '会话或消息不存在', 'not_found')
    return json({ ok: true, removed })
  }

  return fail(404, `未知的聊天接口：${path}`, 'not_found')
}

/**
 * 生成一条消息的 id（供前端在**发送前**生成，用于幂等）。
 *
 * ⚠️ 前端自己生成而不问服务端要：那样「发送 → 网络断 → 重试」时能带**同一个**
 * idempotency token，服务端才能识别出重复。若由服务端生成，重试就是一次新插入。
 */
export function clientMessageId(): string {
  return newMessageId()
}

/** 从首条用户消息推导标题（路由层在首次落库后调用）。 */
export { deriveTitle }
