/**
 * 第二轮稳定性修复的回归测试（2026-12-13）。
 *
 * ## 这些断言锁的是「静默失真」类缺陷
 *
 * 它们不会让页面报错，只会让数据悄悄变少或状态悄悄变错 ——
 * 正是本项目 §7.2「失败必须显式」反复禁止的形态：
 *
 * 1. **客户端断开时把成功的生成记成 0 token** ⇒ 用量面板少计 + 子密钥配额失效；
 * 2. **等上游响应头无超时** ⇒ 请求永久挂住，一行日志都没有；
 * 3. **连点发送产生重复消息** ⇒ 用户看到两条一模一样的提问；
 * 4. **工具载荷截断丢掉配对字段** ⇒ 下一轮回放被上游硬拒
 *   （`tool call and result not match`）。
 *
 * ⚠️ 这些都是**源码级**断言（路径难以在单测里完整驱动：需要多账号池 +
 *   SSE 中断 + 真实 fetch）。行为级断言在 `chat-store` / `chat-api` 里已有覆盖，
 *   这里的目的是**防止修复被后续改动悄悄改回去**。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * 剥掉注释（本项目注释里大量引用「错误写法原文」，不剥会命中注释产生假失败）。
 *
 * ⚠️ 不能用「非贪婪块注释替换」：注释正文里出现斜杠星号这种字面量
 *（例如解释 x-api-key 与 Authorization 的差异）时，替换会把
 * **后续真实代码**一起吃掉 —— 本轮实测到 `isV1Api` 整段消失，
 * 断言变成「找不到 ⇒ 假失败」。
 *
 * ⇒ 逐行扫描：用一个「是否在块注释内」的状态机，仅在块外剔除行注释。
 * 这样即使注释里出现斜杠或星号也不会误判。
 */
function stripComments(source: string): string {
  /*
   * ⚠️ 必须**逐字符**扫描，不能先用「找块注释起点再找终点」的方式替换：
   * 注释正文里常出现路径通配符（例如「其余 slash-v1-slash 星号 不在鉴权」），
   * 那里会被误认成块注释开头，于是**后面整个文件被吞掉**，
   * 断言变成「找不到 ⇒ 假失败」（本轮实测踩到）。
   *
   * 正解：状态机按字符前进 —— 双斜杠直接丢弃到行尾；
   * 斜杠星号进入块注释；星号斜杠退出；块注释内的换行保留（维持行号）。
   */
  let out = ''
  let inBlock = false
  let inLine = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      continue
    }
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 1 }
      else if (ch === '\n') out += ch
      continue
    }
    if (ch === '/' && next === '/') { inLine = true; i += 1; continue }
    if (ch === '/' && next === '*') { inBlock = true; i += 1; continue }
    out += ch
  }
  return out
}
/**
 * 从 `marker` 处截取到**函数体结束**（靠配平大括号，不靠固定长度）。
 *
 * ⚠️ 三个坑，全都实测踩过：
 * 1. **不能用固定长度**（`i + 8000`）：注释一长就把真正的代码切掉 ⇒ 假失败；
 * 2. **不能从签名里的第一个 `{` 开始配平**：返回类型注解
 *    （`Promise<{ response: Response }>`）会在那里就归零，切出 99 字符碎片；
 * 3. **不能从参数列表的 `)` 往后找 `{`**：参数默认值/类型注解里也可能有
 *    配平的括号与花括号（`handleResponses` 的参数里带 JSDoc 与对象字面量），
 *    同样会提前归零。
 *
 * ⇒ 正解：找 `marker` 之后**第一个「行首缩进为两个空格」的 `{`**——
 * TypeScript 的函数体起始花括号总是这个形态（签名与参数在它之前）。
 * 若找不到（单行签名），退化为第一个 `{`。
 */
