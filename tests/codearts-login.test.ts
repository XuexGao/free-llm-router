/**
 * CodeArts 浏览器回跳登录流程的单测（**全部走 mock fetch，零真实请求**）。
 *
 * ## ⚠️ 本文件绝不能打真实端点（读之前先看这条）
 *
 * CodeArts 的 `refresh_token` 是**单次使用**的：对真实凭据发一次续期请求就会
 * 把用户本机那份凭据废掉（`src/providers/types.ts` 的
 * 「轮换型 refresh token 的操作纪律」，以及 AGENTS.md 记录过的两次真实事故）。
 * 故这里所有网络交互都由注入的 `fetcher` 承担，**没有一处**使用全局 fetch。
 *
 * ## 这些断言锁的是什么
 *
 * 1. **URL 协议**：两级跳的 URL 必须与参考实现逐字同形（参数名写错 = 浏览器侧
 *    400，且现象是「点了没反应」，极难归因）；
 * 2. **两种响应形态**都能归一化，且**缺 SK 时不产出凭据**（源实现会产出永远
 *    401 的凭据 —— 我们刻意更严）；
 * 3. **轮询循环**的四条路径：成功 / 仍未就绪 / 终态错误 / 非 JSON 响应；
 * 4. **回灌 `parseCredential`**：登录拿到的材料必须能落成与「粘贴导入」**同形**
 *    的 `ProviderCredential`（否则同一账号会变成两条记录）。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  buildCodeArtsCallbackUrl,
  buildCodeArtsLoginUrl,
  codeArtsTicketCredentialToProvider,
  CODEARTS_LOGIN_BASE,
  CODEARTS_LOGIN_CALLBACK_PATH,
  CODEARTS_LOGIN_PLUGIN_NAME,
  CODEARTS_LOGIN_PLUGIN_VERSION,
  CODEARTS_LOGIN_STATE_TTL_MS,
  CODEARTS_OAUTH_PLUGIN_NAME,
  CODEARTS_OAUTH_PORTAL,
  CODEARTS_OAUTH_REDIRECT_PATH,
  CODEARTS_STS_TOKEN_ENDPOINT,
  CODEARTS_TICKET_ENDPOINT,
  exchangeCodeArtsAuthorizationCode,
  extractCodeArtsAuthorizationCode,
  fetchCodeArtsTicket,
  generateCodeArtsLoginState,
  HUAWEI_AUTH_BASE,
  parseCodeArtsTicketResponse,
  pollCodeArtsTicket,
  readCodeArtsTicketError,
  startCodeArtsBrowserLogin,
  type CodeArtsTicketMaterial,
} from '../src/providers/codearts.ts'
import { findProvider } from '../src/providers/index.ts'
import { ProviderError } from '../src/providers/types.ts'

/** 造一个只回固定响应的 mock fetch，并记录收到的调用。 */
function mockFetcher(responses: Array<() => Response | Promise<Response>>): {
  fetcher: typeof fetch
  calls: Array<{ url: string; headers: Headers; method: string; body: string | undefined }>
  count: () => number
} {
  const calls: Array<{ url: string; headers: Headers; method: string; body: string | undefined }> = []
  let index = 0
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({
      url,
      headers: new Headers(init?.headers),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
    })
    const factory = responses[Math.min(index, responses.length - 1)]
    index += 1
    if (factory === undefined) throw new Error('mock 没有更多响应')
    return await factory()
  }) as unknown as typeof fetch
  return { fetcher, calls, count: () => index }
}

/** JSON 响应。 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 一份完整的「形态 1」响应体（华为 IAM credential 形）。 */
const SHAPE_CREDENTIAL = {
  credential: {
    access: 'AKEXAMPLE',
    secret: 'SKEXAMPLE',
    securitytoken: 'TOKENEXAMPLE',
    expires_at: '2030-01-01T00:00:00Z',
  },
  domain_id: 'domain-1',
  user_id: 'user-1',
  user_name: '张三',
}

/** 一份完整的「形态 2」响应体（华为 IAM result 形）。 */
const SHAPE_RESULT = {
  result: {
    accessKeyId: 'AK2',
    secretAccessKey: 'SK2',
    securityToken: 'ST2',
    expiration: '2031-02-03T04:05:06Z',
  },
}

// ─────────────────── ① URL 协议 ───────────────────

test('登录 URL 是两级跳，且 auth_callback_url 指向**我们自己的**回调地址', () => {
  const callbackUrl = 'https://example.workers.dev/login/codearts/callback/abc123'
  const { redirectUrl, loginUrl } = buildCodeArtsLoginUrl(callbackUrl, 'ticket-1')

  // 第一级：doer/redirect —— 参数名与参考实现 login.ts:27 逐字对齐
  assert.ok(redirectUrl.startsWith(`${CODEARTS_LOGIN_BASE}?`), redirectUrl)
  assert.ok(redirectUrl.includes(`auth_callback_url=${encodeURIComponent(callbackUrl)}`),
    '回调地址必须整体 URL 编码（不编码会被 query 里的 & 截断）')
  assert.ok(redirectUrl.includes(`plugin-name=${CODEARTS_LOGIN_PLUGIN_NAME}`), '插件名必须带')
  assert.ok(redirectUrl.includes(`plugin-version=${CODEARTS_LOGIN_PLUGIN_VERSION}`), '插件版本必须带')
  assert.ok(redirectUrl.includes('ticket_id=ticket-1'), 'ticket_id 必须在第一级 URL 里')
  assert.ok(redirectUrl.includes('IdeaType=jetbrains'), 'IdeaType 对齐真实插件')

  // 第二级：华为登录页，service 参数里裹着整个 redirectUrl
  assert.ok(loginUrl.startsWith(`${HUAWEI_AUTH_BASE}?service=`), loginUrl)
  assert.equal(decodeURIComponent(loginUrl.slice(`${HUAWEI_AUTH_BASE}?service=`.length)), redirectUrl,
    'service 必须就是第一级 URL（解码后完全相等）')
})

