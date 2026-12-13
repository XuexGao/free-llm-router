/**
 * OpenCode Zen「API 密钥登录」的单测。
 *
 * ## 为什么单独一个文件
 *
 * 这条登录不是 OAuth/设备码，而是「自定义名称 + API 密钥」表单：
 * 1. 表单 → `POST /admin/providers/login/api-key`；
 * 2. 服务端**先校验 key**（只读 `GET /inference/v1/models`，401 = 无效）再落盘。
 *
 * ⚠️ 本文件的所有上游请求都走 **mock fetch**，零真实请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  credentialFromApiKeyLogin,
  opencodeProvider,
  verifyApiKey,
} from '../src/providers/opencode.ts'
import { ProviderError } from '../src/providers/types.ts'
import { panelAsset } from '../src/panel/index.ts'

const signal = new AbortController().signal

test('✅ OpenCode 现在必须声明「API 密钥表单登录」能力', () => {
  assert.equal(opencodeProvider.capabilities.login, true,
    '面板要显示「发起登录」入口，能力位必须为 true')
  assert.equal(opencodeProvider.capabilities.loginKind, 'api-key',
    '必须声明登录形态，否则面板会按设备码轮询流程处理')
  assert.equal(opencodeProvider.capabilities.loginBlockedReason, undefined,
    '登录已可用，不应再声明阻塞原因')
})

test('自定义名称 + API 密钥 → 凭据（昵称必须是用户输入值）', () => {
  const cred = credentialFromApiKeyLogin('sk-abcdefghijklmnop', '我的主号')
  assert.equal(cred.provider, 'opencode')
  assert.equal(cred.nickname, '我的主号')
  assert.equal(cred.accessToken, 'sk-abcdefghijklmnop')
  assert.ok(cred.uid.startsWith('key-'), 'uid 必须是 key 指纹（不能把 key 明文当主键）')
  assert.match(cred.extras['projectId'] ?? '', /^[0-9a-f]{40}$/,
    'projectId 必须是 40 位小写 hex（上游形状门禁）')
  // 同一个 key 两次登录必须落到同一个 uid —— 否则账号列表会出现重复项
  assert.equal(credentialFromApiKeyLogin('sk-abcdefghijklmnop', '换个名字').uid, cred.uid)
})

test('匿名通道 public 也必须允许，且自定义名称要覆盖默认昵称', () => {
  const cred = credentialFromApiKeyLogin('public', '匿名免费号')
  assert.equal(cred.nickname, '匿名免费号', '用户亲手输入的名称优先于「OpenCode 匿名通道」')
  assert.equal(cred.uid, 'anonymous')
})

test('⚠️ 自定义名称必填（空白视为没填）', () => {
  assert.throws(() => credentialFromApiKeyLogin('sk-abcdefghijklmnop', '   '),
    (error: unknown) => error instanceof ProviderError && /请填写自定义名称/.test(error.message))
})

test('verifyApiKey：必须带 Bearer 打只读 models 端点，200 通过', async () => {
  const calls: Array<{ url: string; auth: string }> = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') ?? '' })
    return new Response('{"object":"list","data":[]}', { status: 200 })
  }) as typeof fetch

  await verifyApiKey('sk-abcdefghijklmnop', signal, fetcher)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://opencode.ai/inference/v1/models',
    '必须打只读模型目录端点（不带 Authorization 也 200，带错 key 才 401）')
  assert.equal(calls[0]?.auth, 'Bearer sk-abcdefghijklmnop')
})

test('🔴 verifyApiKey：401 必须抛「API 密钥无效」，且不当作成功', async () => {
  const fetcher = (async () => new Response(
    '{"error":{"type":"authentication_error","message":"Invalid credential"}}',
    { status: 401 },
  )) as typeof fetch

  await assert.rejects(
    () => verifyApiKey('sk-wrong-key', signal, fetcher),
    (error: unknown) => error instanceof ProviderError
      && error.httpStatus === 401
      && /API 密钥无效/.test(error.message),
  )
})

test('verifyApiKey：其它非 2xx 必须如实报 HTTP 状态（不能静默放行）', async () => {
  const fetcher = (async () => new Response('upstream boom', { status: 503 })) as typeof fetch
  await assert.rejects(
    () => verifyApiKey('sk-abcdefghijklmnop', signal, fetcher),
    (error: unknown) => error instanceof ProviderError
      && error.httpStatus === 503
      && /HTTP 503/.test(error.message),
  )
})

test('🔴 服务端必须先校验、后落盘（错误 key 不能进账号池）', () => {
  const src = readFileSync('src/index.ts', 'utf8')
  const start = src.indexOf("path === '/admin/providers/login/api-key'")
  assert.ok(start > 0, '必须有 /admin/providers/login/api-key 端点')
  const block = src.slice(start, src.indexOf('// ── 轮询供应商登录结果 ──', start))
  const verifyAt = block.indexOf('verifyApiKey(')
  const persistAt = block.indexOf('persistProviderCredential(')
  assert.ok(verifyAt > 0, '端点必须调用 verifyApiKey')
  assert.ok(persistAt > verifyAt, '顺序必须是「先校验、后落盘」')
  assert.ok(!/console\.log\([^)]*apiKey/.test(block), 'API 密钥不得进日志')
})

test('🔴 面板必须有点「发起登录」后的表单：名称必填 + 密钥是 password 输入', () => {
  const js = panelAsset('/panel/app.js')?.body ?? ''
  assert.ok(/function startApiKeyLogin\(providerId, out\)/.test(js), '应有 API 密钥登录表单函数')
  assert.ok(/capabilities\.loginKind === 'api-key'[\s\S]{0,80}startApiKeyLogin\(providerId, out\)/.test(js),
    'startModalLogin 必须按 capabilities.loginKind 分派到表单流程（不能走设备码轮询）')
  assert.ok(/nickname\.type = 'text'/.test(js), '自定义名称输入框')
  assert.ok(/apiKey\.type = 'password'/.test(js), 'API 密钥必须是密码输入框（不能明文展示）')
  assert.ok(/\/admin\/providers\/login\/api-key/.test(js), '表单必须提交到新端点')
  assert.ok(/LOGIN_KIND_LABEL[\s\S]{0,400}opencode: 'API 密钥登录'/.test(js),
    '卡片/弹窗标题要显示「API 密钥登录」')
})