function sliceFunction(source: string, marker: string): string {
  const start = source.indexOf(marker)
  if (start < 0) return ''
  /*
   * 找**函数体起始花括号**：签名形如
   *   `... ) : Promise<{ response: Response }> {`
   * 即「最后一个 `>` 或 `)` 之后、行尾的那个 `{`」。
   *
   * ⚠️ 不能从签名里的第一个 `{` 开始配平：返回类型注解
   * `Promise<{ response: Response }>` 会在那里就归零（实测切出 99/210 字符碎片）。
   * ⇒ 判据是 `{` 之后**紧跟换行**（函数体必然换行；类型注解里的 `{` 后面是空格）。
   */
  const searchFrom = start
  let open = -1
  for (let i = searchFrom; i < source.length; i += 1) {
    if (source[i] !== '{') continue
    const next = source[i + 1]
    if (next === '\n' || next === '\r') { open = i; break }
  }
  if (open < 0) open = source.indexOf('{', start)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  return source.slice(start)
}test('🔴 客户端断开时不得把已解析到的 usage 丢成 0', () => {
  const src = stripComments(readFileSync('src/gateway/server.ts', 'utf8'))
  const i = src.indexOf('function streamResponse')
  assert.ok(i > 0, '必须能找到 streamResponse')
  // ⚠️ 到下一个**顶格**函数声明为止（本文件里它是 sync function）
  const next = src.indexOf('\nfunction ', i + 10)
  const nextAsync = src.indexOf('\nasync function ', i + 10)
  const ends = [next, nextAsync].filter((x) => x > 0)
  const block = src.slice(i, ends.length > 0 ? Math.min(...ends) : undefined)

  // catch 分支里必须把 `usage` 传下去（而不是硬编码 undefined）
  assert.ok(
    /usage === undefined \? \{\} : \{ usage \}/.test(block),
    '🔴 PR4：终态必须携带已解析 usage（否则配额结算丢 token）',
  )
  assert.ok(
    !/onFinish\?\.\(undefined\)/.test(block),
    '🔴 不得在 catch 里硬编码 onFinish(undefined)',
  )
})

test('🔴 上游等响应头必须有超时（否则请求永久挂住）', () => {
  const src = stripComments(readFileSync('src/gateway/server.ts', 'utf8'))
  // 常量存在
  assert.ok(/UPSTREAM_HEADER_TIMEOUT_MS\s*=\s*\d/.test(src), '必须有独立的「等响应头」超时常量')
  /*
   * 组合函数存在且**同时**保留客户端信号。
   *
   * 🔴 2026-12-14 修正：**不得**用 `AbortSignal.timeout()`。
   * 那个定时器对整个 fetch 生命周期生效且无法取消 ⇒ 会在第 60 秒
   * 把**正在正常输出**的 SSE 响应体一起掐断（长回答 >60s 时必现）。
   * 必须自己建 AbortController + 显式 clear()。
   */
  const helper = sliceFunction(src, 'function upstreamSignal')
  assert.ok(helper !== '', '必须有 upstreamSignal 组合器')
  assert.ok(/request\.signal/.test(helper), '必须保留客户端 signal（用户点停止要能立刻中断）')
  assert.ok(/clearTimeout\(timer\)/.test(helper), '🔴 必须能清除计时器（收到响应头后调用）')
  assert.ok(
    !/AbortSignal\.timeout/.test(helper),
    '🔴 不得用 AbortSignal.timeout（它对整个 fetch 生效且无法取消，会掐断长 SSE）',
  )
  // 每个调用点都必须 clear（否则等于没修）
  const clears = (src.match(/headerWait\.clear\(\)/g) ?? []).length
  assert.ok(clears >= 4, `收到响应头后必须 clear，实际 ${clears} 处`)
  // 主路径与 provider 路径都用了它
  const uses = (src.match(/upstreamSignal\(request\)/g) ?? []).length
  assert.ok(uses >= 4, `主路径 + provider 路径（含续期重放）都应走组合信号，实际 ${uses} 处`)
  // 不得再有「裸 request.signal」直接喂给上游 fetch（那是无超时的旧写法）
  assert.ok(
    !/provider\.chat\(credential, \{ model, body, signal: request\.signal \}\)/.test(src),
    'provider.chat 不得再传裸 request.signal',
  )
})