test('⚠️ 回调地址**不带 query**（state 走路径），这样华为怎么拼 secret 都不会冲突', () => {
  // 依据：参考实现的回调 URL 是 `http://127.0.0.1:<port>/authentication`（login.ts:26），
  // 本身不带 query ⇒ 无法推断华为是「合并 query」还是「字符串拼 ?secret=」。
  // state 放路径里对两种行为都成立。
  const url = buildCodeArtsCallbackUrl('https://example.workers.dev', 'deadbeef')
  assert.equal(url, `https://example.workers.dev${CODEARTS_LOGIN_CALLBACK_PATH}/deadbeef`)
  assert.ok(!url.includes('?'), '回调 URL 不得带 query')
})

test('回调地址取请求 origin（自定义域与 workers.dev 都自动正确）', () => {
  assert.ok(buildCodeArtsCallbackUrl('https://a.example.com/', 's').startsWith('https://a.example.com/login/'))
  assert.ok(buildCodeArtsCallbackUrl('https://b.workers.dev', 's').startsWith('https://b.workers.dev/login/'))
})

test('⚠️ state 必须是不可猜的强随机（它是免鉴权路径上唯一的能力凭证）', () => {
  const a = generateCodeArtsLoginState()
  const b = generateCodeArtsLoginState()
  assert.match(a, /^[0-9a-f]{64}$/, '32 字节 → 64 位小写 hex')
  assert.notEqual(a, b, '两次生成必须不同')
  // 会话 10 分钟过期：能力凭证的窗口不能长（参考实现的浏览器那一程是 180 秒）
  assert.equal(CODEARTS_LOGIN_STATE_TTL_MS, 10 * 60 * 1000)
})

// ─────────────────── ② 两种响应形态的归一化 ───────────────────

test('形态 1（credential{access,secret,securitytoken}）能归一化', () => {
  const material = parseCodeArtsTicketResponse(SHAPE_CREDENTIAL)
  assert.notEqual(material, null)
  assert.equal(material?.access_key_id, 'AKEXAMPLE')
  assert.equal(material?.secret_access_key, 'SKEXAMPLE')
  assert.equal(material?.security_token, 'TOKENEXAMPLE')
  assert.equal(material?.expires_at, '2030-01-01T00:00:00Z')
  assert.equal(material?.user_id, 'user-1', 'user_id 是 uid 的来源，不能丢')
  assert.equal(material?.user_name, '张三')
})

test('形态 2（result{accessKeyId,secretAccessKey,securityToken,expiration}）能归一化', () => {
  const material = parseCodeArtsTicketResponse(SHAPE_RESULT)
  assert.notEqual(material, null)
  assert.equal(material?.access_key_id, 'AK2')
  assert.equal(material?.secret_access_key, 'SK2')
  assert.equal(material?.security_token, 'ST2')
  assert.equal(material?.expires_at, '2031-02-03T04:05:06Z')
})

test('载荷被包在 data 里时也能归一化（网关版本差异）', () => {
  const material = parseCodeArtsTicketResponse({ data: SHAPE_CREDENTIAL })
  assert.equal(material?.security_token, 'TOKENEXAMPLE')
})

test('⚠️ 缺 SK 时**不**产出凭据（源实现会给一个永远 401 的凭据）', () => {
  // 参考实现 login.ts:37-47 只要 access + securitytoken 非空就返回，
  // `secret_access_key` 允许是空串 —— 但没有 SK 就无法完成 SDK-HMAC-SHA256 签名。
  // 这里刻意更严：缺任一项都当作「尚未就绪」继续轮询。
  const partial = { credential: { access: 'AK', securitytoken: 'ST' } }
  assert.equal(parseCodeArtsTicketResponse(partial), null)
  assert.equal(parseCodeArtsTicketResponse({ credential: { access: 'AK', secret: 'SK' } }), null)
  assert.equal(parseCodeArtsTicketResponse({ result: { accessKeyId: 'AK', secretAccessKey: 'SK' } }), null)
})

test('未就绪 / 非对象载荷返回 null（而不是抛错）', () => {
  for (const body of [{}, { code: 0, message: 'waiting' }, null, 'html', [], 42]) {
    assert.equal(parseCodeArtsTicketResponse(body), null, `应判未就绪：${JSON.stringify(body)}`)
  }
})

test('服务端把标识符下发成数字时也能读（readString 的兼容分支）', () => {
  const material = parseCodeArtsTicketResponse({
    credential: { access: 'AK', secret: 'SK', securitytoken: 'ST' },
    user_id: 12345,
  })
  assert.equal(material?.user_id, '12345')
})