test('🔴 发送互斥必须在「新建会话」之前生效（否则连点会产生重复消息）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const outer = sliceFunction(src, 'async function sendMessage(')
  assert.ok(outer !== '', '必须能找到 sendMessage')

  const sendingIdx = outer.indexOf('state.sending = true')
  const innerIdx = outer.indexOf('sendMessageInner(')
  assert.ok(sendingIdx > 0, '必须有 state.sending 互斥标志')
  assert.ok(innerIdx > 0, '真正的发送逻辑应在 sendMessageInner 里')
  assert.ok(
    sendingIdx < innerIdx,
    '🔴 互斥必须**先**置位，再进入会 await 的发送逻辑（否则连点窗口仍存在）',
  )
  // 必须有释放（否则一次异常会让输入框永久发不出消息）
  assert.ok(/finally\s*\{[\s\S]{0,80}state\.sending = false/.test(outer), '必须在 finally 里释放')

  // 状态里要有这个字段
  assert.ok(/sending:\s*false/.test(src), 'state 必须声明 sending 字段')

  // 真正的发送逻辑里必须仍有「在 await 之前拿输入」的顺序
  const inner = sliceFunction(src, 'async function sendMessageInner')
  assert.ok(inner !== '', '必须能找到 sendMessageInner')
  const ensureIdx = inner.indexOf('ensureConversation')
  assert.ok(ensureIdx > 0, 'sendMessageInner 应包含 ensureConversation')
})

test('🔴 工具载荷截断必须保住配对字段（否则下一轮被上游拒）', () => {
  // ⚠️ 2026-12-14：	rimToolPayload 已随写入逻辑搬到 chat/append.ts`n  //（为了让测试能调用同一份生产代码）
  const src = stripComments(readFileSync('src/chat/append.ts', 'utf8'))
  const block = sliceFunction(src, 'export function trimToolPayload')
  assert.ok(block !== '', '必须能找到 trimToolPayload')
  // 必须显式保留配对/识别字段
  for (const key of ['id', 'tool_call_id', 'name', 'role']) {
    assert.ok(
      block.includes(`'${key}'`),
      `🔴 截断后必须保留 \`${key}\`（tool_calls 与 tool_results 靠它配对）`,
    )
  }
  // arguments 截断后仍必须是**字符串**（Schema 不变，不能变成对象）
  assert.ok(/kept\.arguments = JSON\.stringify/.test(block),
    '⚠️ arguments 截断后仍是字符串（形状不能变）')
})
test('🔴 移动端进入时必须收起侧栏（不能沿用桌面端的 open 偏好）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，实测截图确认）：桌面端点过「展开」后存了 open，
   * 换手机打开时侧栏**铺满 + 遮罩全亮**，正文完全看不见。
   *
   * ⇒ 移动端分支必须**无条件** closeSidebar，而不是 `偏好 !== 'open'`。
   */
  assert.ok(
    !/isMobile\s*\?\s*sidebarPref\s*!==\s*'open'/.test(src),
    '🔴 不得再用「读存储偏好」的方式决定移动端初始状态',
  )
  assert.ok(
    /if \(isMobileLayout\(\)\)\s*\{\s*closeSidebar\(\)/.test(src),
    '🔴 移动端必须无条件收起侧栏',
  )
})

test('🔴 会话数据形状异常时必须给出可读错误并恢复标题', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，预览时命中）：`convRes.body.conversation` 为
   * undefined 时直接 `.title` 抛 TypeError ⇒ 标题**永久停在「加载中…」**，
   * 改名按钮不出现、消息区空白，用户以为卡死。
   *
   * ⇒ 必须显式校验形状，并把标题恢复成可操作状态。
   */
  /*
   * ⚠️ 必须按**函数体**取窗口，不能用 `indexOf("conversation.title || '新对话'")`
   * —— 那个字符串在 `renderConversationList` 里也出现过（侧栏标题兜底），
   * 全局首个命中是**另一个函数**，断言会在错误的窗口里查找（本轮实测踩到）。
   */
  const block = sliceFunction(src, 'async function openConversation')
  assert.ok(block !== '', '必须能找到 openConversation')
  const idx = block.indexOf("conversation.title || '新对话'")
  assert.ok(idx > 0, '必须能在 openConversation 里找到标题赋值处')
  const before = block.slice(Math.max(0, idx - 900), idx)
  assert.ok(
    /typeof conversation !== 'object'/.test(before),
    '🔴 使用 conversation 之前必须校验它是对象',
  )
  assert.ok(
    /会话数据格式异常/.test(before),
    '⚠️ 形状异常要给可读提示（不能静默）',
  )
})