// ─────────────────── ③ 显式错误判据 ───────────────────

test('⚠️ 显式业务错误必须能识别为终态（参考实现会白轮询 120 次）', () => {
  const cases: unknown[] = [
    { error_code: 'APIG.0301', error_msg: 'verify ak sk signature fail' },
    { error: 'invalid_grant', error_description: 'secret 无效' },
    { code: 401, message: 'unauthorized' },
    { success: false, message: 'ticket 已失效' },
  ]
  for (const body of cases) {
    const failure = readCodeArtsTicketError(body)
    assert.notEqual(failure, undefined, `应识别为错误：${JSON.stringify(body)}`)
    assert.equal(failure?.transient, false, `应判终态：${JSON.stringify(body)}`)
  }
})

test('5xx / 429 判为**瞬时**（继续轮询，不立刻判死）', () => {
  assert.equal(readCodeArtsTicketError({ code: 503, message: 'busy' })?.transient, true)
  assert.equal(readCodeArtsTicketError({ code: 429, message: 'slow down' })?.transient, true)
})

test('成功信封（code=0/200）不算错误', () => {
  assert.equal(readCodeArtsTicketError({ code: 0, message: 'ok' }), undefined)
  assert.equal(readCodeArtsTicketError({ code: 200 }), undefined)
  assert.equal(readCodeArtsTicketError({}), undefined)
})

// ─────────────────── ④ 单次请求（fetchCodeArtsTicket） ───────────────────

test('单次请求：URL 与三个头必须与参考实现一致，成功后回 ready', async () => {
  const mock = mockFetcher([() => jsonResponse(SHAPE_CREDENTIAL)])
  const outcome = await fetchCodeArtsTicket('ticket-1', 'secret-1', { fetcher: mock.fetcher })
  assert.equal(outcome.status, 'ready')

  const call = mock.calls[0]
  assert.ok(call !== undefined, '应记录到一次请求')
  assert.ok(call.url.startsWith(`${CODEARTS_TICKET_ENDPOINT}?ticket_id=ticket-1&secret=secret-1`), call.url)
  assert.equal(call.method, 'GET')
  assert.equal(call.headers.get('plugin-name'), CODEARTS_LOGIN_PLUGIN_NAME)
  assert.equal(call.headers.get('plugin-version'), CODEARTS_LOGIN_PLUGIN_VERSION)
  assert.equal(call.headers.get('content-type'), 'application/json;charset=UTF-8')
})

test('⚠️ ticket_id / secret 必须 URL 编码（否则含特殊字符就换不到凭据）', async () => {
  const mock = mockFetcher([() => jsonResponse(SHAPE_CREDENTIAL)])
  await fetchCodeArtsTicket('a b&c', 'x?y=z', { fetcher: mock.fetcher })
  const url = mock.calls[0]?.url ?? ''
  assert.ok(url.includes(`ticket_id=${encodeURIComponent('a b&c')}`), url)
  assert.ok(url.includes(`secret=${encodeURIComponent('x?y=z')}`), url)
})

test('单次请求：200 + 载荷里还没有凭据 → pending', async () => {
  const mock = mockFetcher([() => jsonResponse({ code: 0, message: 'waiting' })])
  assert.equal((await fetchCodeArtsTicket('t', 's', { fetcher: mock.fetcher })).status, 'pending')
})

test('单次请求：非 JSON 响应体 → pending（不抛错、不静默成功）', async () => {
  // 依据 login.ts:106-108：JSON 解析失败时 continue（网关会回 HTML 错误页）
  const mock = mockFetcher([() => new Response('<html>502 Bad Gateway</html>', { status: 502 })])
  assert.equal((await fetchCodeArtsTicket('t', 's', { fetcher: mock.fetcher })).status, 'pending')
})

test('单次请求：网络失败 → pending（瞬时，不当成终态）', async () => {
  const mock = mockFetcher([() => { throw new Error('network down') }])
  assert.equal((await fetchCodeArtsTicket('t', 's', { fetcher: mock.fetcher })).status, 'pending')
})

test('单次请求：HTTP 4xx 但**没有**错误体 → 仍判 pending（ticket 可能尚未创建）', async () => {
  // ⚠️ 不能把 4xx 一律判死：ticket 尚未创建时端点很可能就回 404
  //（与 Qoder 设备码轮询同一形态，见 providers/qoder.ts:1523-1526）。
  const mock = mockFetcher([() => new Response('', { status: 404 })])
  assert.equal((await fetchCodeArtsTicket('t', 's', { fetcher: mock.fetcher })).status, 'pending')
})

test('⚠️ 单次请求：显式业务错误 → 抛 ProviderError（带服务端原文，不静默）', async () => {
  const mock = mockFetcher([() => jsonResponse({ error_code: 'APIG.0301', error_msg: 'ticket not found' })])
  await assert.rejects(
    () => fetchCodeArtsTicket('t', 's', { fetcher: mock.fetcher }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError, '必须是 ProviderError（面板按它显示原因）')
      assert.match(error.message, /APIG\.0301/, '错误码要带出来')
      assert.match(error.message, /ticket not found/, '服务端原文要带出来')
      assert.equal(error.retryable, false, '明确被拒 ⇒ 不可重试')
      return true
    },
  )
})

// ─────────────────── ⑤ 轮询循环（pollCodeArtsTicket） ───────────────────

test('轮询：第一次 pending、第二次成功（只打两次，且中间等待了 gap）', async () => {
  const mock = mockFetcher([
    () => jsonResponse({}),
    () => jsonResponse(SHAPE_CREDENTIAL),
  ])
  const sleeps: number[] = []
  const material = await pollCodeArtsTicket('t', 's', {
    fetcher: mock.fetcher,
    maxAttempts: 5,
    gapMs: 1000,
    sleep: async (ms) => { sleeps.push(ms) },
  })
  assert.equal(material.security_token, 'TOKENEXAMPLE')
  assert.equal(mock.count(), 2, '第一次未就绪，第二次成功')
  assert.deepEqual(sleeps, [1000], '只在两次尝试之间等待（首次不等待）')
})

test('轮询：非 JSON 响应被跳过，之后成功（证明它不致命）', async () => {
  const mock = mockFetcher([
    () => new Response('<html>oops</html>', { status: 200 }),
    () => jsonResponse(SHAPE_CREDENTIAL),
  ])
  const material = await pollCodeArtsTicket('t', 's', {
    fetcher: mock.fetcher,
    maxAttempts: 3,
    gapMs: 0,
    sleep: async () => {},
  })
  assert.equal(material.access_key_id, 'AKEXAMPLE')
  assert.equal(mock.count(), 2)
})

test('⚠️ 轮询：终态错误立刻抛出（**不**陪跑满 maxAttempts）', async () => {
  const mock = mockFetcher([() => jsonResponse({ error_code: 'STS5.1806', error_msg: 'secret has been used' })])
  await assert.rejects(
    () => pollCodeArtsTicket('t', 's', { fetcher: mock.fetcher, maxAttempts: 120, gapMs: 0, sleep: async () => {} }),
    /secret has been used/,
  )
  assert.equal(mock.count(), 1, '终态错误只应打一次（否则白烧 120 个请求）')
})

test('轮询：一直 pending 到次数耗尽 → 抛超时（可重试，提示重新发起）', async () => {
  const mock = mockFetcher([() => jsonResponse({})])
  await assert.rejects(
    () => pollCodeArtsTicket('t', 's', { fetcher: mock.fetcher, maxAttempts: 3, gapMs: 0, sleep: async () => {} }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError)
      assert.equal(error.retryable, true)
      assert.match(error.message, /超时/)
      return true
    },
  )
  assert.equal(mock.count(), 3, '次数用尽即停（默认 120 与参考实现同口径）')
})

// ─────────────────── ⑥ 回灌 parseCredential（落盘形状一致性） ───────────────────

test('⚠️ ticket 材料回灌 parseCredential：security_token 进 accessToken，AK/SK 进 extras', () => {
  const material = parseCodeArtsTicketResponse(SHAPE_CREDENTIAL) as CodeArtsTicketMaterial
  const credential = codeArtsTicketCredentialToProvider(material)

  assert.equal(credential.provider, 'codearts')
  assert.equal(credential.accessToken, 'TOKENEXAMPLE', 'accessToken 装的是 security_token（本项目的既定口径）')
  assert.equal(credential.extras['ak'], 'AKEXAMPLE')
  assert.equal(credential.extras['sk'], 'SKEXAMPLE')
  assert.equal(credential.uid, 'user-1', 'uid 优先取服务端下发的 user_id')
  assert.equal(credential.nickname, '张三')
  assert.equal(credential.expiresAt, Date.parse('2030-01-01T00:00:00Z'), 'ISO 过期时间要解析成毫秒')
  assert.equal(credential.refreshToken, '', 'ticket 响应没有 refresh_token ⇒ 不可续期（已知代价）')
  // 关键：把**同一份材料**（也就是用户手工粘贴时会贴的那段扁平 JSON）
  // 走一遍导入路径的解析器，结果必须逐字段相同 —— 否则「登录进来」与
  // 「粘贴导入」会落成两条账号记录（或同一份凭据一个判过期、一个不判）。
  assert.deepEqual(
    findProvider('codearts')?.parseCredential({
      access_key_id: material.access_key_id,
      secret_access_key: material.secret_access_key,
      security_token: material.security_token,
      expires_at: material.expires_at,
      domain_id: material.domain_id,
      user_id: material.user_id,
      user_name: material.user_name,
    }),
    credential,
    '登录与导入必须落到同一份凭据形状',
  )
})

test('⚠️ 缺 AK/SK/security_token 时回灌解析必须**抛错**（不产出永远 401 的凭据）', () => {
  for (const broken of [
    { access_key_id: '', secret_access_key: 'SK', security_token: 'ST' },
    { access_key_id: 'AK', secret_access_key: '', security_token: 'ST' },
    { access_key_id: 'AK', secret_access_key: 'SK', security_token: '' },
  ]) {
    assert.throws(
      () => codeArtsTicketCredentialToProvider({
        ...broken,
        expires_at: '',
        domain_id: '',
        user_id: '',
        user_name: '',
      } as CodeArtsTicketMaterial),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError, '应为 ProviderError（缺什么要说清楚）')
        assert.match(error.message, /缺/)
        return true
      },
    )
  }
})