test('⚠️ 移动端输入框必须 16px（避免 iOS 聚焦缩放）', () => {
  const css = readFileSync('src/panel/assets/chat.css.txt', 'utf8')
  // iOS 在 font-size < 16px 的输入框聚焦时会自动放大页面
  const mobile = css.slice(css.indexOf('@media (max-width: 820px)'))
  assert.ok(/font-size:\s*16px/.test(mobile), '⚠️ 移动端输入框字号必须是 16px')
})
test('🔴 模型白名单必须在「完整解析后」复检（peek 可被绕过）', () => {
  const src = stripComments(readFileSync('src/gateway/server.ts', 'utf8'))
  const block = sliceFunction(src, 'export async function handleChatCompletions')
  assert.ok(block !== '', '必须能找到 handleChatCompletions')
  /*
   * 真实缺陷（2026-12-13，安全审计 P1）：白名单只在 `guardV1` 的 peek 阶段校验，
   * 而 peek 只读**前 64 KiB** 并用正则取**第一个** `model`：
   * - 把 model 放到 64 KiB 之后 ⇒ peek 返回空串 ⇒ `model !== ''` 短路；
   * - `{"model":"allowed",…,"model":"forbidden"}` ⇒ 正则取 allowed、
   *   `JSON.parse` 取 forbidden（实际被路由）。
   *
   * ⇒ 唯一权威判据必须在**解析之后**。这条断言防止它被改回去。
   */
  assert.ok(
    /subkey !== undefined/.test(block) && /modelAllowed\(parsedModel/.test(block),
    '🔴 解析后的模型名必须再过一次 modelAllowed',
  )
  // 必须在解析之后（而不是只在 peek 阶段）
  const parseIdx = block.indexOf('rawBodyRecord.model')
  const checkIdx = block.indexOf('modelAllowed(parsedModel')
  assert.ok(parseIdx > 0 && checkIdx > parseIdx, '复检必须在解析出真实模型之后')
  // 拒绝必须是 403（不是静默放行，也不是 400）
  assert.ok(/model_not_allowed/.test(block), '⚠️ 越界模型要给明确的 403 原因')
})
test('🔴 所有入口都必须有请求体上限（responses / count_tokens 曾是裸 request.json）', () => {
  /*
   * 真实缺陷（2026-12-13，安全审计 P2）：`/v1/responses` 与
   * `/v1/messages/count_tokens` 手写 `await request.json()`，
   * 绕过了 `readJsonCapped` ⇒ 一个 100 MB body 直接打爆内存/CPU
   *（1101/1102），而不是可读的 413。
   *
   * ⚠️ 三入口（chat / messages / responses）必须同口径 ——
   * 否则「哪个体积上限生效」取决于客户端选了哪条路径。
   */
  for (const [file, marker] of [
    ['src/gateway/responses.ts', 'export async function handleResponses'],
    ['src/gateway/messages.ts', 'export async function handleCountTokens'],
  ] as const) {
    const src = stripComments(readFileSync(file, 'utf8'))
    const block = sliceFunction(src, marker)
    assert.ok(block !== '', `必须能找到 ${marker}`)
    assert.ok(/readJsonCapped/.test(block), `🔴 ${file} 必须走 readJsonCapped（否则无体积上限）`)
    assert.ok(
      !/await request\.json\(\)/.test(block),
      `🔴 ${file} 不得再用裸 request.json()`,
    )
  }
})

test('🔴 realm 查询参数必须夹白名单（否则可无上限创建 DO）', () => {
  const src = stripComments(readFileSync('src/index.ts', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，安全审计 P2）：`?realm=<随机串>` 被原样传给
   * `idFromName` ⇒ 每个新串都会实例化一个 DO 并跑建表迁移，
   * 一个有效子密钥就能吃满全账户共享的 DO 配额。
   */
  assert.ok(/function resolveRealm\(/.test(src), '必须有 resolveRealm 白名单解析器')
  assert.ok(
    /raw === 'cn' \|\| raw === 'global'/.test(src),
    '🔴 只允许 cn / global 两个真实分片',
  )
  // 不得再有「原样取 realm 直接当分片名」的写法
  assert.ok(
    !/env\.ACCOUNT_POOL\.idFromName\(requestedRealm\)/.test(src),
    '🔴 不得把查询参数原样喂给 idFromName',
  )
})

test('🔴 500 不得回内部异常原文（改为关联 ID）', () => {
  /*
   * 真实缺陷（2026-12-13，安全审计 P3）：原先回
   * `服务内部错误：${message}` —— message 可能是 SQL 报错、DO 报错、
   * 甚至上游原始文本，等于免费送内部结构情报给攻击者。
   */
  // ⚠️ 必须剥注释：说明里正引用那条旧写法作反面教材
  const src = stripComments(readFileSync('src/index.ts', 'utf8'))
  assert.ok(!/服务内部错误：\$\{message\}/.test(src), '🔴 不得把异常原文拼进响应')
  assert.ok(/incidentId/.test(src), '必须用关联 ID 替换原文（保留可观测性）')
})

test('⚠️ 畸形百分号编码必须 404（不是 500）', () => {
  const src = stripComments(readFileSync('src/chat/api.ts', 'utf8'))
  // decodeURIComponent 抛 URIError ⇒ 应有 try/catch 并回 not_found
  const guard = /try \{\s*id = decodeURIComponent[\s\S]{0,120}catch \{\s*return fail\(404/
  assert.ok(guard.test(src), '🔴 会话 id 解码失败必须 404，而不是让 URIError 穿透成 500')
})
test('🔴 /messages 别名必须与 /v1/* 同一条鉴权判据', () => {
  const src = stripComments(readFileSync('src/index.ts', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，安全审计 P3）：
   * `isV1Api` 早就把 `/messages` 算进来（为了 CORS 预检），
   * 但鉴权分支只判 `isV1`（`path.startsWith('/v1/')`）⇒ 同一个子密钥
   * 打 `/messages` 恒 401、打 `/v1/messages` 正常。
   *
   * ⇒ 别名必须走 `isV1Api` 分支，不落进「只比主密钥」的 `authorized()`。
   */
  assert.ok(
    /else if \(isV1Api\) \{/.test(src),
    '🔴 /messages 别名必须与 /v1 同口径（走 isV1Api）',
  )
  // 且必须有注释说明为什么（防止后人「顺手简化」改回去）
  assert.ok(src.includes('/messages'), '必须显式提到别名路径')
})

test('🔴 子密钥分区名必须过形状校验（防退化共用分区）', () => {
  const src = stripComments(readFileSync('src/chat/api.ts', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，安全审计 P3）：`isChatPartitionName` 定义好了
   * 却**从未被调用**，注释声称的 503 守卫是死代码。
   * 若派生名异常（空串/超短），`idFromName('')` 会把所有租户落进同一个 DO。
   */
  assert.ok(/isChatPartitionName\(partition\)/.test(src), '🔴 必须真的调用分区名校验')
  // 管理员是固定名，不该受「子密钥派生名」校验约束
  assert.ok(
    /auth\.kind !== 'admin' && !isChatPartitionName/.test(src),
    '⚠️ 管理员固定名要单独放行（否则主密钥打开聊天空间会 503）',
  )
})
test('🔴 会话切换必须核对令牌（否则旧响应写进新会话）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const block = sliceFunction(src, 'async function openConversation')
  assert.ok(block !== '', '必须能找到 openConversation')
  /*
   * 真实缺陷（2026-12-13，前端审计 P1）：先写 `state.currentId = id`，
   * await 后**无复核**直接写 messages/model/title。A→B 连点时若 A 慢返回，
   * 标题、模型、消息会来自三个不同会话。刷新又好了 —— 最难解释的一类。
   */
  assert.ok(/loadToken/.test(block), '🔴 必须有切换令牌')
  const awaitIdx = block.indexOf('await Promise.all')
  const guardIdx = block.indexOf('state.loadToken !== loadToken')
  assert.ok(awaitIdx > 0 && guardIdx > awaitIdx, '🔴 复核必须在 await 之后')
})

test('🔴 加载更早消息必须钉住会话 id（否则 A 的历史拼进 B）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const block = sliceFunction(src, 'async function loadOlderMessages')
  assert.ok(block !== '', '必须能找到 loadOlderMessages')
  assert.ok(/const convId = state\.currentId/.test(block), '🔴 必须先把会话 id 存进局部变量')
  assert.ok(/conversations\/\$\{convId\}/.test(block), '🔴 URL 必须用局部变量，不能用 state.currentId')
  assert.ok(/state\.currentId !== convId/.test(block), '🔴 await 之后必须复核')
})

test('🔴 切走之后不得再往当前界面 push 回答', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  assert.ok(/const stillHere = state\.currentId === resolveConversationId\(conversationId\)/.test(src),
    '🔴 收尾必须判断「还在不在原会话」')
  const pushIdx = src.indexOf('appendMessageIfCurrent(conversationId, assistantMessage)')
  assert.ok(pushIdx > 0, '必须通过会话核对入口写入回答')
  const before = src.slice(Math.max(0, pushIdx - 400), pushIdx)
  assert.ok(/if \(stillHere\)/.test(before), '🔴 push 必须被 stillHere 包住')
})

test('🔴 助手消息的模型必须用本轮快照（不能用 state.model）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const block = sliceFunction(src, 'async function streamAssistant')
  assert.ok(block !== '', '必须能找到 streamAssistant')
  assert.ok(/const runModel = options\.model \?\? state\.model/.test(block), '🔴 必须在开头使用发送时模型快照')
  // 收尾构造 assistantMessage 时必须用 runModel
  const aiIdx = block.indexOf('const assistantMessage = {')
  const modelIdx = block.indexOf('model: runModel', aiIdx)
  assert.ok(aiIdx > 0 && modelIdx > aiIdx, '🔴 回答的 model 必须是本轮快照值')
})

test('⚠️ 刷新后必须能恢复上次会话（有存储键 + 恢复调用）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  assert.ok(/CURRENT_STORAGE = 'fr_chat_current'/.test(src), '必须有「当前会话」存储键')
  assert.ok(/function rememberCurrentConversation/.test(src), '必须有记录函数')
  assert.ok(/function forgetCurrentConversation/.test(src), '必须有清除函数')
  // enterApp 里必须真的尝试恢复
  const block = sliceFunction(src, 'async function enterApp')
  assert.ok(/localStorage\.getItem\(CURRENT_STORAGE\)/.test(block) && /openConversation\(rememberedConv/.test(block),
    '⚠️ enterApp 必须读存储并打开上次会话')
})

test('⚠️ 停止生成必须能中断正在执行的工具', () => {
  const tools = stripComments(readFileSync('src/panel/assets/chat-tools.js.txt', 'utf8'))
  assert.ok(/export async function runToolRemotely\(api, name, rawArguments, model, signal\)/.test(tools),
    '⚠️ runToolRemotely 必须接受 signal')
  assert.ok(/signal === undefined \? \{\} : \{ signal \}/.test(tools), '⚠️ 只在给了 signal 时才传')
  const app = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  assert.ok(/runToolRemotely\(api, call\.name, call\.arguments, runModel, controller\.signal\)/.test(app),
    '⚠️ 调用点必须把 controller.signal 传进工具')
})
test('🔴 流式渲染必须做帧合并（否则每个 delta 全量重建 = O(n²)）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const block = sliceFunction(src, 'function paintStreaming')
  assert.ok(block !== '', '必须能找到 paintStreaming')
  /*
   * 真实缺陷（2026-12-13，前端审计 P1）：每个 SSE delta 都
   * `clear()` + `renderMarkdown(整段)`，总解析量 O(n²)，且每帧销毁选区、
   * 重启光标动画、强制一次布局。
   */
  assert.ok(/requestAnimationFrame/.test(block), '🔴 必须用 rAF 合并帧')
  assert.ok(/cancelAnimationFrame/.test(block), '🔴 收尾要取消排队的帧')
  // 收尾必须同步画（否则最后一帧排在节点移除之后，文字永远不显示）
  assert.ok(/if \(done === true\)[\s\S]{0,500}paintStreamingNow\(target, text, true\)/.test(block), '🔴 done 时必须走同步路径')
  // 真正的绘制必须拆到独立函数里（合并逻辑不能自己 clear）
  assert.ok(/function paintStreamingNow/.test(src), '绘制逻辑应拆成 paintStreamingNow')
  const nowBlock = sliceFunction(src, 'function paintStreamingNow')
  assert.ok(/clear\(target\.bubble\)/.test(nowBlock), '真正绘制才清空')
})
test('⚠️ 新建会话也必须记入「当前会话」（否则首条消息后刷新仍丢失）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const block = sliceFunction(src, 'async function ensureConversation')
  assert.ok(block !== '', '必须能找到 ensureConversation')
  /*
   * 生产实测发现的缺口：恢复逻辑只在点侧栏（openConversation）时写存储，
   * 而「新建会话 → 发第一条消息」走 ensureConversation，从不经过前者
   * ⇒ 刷新后掉回「新对话」，尽管会话与消息都已落库。
   */
  assert.ok(/rememberCurrentConversation\(conversation\.id\)/.test(block),
    '⚠️ 新建会话后必须记录当前会话 id')
})
test('⚠️ 附件必须有总量上限（否则必然 413）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，前端审计 F3）：只校验单个文件 4 MiB 与个数 6，
   * 6×4 MiB 图片 base64 后约 32 MiB，而网关上限 8 MiB ⇒ 必然失败。
   * 用户是「点了发送等一会儿」才知道，而选附件时就该拒绝。
   */
  assert.ok(/MAX_ATTACHMENT_TOTAL_BYTES/.test(src), '🔴 必须有附件总量上限常量')
  const block = sliceFunction(src, 'async function addAttachments')
  assert.ok(/usedBytes \+ file\.size > MAX_ATTACHMENT_TOTAL_BYTES/.test(block),
    '🔴 选附件时必须校验累计大小')
  // 总量必须明显小于网关 8 MiB（base64 膨胀 4/3）
  const m = /MAX_ATTACHMENT_TOTAL_BYTES = (\d+) \* 1024 \* 1024/.exec(src)
  assert.ok(m !== null, '常量应写成 N * 1024 * 1024')
  assert.ok(Number(m[1]) <= 6, `⚠️ 总量上限 ${m[1]} MiB 太大（base64 后会超网关 8 MiB）`)
})

test('⚠️ 页面卸载/切后台必须收尾（abort 上游 + 清定时器）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  /*
   * 真实缺陷（2026-12-13，前端审计 P2）：没有任何 pagehide / visibilitychange，
   * 生成中关标签页时 abort 不会触发，上游要等 Worker 侧超时才释放并发槽。
   */
  assert.ok(/addEventListener\('pagehide'/.test(src), '🔴 必须有 pagehide 钩子')
  assert.ok(/addEventListener\('visibilitychange'/.test(src), '⚠️ 切后台也应停止生成')
  assert.ok(/state\.abort\?\.abort\(\)/.test(src), '必须真的 abort')
})
test('🔴 切到后台不得**立即**停流（60 秒宽限期）', () => {
  const src = stripComments(readFileSync('src/panel/assets/chat-app.js.txt', 'utf8'))
  const block = sliceFunction(src, "addEventListener('visibilitychange'")
  /*
   * 真实缺陷（2026-12-14，生产实测）：上一版只要 `hidden` 且正在生成就 abort。
   * 用户切一下标签页回来看，回答已被截断成「（已停止生成，没有收到任何内容）」。
   */
  assert.ok(block !== '', '必须有 visibilitychange 钩子')
  assert.ok(/setTimeout\(/.test(block), '🔴 必须延时而不是立即 abort')
  assert.ok(/60_000|60000/.test(block), '宽限期应为 60 秒')
  assert.ok(/clearTimeout\(hiddenStopTimer\)/.test(block), '回到前台必须取消计时器')
  /*
   * ⚠️ 196 行那条「不得 hidden 立即 abort」不能写成「不出现 abort」——
   * 宽限期内部的二次确认**本来就会** abort（但它在 `setTimeout` 里）。
   * ⇒ 判据是**位置**：`state.abort?.abort()` 必须出现在
   *   `setTimeout(` 之后（而不是 `if (visibilityState === 'hidden')` 紧跟其后）。
   */
  const setIdx = block.indexOf('setTimeout(')
  const abortIdx = block.indexOf('state.abort?.abort()')
  assert.ok(setIdx > 0 && abortIdx > setIdx, '🔴 abort 必须在 setTimeout 之内，不能同步触发')
  // 同步部分只能登记计时器
  const beforeTimer = block.slice(0, setIdx)
  assert.ok(!/state\.abort\?\.abort\(\)/.test(beforeTimer), '🔴 同步分支不得 abort')
})