test('uid 兜底：没有 user_id / domain_id 时落到 AK（重登不会变成新账号）', () => {
  const material = parseCodeArtsTicketResponse({
    result: { accessKeyId: 'AK-STABLE', secretAccessKey: 'SK', securityToken: 'ST' },
  }) as CodeArtsTicketMaterial
  const credential = codeArtsTicketCredentialToProvider(material)
  assert.equal(credential.uid, 'ak:AK-STABLE', 'AK 长期不变，是唯一稳定的账号标识')
  assert.equal(credential.expiresAt, 0, '没有过期时间就给 0（未知），不编造')
})

test('⚠️ 服务端万一同时下发续期材料，必须透传（否则可续期的账号被当成不可续期）', () => {
  const material = parseCodeArtsTicketResponse({
    credential: { access: 'AK', secret: 'SK', securitytoken: 'ST' },
    refresh_token: 'RT',
    code_verifier: 'CV',
    dpop_private_key_jwk: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' }),
  }) as CodeArtsTicketMaterial
  const credential = codeArtsTicketCredentialToProvider(material)
  assert.equal(credential.refreshToken, 'RT')
  assert.equal(credential.extras['codeVerifier'], 'CV')
  assert.ok((credential.extras['dpopPrivateKeyJwk'] ?? '').includes('P-256'))
})

test('✅ CodeArts2API 导出的 session JSON 可直接导入，且必须保留 loginContext 的续期材料', () => {
  // 用户从 CodeArts2API `-export-session` 拿到的就是这份形状：
  // 顶层 accessKey / secretKey / securitytoken，续期材料在 loginContext 里。
  const session = {
    account: { id: 'hid_demo', label: 'hid_demo' },
    domainId: 'domain-1',
    accessKey: 'AK',
    secretKey: 'SK',
    securitytoken: 'ST',
    refresh_token: 'RT',
    expires_at: '2030-01-01T00:00:00Z',
    loginContext: {
      pkcePair: { codeVerifier: 'CV' },
      dpopKeyPair: {
        privateKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
      },
    },
  }

  const credential = findProvider('codearts')?.parseCredential(session)
  assert.ok(credential, 'CodeArts2API session JSON 应能解析')
  assert.equal(credential.uid, 'domain-1', 'uid 取 domainId')
  assert.equal(credential.nickname, 'hid_demo', '展示名可取 account.label')
  assert.equal(credential.accessToken, 'ST', 'security_token 进 accessToken')
  assert.equal(credential.extras['ak'], 'AK')
  assert.equal(credential.extras['sk'], 'SK')
  assert.equal(credential.refreshToken, 'RT')
  assert.equal(credential.extras['codeVerifier'], 'CV', 'codeVerifier 必须从 loginContext.pkcePair 取到')
  assert.ok(
    (credential.extras['dpopPrivateKeyJwk'] ?? '').includes('"d":"d"'),
    'DPoP 私钥必须从 loginContext.dpopKeyPair.privateKeyJwk 取到，否则 2 小时后无法自动续期',
  )
  assert.equal(credential.expiresAt, Date.parse('2030-01-01T00:00:00Z'))
})

test('🔴 CodeArts CLI 的 auth.json（inferhub-provider）必须被明确拒绝，不能伪装成可导入', () => {
  // `access` / `refresh` 是 Windows DPAPI 加密块（实测解码后以
  // 01000000d08c9ddf…c04fc297eb 开头），Worker 无法解密。
  const dpapiBlob = Buffer.from(
    '01000000d08c9ddf0115d1118c7a00c04fc297eb',
    'hex',
  ).toString('base64')
  const cliAuth = {
    'inferhub-provider': {
      type: 'oauth',
      access: dpapiBlob,
      refresh: dpapiBlob,
      expires: Date.now() + 3_600_000,
      accountId: '{"domain_id":"d","user_id":"u"}',
      enterpriseUrl: 'prod',
    },
  }

  assert.throws(
    () => findProvider('codearts')?.parseCredential(cliAuth),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError, '应为 ProviderError')
      assert.match(error.message, /DPAPI/, '必须说明它是 DPAPI 加密块')
      assert.match(error.message, /session JSON/, '必须告诉用户正确的导入方式')
      return true
    },
  )

  // 自动识别也不能把它认成 CodeArts（否则会在别的路径上产出假账号）。
  const provider = findProvider('codearts')
  assert.equal(provider?.matchesShape?.(cliAuth['inferhub-provider']), false)
})

// ─────────────────── ⑦ 能力声明 ───────────────────

test('✅ codearts 必须声明 login=true —— 新版 OAuth 用「粘贴回调 URL」不需要监听本机端口', () => {
  // 旧 ticket 流程（auth_callback_url + doer/redirect）在华为侧会死循环，
  // 但新版 IAM OAuth 的授权码流程可以只靠「浏览器地址栏 + 用户粘贴」完成：
  // Worker 生成 PKCE/DPoP，浏览器回调 127.0.0.1 打不开，用户把带 code= 的
  // 最终 URL 粘回面板，Worker 再换凭据。故 login 必须为 true。
  const provider = findProvider('codearts')
  assert.equal(provider?.capabilities.login, true, 'codearts 应支持浏览器登录')
  assert.equal(provider?.capabilities.loginBlockedReason, undefined, '登录已可用，不应再声明阻塞原因')
})

test('codearts 的旧 ticket 登录原语保留（历史协议，不与新 OAuth 混用）', () => {
  assert.equal(typeof buildCodeArtsLoginUrl, 'function')
  assert.equal(typeof buildCodeArtsCallbackUrl, 'function')
})

// ─────────────────── ⑦ 新版浏览器 OAuth（粘贴回调） ───────────────────

test('✅ 浏览器登录发起：授权 URL / PKCE / DPoP / 端口都符合协议', async () => {
  const started = await startCodeArtsBrowserLogin()
  const u = new URL(started.authUrl)
  assert.equal(`${u.origin}${u.pathname}`, `${CODEARTS_OAUTH_PORTAL}/authorize`)
  assert.equal(u.searchParams.get('client_id'), 'codearts-agent')
  assert.equal(u.searchParams.get('uri_scheme'), 'codearts-agent')
  assert.equal(u.searchParams.get('port'), String(started.port))
  assert.equal(u.searchParams.get('code_challenge_method'), 'SHA-256')
  assert.equal(u.searchParams.get('plugin-name'), CODEARTS_OAUTH_PLUGIN_NAME)
  assert.ok((u.searchParams.get('code_challenge') ?? '').length > 20, 'code_challenge 必须非空')
  assert.ok((u.searchParams.get('ticket_id') ?? '').length >= 32, 'ticket_id 必须是强随机串')
  assert.ok(started.port >= 10_000 && started.port < 65_535, `端口越界：${started.port}`)
  assert.match(started.codeVerifier, /^[0-9a-f]{64}$/, 'verifier 须是 32 字节 hex（64 字符）')
  const jwk = JSON.parse(started.dpopPrivateKeyJwk) as Record<string, unknown>
  assert.equal(jwk['kty'], 'EC')
  assert.equal(jwk['crv'], 'P-256')
  for (const key of ['x', 'y', 'd']) {
    assert.equal(typeof jwk[key], 'string', `DPoP 私钥缺 ${key}`)
    assert.ok((jwk[key] as string).length > 20, `DPoP 私钥 ${key} 过短`)
  }
  assert.ok(started.expiresAt > Date.now(), '登录会话必须有未来过期时刻')
})

test('回调 URL 解析：接受最终 code URL / 裸 code，拒绝只带 secret 的第一跳', () => {
  assert.equal(
    extractCodeArtsAuthorizationCode('http://127.0.0.1:64361/oauth/callback?code=abc123'),
    'abc123',
  )
  assert.equal(extractCodeArtsAuthorizationCode('abc12345'), 'abc12345')
  assert.throws(
    () => extractCodeArtsAuthorizationCode('http://127.0.0.1:64361/oauth/callback?secret=s&redirect=r'),
    /第一跳/,
  )
  assert.throws(
    () => extractCodeArtsAuthorizationCode('http://127.0.0.1:64361/oauth/callback'),
    /没有 code/,
  )
})

test('✅ 授权码换凭据：form / DPoP 头 / 凭据字段 / 续期材料全部正确', async () => {
  const started = await startCodeArtsBrowserLogin()
  const mock = mockFetcher([
    () => jsonResponse({
      credentials: {
        access_key_id: 'AK',
        secret_access_key: 'SK',
        security_token: 'ST',
        expiration: '2030-01-01T00:00:00Z',
      },
      refresh_token: 'RT',
    }),
    () => jsonResponse({ user: { id: 'user-1', name: '测试账号', domain_id: 'domain-1' } }),
  ])

  const credential = await exchangeCodeArtsAuthorizationCode(
    {
      code: 'auth-code',
      codeVerifier: started.codeVerifier,
      dpopPrivateKeyJwk: started.dpopPrivateKeyJwk,
      port: started.port,
    },
    { fetcher: mock.fetcher },
  )

  assert.equal(mock.calls.length, 2, '第一次换凭据、第二次查账号信息')
  const exchange = mock.calls[0]!
  assert.equal(exchange.url, CODEARTS_STS_TOKEN_ENDPOINT)
  assert.equal(exchange.method, 'POST')
  assert.equal(exchange.headers.get('content-type'), 'application/x-www-form-urlencoded')
  const dpop = exchange.headers.get('DPoP') ?? ''
  assert.equal(dpop.split('.').length, 3, 'DPoP 必须是三段式 JWS')
  const form = new URLSearchParams(exchange.body ?? '')
  assert.equal(form.get('client_id'), 'codearts-agent')
  assert.equal(form.get('code'), 'auth-code')
  assert.equal(form.get('code_verifier'), started.codeVerifier)
  assert.equal(form.get('grant_type'), 'authorization_code')
  assert.equal(
    form.get('redirect_uri'),
    `http://127.0.0.1:${started.port}${CODEARTS_OAUTH_REDIRECT_PATH}`,
  )

  assert.equal(credential.provider, 'codearts')
  assert.equal(credential.uid, 'domain-1', 'uid 优先用 caller-identity 的 domain_id')
  assert.equal(credential.nickname, '测试账号')
  assert.equal(credential.accessToken, 'ST')
  assert.equal(credential.refreshToken, 'RT')
  assert.equal(credential.expiresAt, Date.parse('2030-01-01T00:00:00Z'))
  assert.equal(credential.extras['ak'], 'AK')
  assert.equal(credential.extras['sk'], 'SK')
  assert.equal(credential.extras['codeVerifier'], started.codeVerifier)
  assert.ok((credential.extras['dpopPrivateKeyJwk'] ?? '').includes('P-256'))
  assert.equal(credential.extras['realm'], 'cn')
})

test('⚠️ 授权码换凭据失败必须显式报错，且带上上游原因', async () => {
  const started = await startCodeArtsBrowserLogin()
  const mock = mockFetcher([
    () => jsonResponse({ error: 'invalid_grant', error_description: 'code expired' }, 400),
  ])
  await assert.rejects(
    () => exchangeCodeArtsAuthorizationCode(
      {
        code: 'bad-code',
        codeVerifier: started.codeVerifier,
        dpopPrivateKeyJwk: started.dpopPrivateKeyJwk,
        port: started.port,
      },
      { fetcher: mock.fetcher },
    ),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError)
      assert.match(error.message, /invalid_grant/)
      assert.match(error.message, /code expired/)
      return true
    },
  )
})

// ─────────────────── 登录入口 host（用户报障「一直显示登录中」） ───────────────────

test('⚠️ 华为登录入口必须是**带区域**的 host（无区域的是通用兜底，会跳错页）', () => {
  // 实测教训（2026-10-04，我改错过一次）：
  //
  // | host | 行为 |
  // |---|---|
  // | `devcloud.huaweicloud.com` | 对**任意路径**（含 `/doer/nonexistent`、`/home`）都返回同一段跳转脚本 —— **通用兜底路由**，不是真正的 API |
  // | `devcloud.cn-north-4.huaweicloud.com` | `/doer/redirect` 返回**该路径专属**的跳转脚本 |
  //
  // 我一度因为「带区域的返回过 404」而换成无区域的 —— 用户点开后跳到了
  // `https://devcloud.huaweicloud.com/home?IdeaType=…`，一个毫不相关的落地页。
  //
  // ⚠️ 判据不能是「有没有 200 / 有没有响应」：兜底对什么路径都回 200，
  // 看起来更"健康"。要判断端点是否**真的存在**，必须用**不存在的路径做对照**。
  assert.equal(CODEARTS_LOGIN_BASE, 'https://devcloud.cn-north-4.huaweicloud.com/doer/redirect')
  assert.ok(CODEARTS_LOGIN_BASE.includes('cn-north-4'), '必须带区域前缀')
})

test('⚠️ 认证页路径是 /authui/login（无 .html）—— 那是跳转脚本自己拼的目标', () => {
  // `doer/redirect` 的响应体里明写：
  //   window.location.replace('https://auth.huaweicloud.com/authui/login?service=' + …)
  assert.equal(HUAWEI_AUTH_BASE, 'https://auth.huaweicloud.com/authui/login')
})

test('⚠️ 登录 URL 必须把我们的 callback 原样带上', () => {
  const callbackUrl = 'https://example.com/login/codearts/callback/abc123'
  const { redirectUrl, loginUrl } = buildCodeArtsLoginUrl(callbackUrl, 'ticket-1')
  // redirectUrl 里的 auth_callback_url 必须是我们给的（编码后）
  assert.ok(redirectUrl.includes(encodeURIComponent(callbackUrl)), 'auth_callback_url 必须原样带上')
  assert.ok(redirectUrl.includes('ticket_id=ticket-1'), 'ticket_id 必须在')
  // loginUrl 必须把整个 redirectUrl 作为 service 参数
  assert.ok(loginUrl.startsWith(`${HUAWEI_AUTH_BASE}?service=`), 'service 必须指向 redirectUrl')
  assert.ok(loginUrl.includes(encodeURIComponent(redirectUrl)), 'redirectUrl 必须整体编码进 service')
})

test('🔴 caller-identity 的真实响应没有 `user` 对象，用户名在 principal_urn 尾段', () => {
  // ## 真实缺陷（用户报「华为的账号名好像还是不行」，2026-12-07）
  //
  // 我用真实 STS 凭据实测 `GET /v5/caller-identity`，返回是：
  //
  // ```
  // {"account_id":"a63bd8…","principal_urn":"iam::a63bd8…:user:gao13395683360",
  //  "principal_id":"8afba8…"}
  // ```
  //
  // ⚠️ **没有 `user` 对象**！而原实现只读 `parsed.user.id` / `parsed.user.name`
  // ⇒ 两字段恒为空 ⇒ 昵称退化到写死的 `'CodeArts'`（线上实测该账号昵称就是
  // `'CodeArts'`）⇒ 用户看到「账号名不显示」。
  //
  // ⇒ 用户名在 `principal_urn` 的**最后一段**（`…:user:<名字>`）。
  //
  // ⚠️ 这个缺陷极难自查：请求**成功**（200）、代码路径**执行了**、
  //   异常也被 `try/catch` 吞成「best-effort 降级」—— 三处都「看起来正常」，
  //   只有核对**实际响应形状**才能发现字段名对不上。
  const src = readFileSync('src/providers/codearts.ts', 'utf8')
  const i = src.indexOf('async function fetchCallerIdentity')
  assert.ok(i > 0, '应有 fetchCallerIdentity')
  const block = src.slice(i, i + 2200)

  assert.ok(/principal_urn/.test(block), '🔴 必须读 principal_urn（真实响应没有 user 对象）')
  assert.ok(/principal_id/.test(block), '⚠️ 应退回 principal_id 作为 id')
  assert.ok(/account_id/.test(block), '⚠️ 应退回 account_id 作为 domainId')
  // 用户名取 urn 尾段
  assert.ok(/split\(':'\)\.at\(-1\)|split\(':'\)\.pop\(\)/.test(block),
    '⚠️ 用户名应从 principal_urn 的「:」分段取最后一段')
  // ⚠️ 仍保留 user 形状的读取（上游将来若改回也不坏）
  assert.ok(/readRecord\(root, 'user'\)/.test(block),
    '⚠️ 应保留 user 形状兜底（两种形状都认）')
})

test('🔴 导入路径必须尝试补真实昵称（parseCredential 是同步的，拿不到联网查的名字）', () => {
  // ## 真实缺陷（用户 2026-12-07 报「华为的账号名好像还是不行」）
  //
  // 我先把 `fetchCallerIdentity` 的字段解析修对了（`user` → `principal_urn`），
  // 重新导入后昵称**仍是 `'CodeArts'`** —— 因为那条解析只在
  // **OAuth 登录**路径里调用，而「粘贴凭据导入」走的是 `parseCredential`
  // （**同步**接口，无法联网）。
  //
  // ⇒ 两条路都得能拿到真名：
  //   ① OAuth 登录：`exchangeCodeArtsAuthorizationCode` 里直接查（原本就有）；
  //   ② 粘贴导入：新增可选的 `resolveNickname` 能力，导入后异步补一次。
  //
  // ⚠️ 缺了 ② 的症状是「修了代码但用户看不到任何变化」—— 最令人困惑的形态。
  const provider = findProvider('codearts')
  assert.ok(provider !== undefined)
  assert.equal(typeof provider.resolveNickname, 'function',
    '🔴 codearts 必须实现 resolveNickname（否则导入的账号永远叫 CodeArts）')

  // 导入端点必须真的调用它
  const idx = readFileSync('src/index.ts', 'utf8')
  assert.ok(/provider\?\.resolveNickname !== undefined/.test(idx),
    '⚠️ 导入路径应检查 resolveNickname 能力')
  assert.ok(/provider\.resolveNickname!\(credential/.test(idx),
    '🔴 导入路径必须实际调用 resolveNickname')
  // ⚠️ 必须异步（waitUntil），不能阻塞导入响应
  assert.ok(/ctx\.waitUntil\(nicknameTask\)/.test(idx),
    '⚠️ 补昵称必须 waitUntil 异步做，不能拖慢导入响应')
})

test('⚠️ resolveNickname 失败必须返回 undefined 而不是抛错或返回兜底值', async () => {
  // 昵称只影响展示：查不到时要让调用方**保留** parseCredential 解析出的值，
  // 绝不能因为一次网络失败让整个导入失败。
  const provider = findProvider('codearts')
  assert.ok(provider?.resolveNickname !== undefined)
  // 缺 ak/sk 的凭据 ⇒ 直接 undefined（不去打无效请求）
  const bare = {
    provider: 'codearts', uid: 'x', accessToken: 't', refreshToken: '', expiresAt: 0,
    nickname: 'CodeArts', extras: {},
  }
  const out = await provider.resolveNickname(bare, AbortSignal.timeout(1000))
  assert.equal(out, undefined, '缺 ak/sk 时应返回 undefined（静默降级）')
})

test('🔴 上游权威昵称必须**无条件覆盖**，不能走保守判据', () => {
  // ## 真实缺陷（2026-12-07，我第一版就这样，补了等于没补）
  //
  // 我让 `resolveNickname` 查到真名后走 `createAccount` 的昵称补全路径。
  // 但那里用 `nicknameWorthUpdating` 做**保守**判定 —— 它只认
  // 「空串 / 等于 uid / uuid 形状」，因为那条路径要防
  // 「导入一个更差的昵称把好名字冲掉」。
  //
  // ⚠️ 而 CodeArts 的现值是写死的 `'CodeArts'` —— 它是个「像样的词」，
  // 保守判据认为它有信息量、**不该替换** ⇒ 补昵称完全没生效。
  // 表现为：代码改了、日志没错、测试也过，但用户看到的昵称一直不变。
  //
  // ⇒ `resolveNickname` 拿到的是**上游权威值**，优先级高于任何本地推测，
  //   必须无条件覆盖（走专门的 `setNickname`）。
  const idx = readFileSync('src/index.ts', 'utf8')
  assert.ok(/pool\.setNickname\(storageUid, real/.test(idx),
    '🔴 上游真名必须走 setNickname 无条件覆盖，不能走 createAccount 的保守补全')

  // 池上必须有这个方法
  const pool = readFileSync('src/pool/AccountPoolDO.ts', 'utf8')
  assert.ok(/async setNickname\(uid: string, nickname: string, now: number\)/.test(pool),
    '⚠️ AccountPoolDO 应有 setNickname')
  // 它必须**不**依赖 nicknameWorthUpdating
  const i = pool.indexOf('async setNickname(')
  const block = pool.slice(i, i + 900)
  assert.ok(!/nicknameWorthUpdating/.test(block),
    '⚠️ setNickname 不得复用保守判据（那正是它存在的原因）')
})
