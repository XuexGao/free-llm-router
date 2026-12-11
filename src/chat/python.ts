/**
 * Python 子集解释器（纯 TypeScript，零依赖，跑在 Worker 里）。
 *
 * ## 为什么是「自己实现」而不是接一个现成的 Python
 *
 * Cloudflare Workers **没有 Python 运行时**（`nodejs_compat` 只补 Node 内置，
 * 不含 CPython）。可选的只有两条路，都被否掉了：
 *
 * | 方案 | 为什么不用 |
 * |---|---|
 * | Pyodide（CPython 编译成 WASM） | 体积 6–10 MB（gzip 后），远超 Free 计划的 1 MB 包体上限；且首次加载的编译时间会直接撞 CPU 限制 |
 * | 远程代码执行服务 | 要外发用户的代码与数据到第三方，还要凭据；且把一个「聊天工具」变成数据出境通道 |
 *
 * ⇒ 自己实现一个**够用的子集**。诚实的边界写在 {@link PYTHON_SUBSET_NOTES} 里，
 * 并在工具描述里如实告知模型 —— 「看起来像 Python 但不支持 import」比
 * 「报错说不支持」更糟。
 *
 * ## 安全：这个解释器**天生**是沙箱
 *
 * 它不是在真 Python 上加限制，而是**只实现语言本身**：
 *
 * - **没有 `import`** —— 解析阶段就拒绝，所以既没有 `os` 也没有 `sys`；
 * - **没有文件 / 网络 / 进程** —— 宿主的任何能力都没有暴露给它；
 * - **没有 `eval` / `exec` / `getattr` 动态取属性** —— 属性访问只查显式白名单；
 * - **步数上限** —— 死循环（`while True:`）会在 N 步后抛错，而不是耗尽 CPU。
 *
 * ⚠️ 最关键的一条：**宿主 JS 对象绝不出现在值域里**。
 * 所有值都是本文件定义的 `PyValue`（number/string/boolean/null/数组/Map）。
 * 只要守住这一条，「Python 代码碰到宿主对象」这条路就物理上不存在 ——
 * 不需要靠「过滤危险名字」这种会被绕过的判据。
 *
 * ## 实现结构
 *
 * ```
 * 源码 → tokenize → parse（递归下降，产出 AST）→ 求值（tree-walking）
 * ```
 *
 * 为什么不用「边解析边求值」：那无法支持 `def`（要先把函数体存下来）。
 * 两阶段也让错误信息能带行号。
 */

/** Python 值域（**只有这些**，宿主对象绝不进入）。 */
export type PyValue = number | string | boolean | null | PyValue[] | PyDict | PyErrorValue | PyTypeValue

/**
 * 错误值（`except ... as e` 绑定的对象）。
 *
 * ⚠️ 它**参与值域**，但只暴露三个只读属性，没有任何可达的宿主能力：
 * - 转成字符串 ⇒ 错误消息（`print(e)` 最自然的期望）
 * - `.message` / `.args` ⇒ 消息
 * - `type(e).__name__` ⇒ 错误类型名
 *
 * 用 dict 表示会让 `print(e)` 输出内部结构，用普通对象又会泄漏宿主方法，
 * 故单独做一个最小类型。
 */
class PyErrorValue {
  readonly error: PyError
  constructor(error: PyError) {
    this.error = error
  }
}

/**
 * 类型对象（`type(x)` 的返回值）。
 *
 * 只需支持两种用法：`type(x).__name__` 与 `type(x) == 'int'`。
 * 后者靠 `pyStr` 把它转成名字、以及 `deepEqual` 的字符串比较兜住。
 */
class PyTypeValue {
  readonly name: string
  constructor(name: string) {
    this.name = name
  }
}

/**
 * Python 元组。
 *
 * ⚠️ 继承 `Array` 是**刻意**的：元组与列表在「解包、索引、迭代、`in`」上
 * 行为一致，复用数组实现能省掉一整层分支；`Array.isArray` 对它仍返回 true。
 *
 * 唯一的差异是**显示**：`print((1,2))` 必须是 `(1, 2)` 而不是 `[1, 2]`。
 * 不区分就会出现「列表里的元组被打成嵌套列表」——
 * 实测模型打印 `[('笔记本电脑', 3, 9000)]` 时得到 `[['笔记本电脑', 3, 9000]]`，
 * 看起来像数据结构被改过。
 */
export class PyTuple extends Array<PyValue> {}

/** Python 字典（用 Map 保证插入顺序，与 CPython 3.7+ 一致）。 */
export class PyDict {
  readonly entries = new Map<string, PyValue>()
  /**
   * 是否是**集合**（`{1, 2}`）。
   *
   * ⚠️ 集合与 dict 共用 `PyDict` 存储（都需要 O(1) 成员判断 + 去重），
   * 用一个标记区分显示形态。不标记的话 `{1,2}` 会被打成 `{1: None, 2: None}` ——
   * 内部表示泄漏，用户会以为数据被改了。
   */
  readonly isSet: boolean
  constructor(isSet = false) {
    this.isSet = isSet
  }
}

/** 解释器上限。 */
const MAX_STEPS = 200_000
const MAX_OUTPUT_CHARS = 20_000
const MAX_STRING_CHARS = 100_000
const MAX_LIST_ITEMS = 10_000
const MAX_CALL_DEPTH = 40
const MAX_SOURCE_CHARS = 20_000

/** 解释器抛出的错误（会被翻成工具结果里的可读文本）。 */
export class PyError extends Error {
  readonly line: number
  constructor(message: string, line = 0) {
    super(message)
    this.name = 'PyError'
    this.line = line
  }
}

/** 子集边界的**如实说明**（工具描述与错误提示都用它）。 */
export const PYTHON_SUBSET_NOTES = [
  '支持：整数/浮点/字符串/布尔/None/list/dict/tuple、算术与比较、if/elif/else、',
  'for-in、while、break/continue、def（含默认参数）/return、f-string、常用内置函数与方法。',
  '不支持：import、类（class）、异常（try/except）、with、生成器、装饰器、外部 IO。',
].join('')

// ─────────────────────────── 词法 ───────────────────────────

type TokenType =
  | 'number' | 'string' | 'fstring' | 'name' | 'op' | 'newline' | 'indent' | 'dedent' | 'eof'

interface Token {
  type: TokenType
  value: string
  line: number
}

const KEYWORDS = new Set([
  'if', 'elif', 'else', 'for', 'in', 'while', 'break', 'continue', 'def', 'return',
  'and', 'or', 'not', 'True', 'False', 'None', 'pass',
])

/** 运算符（**按长度降序**匹配，否则 `==` 会被拆成两个 `=`）。 */
const OPERATORS = [
  '**=', '//=', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '%=', '**', '//',
  '+', '-', '*', '/', '%', '<', '>', '=', '(', ')', '[', ']', '{', '}', ',', ':',
  '.', ';',
]

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  const lines = source.split('\n')
  // 缩进栈：Python 用缩进定义块，必须精确跟踪（Tab 与空格混用直接报错）
  const indents: number[] = [0]
  /**
   * 未闭合的括号深度。
   *
   * 🔴 **这是多行字面量能用的前提**：Python 里 `(`、`[`、`{` 内部换行
   * **不结束语句**，也不产生缩进层级（隐式续行）。
   *
   * 不实现它，凡是写成多行形态的字面量都会炸：
   *
   * ```python
   * items = [
   *     ("笔记本电脑", 3, 9000),
   * ]
   * ```
   *
   * 第 2 行会被当成一个新的缩进块 ⇒ 报「无法解析的记号 `indent`」。
   * 实测模型写背包问题这类数据必然多行，于是一路失败。
   */
  let bracketDepth = 0

  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const rawLine = lines[lineNo] ?? ''
    const line = lineNo + 1

    // 去掉注释（⚠️ 不能简单按 `#` 切：`#` 可能在字符串里，故由下面的扫描器处理）
    let i = 0
    const indentMatch = /^[ \t]*/.exec(rawLine)
    const indentText = indentMatch === null ? '' : indentMatch[0]
    if (indentText.includes('\t') && indentText.includes(' ')) {
      throw new PyError('缩进不能混用 Tab 与空格', line)
    }
    const width = indentText.replace(/\t/g, '    ').length
    i = indentText.length

    // 空行 / 纯注释行：不产生 token，也不影响缩进
    let probe = i
    while (probe < rawLine.length && /\s/.test(rawLine[probe] ?? '')) probe += 1
    if (probe >= rawLine.length || (rawLine[probe] ?? '') === '#') continue

    /*
     * ⚠️ 只在**括号闭合**（深度 0）时处理缩进与行尾 NEWLINE。
     * 括号内的一切都属同一逻辑行 —— 缩进在那里只是排版。
     */
    if (bracketDepth === 0) {
      const current = indents[indents.length - 1] ?? 0
      if (width > current) {
        indents.push(width)
        tokens.push({ type: 'indent', value: '', line })
      } else if (width < current) {
        while (indents.length > 1 && (indents[indents.length - 1] ?? 0) > width) {
          indents.pop()
          tokens.push({ type: 'dedent', value: '', line })
        }
        if ((indents[indents.length - 1] ?? 0) !== width) {
          throw new PyError('缩进层级对不上（dedent 找不到匹配的层级）', line)
        }
      }
    }

    while (i < rawLine.length) {
      const ch = rawLine[i] as string

      if (ch === '#') break
      if (/\s/.test(ch)) { i += 1; continue }

      // 字符串（含 f-string 前缀）
      const stringStart = /^([frb]?)('''|"""|'|")/.exec(rawLine.slice(i))
      if (stringStart !== null) {
        const prefix = (stringStart[1] ?? '').toLowerCase()
        const quote = stringStart[2] ?? "'"
        let j = i + stringStart[0].length
        let value = ''
        let closed = false
        while (j < rawLine.length) {
          if (rawLine.startsWith(quote, j)) { closed = true; j += quote.length; break }
          if ((rawLine[j] ?? '') === '\\' && j + 1 < rawLine.length) {
            value += unescape(rawLine[j + 1] as string)
            j += 2
            continue
          }
          value += rawLine[j]
          j += 1
        }
        if (!closed) throw new PyError('字符串没有闭合（这个子集不支持跨行字符串）', line)
        tokens.push({ type: prefix === 'f' ? 'fstring' : 'string', value, line })
        i = j
        continue
      }

      // 数字
      const numberMatch = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(rawLine.slice(i))
      if (numberMatch !== null) {
        tokens.push({ type: 'number', value: numberMatch[0], line })
        i += numberMatch[0].length
        continue
      }

      // 名字 / 关键字
      const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rawLine.slice(i))
      if (nameMatch !== null) {
        tokens.push({ type: 'name', value: nameMatch[0], line })
        i += nameMatch[0].length
        continue
      }

      // 运算符
      const op = OPERATORS.find((candidate) => rawLine.startsWith(candidate, i))
      if (op !== undefined) {
        /*
         * ⚠️ 跟踪括号深度：`(`/`[`/`{` 加一，`)`/`]`/`}` 减一。
         * 深度 > 0 期间的换行**不结束语句**（Python 的隐式续行）。
         */
        if (op === '(' || op === '[' || op === '{') bracketDepth += 1
        else if ((op === ')' || op === ']' || op === '}') && bracketDepth > 0) bracketDepth -= 1
        tokens.push({ type: 'op', value: op, line })
        i += op.length
        continue
      }

      throw new PyError(`不认识的字符 \`${ch}\``, line)
    }

    /*
     * 行末 NEWLINE 的产生条件。
     *
     * ⚠️ **括号未闭合时绝不产生 NEWLINE** —— 否则 `items = [\n ("a",1),\n]`
     * 会在第 1 行就结束语句，解析器看到 `[` 后遇到 NEWLINE 直接报错。
     */
    if (bracketDepth > 0) continue
    if (i > 0 && (tokens[tokens.length - 1]?.type !== 'op' || ['}', ']', ')'].includes(tokens[tokens.length - 1]?.value ?? ''))) {
      const last = tokens[tokens.length - 1]
      if (last !== undefined && last.line === line && ![';', ':', ','].includes(last.value)) {
        tokens.push({ type: 'newline', value: '', line })
      }
    }
  }

  // 收尾：把所有未闭合的缩进补成 dedent
  while (indents.length > 1) {
    indents.pop()
    tokens.push({ type: 'dedent', value: '', line: lines.length })
  }
  tokens.push({ type: 'eof', value: '', line: lines.length })
  return tokens
}

/** 处理字符串转义（只认常见的几个；未知转义原样保留反斜杠）。 */
function unescape(ch: string): string {
  switch (ch) {
    case 'n': return '\n'
    case 't': return '\t'
    case 'r': return '\r'
    case '\\': return '\\'
    case "'": return "'"
    case '"': return '"'
    case '0': return '\0'
    default: return `\\${ch}`
  }
}

// ─────────────────────────── AST ───────────────────────────

/** 推导式的一层：`for target in iter [if cond]`。 */
interface CompClause {
  target: Node
  iter: Node
  condition: Node | undefined
}

type Node =
  | { kind: 'Const', value: PyValue, line: number }
  | { kind: 'Name', name: string, line: number }
  | { kind: 'List', items: Node[], line: number }
  | { kind: 'Dict', pairs: Array<[Node, Node]>, line: number }
  | { kind: 'Tuple', items: Node[], line: number }
  | { kind: 'BinOp', op: string, left: Node, right: Node, line: number }
  | { kind: 'Compare', op: string, left: Node, right: Node, line: number }
  /** 链式比较（`1 < x < 10`）：一次比较多个，**不能**拆成两个独立的 Compare。 */
  | { kind: 'ChainedCompare', ops: string[], operands: Node[], line: number }
  | { kind: 'IfExp', test: Node, ifTrue: Node, ifFalse: Node, line: number }
  | { kind: 'Lambda', params: Array<{ name: string, default: Node | undefined }>, body: Node, line: number }
    /** 多层推导式：`[(x,y) for x in A for y in B ...]` 拥有**多个 clause**。 */
  | { kind: 'ListComp', expr: Node, clauses: CompClause[], line: number }
  | { kind: 'DictComp', keyExpr: Node, valueExpr: Node, clauses: CompClause[], line: number }
  | { kind: 'SetComp', expr: Node, clauses: CompClause[], line: number }
  | { kind: 'GeneratorExpr', expr: Node, clauses: CompClause[], line: number }
  | { kind: 'SetLiteral', items: Node[], line: number }
  | { kind: 'DictUnpack', entries: Array<[Node, Node] | Node>, line: number }
  | { kind: 'Try', body: Node[], handler: Node[] | undefined, finalizer: Node[] | undefined, orElse: Node[] | undefined, errorName: string | undefined, line: number }
  | { kind: 'BoolOp', op: 'and' | 'or', left: Node, right: Node, line: number }
  | { kind: 'Unary', op: string, operand: Node, line: number }
  | { kind: 'Call', func: Node, args: Node[], kwargs: Array<[string, Node]>, line: number }
  | { kind: 'Attr', object: Node, name: string, line: number }
  | { kind: 'Index', object: Node, index: Node, slice: Node | undefined, line: number }
  | { kind: 'FString', parts: Array<{ text: string } | { expr: Node, spec: string | undefined }>, line: number }
  | { kind: 'Assign', target: Node, value: Node, op: string, line: number }
  | { kind: 'If', branches: Array<{ test: Node | undefined, body: Node[] }>, line: number }
  | { kind: 'While', test: Node, body: Node[], orElse: Node[] | undefined, line: number }
  | { kind: 'For', name: Node, iter: Node, body: Node[], orElse: Node[] | undefined, line: number }
  | { kind: 'Def', name: string, params: Array<{ name: string, default: Node | undefined }>, body: Node[], line: number }
  | { kind: 'Return', value: Node | undefined, line: number }
  | { kind: 'Break' | 'Continue' | 'Pass', line: number }
    | { kind: 'Raise', value: Node, line: number }
  | { kind: 'Expr', value: Node, line: number }

/** 递归下降解析器。 */
class Parser {
  private pos = 0
  private readonly tokens: Token[]

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)] as Token
  }

  private next(): Token {
    const token = this.peek()
    this.pos += 1
    return token
  }

  private eof(): boolean {
    return this.peek().type === 'eof'
  }

  private skipNewlines(): void {
    while (this.peek().type === 'newline') this.pos += 1
  }

  private expectOp(value: string): void {
    const token = this.peek()
    if (token.type !== 'op' || token.value !== value) {
      throw new PyError(`期望 \`${value}\`，实际是 \`${token.value === '' ? token.type : token.value}\``, token.line)
    }
    this.pos += 1
  }

  private matchOp(value: string): boolean {
    const token = this.peek()
    if (token.type === 'op' && token.value === value) { this.pos += 1; return true }
    return false
  }

  private matchName(value: string): boolean {
    const token = this.peek()
    if (token.type === 'name' && token.value === value) { this.pos += 1; return true }
    return false
  }

  /** 解析整个程序。 */
  parseProgram(): Node[] {
    const body: Node[] = []
    this.skipNewlines()
    while (!this.eof()) {
      if (this.peek().type === 'dedent') { this.pos += 1; continue }
      body.push(...this.parseStatement())
      /*
       * 分号分隔的多条语句：`x=1; y=2; print(x+y)`。
       *
       * ⚠️ 模型写单行代码时很常用 `;`（省得写换行）。不认它就会报
       * 「无法解析的记号 `;`」—— 而那条代码在真 Python 里是合法的。
       */
      while (this.peek().type === 'op' && this.peek().value === ';') {
        this.pos += 1
        if (this.peek().type === 'newline' || this.peek().type === 'eof') break
        body.push(...this.parseStatement())
      }
      this.skipNewlines()
    }
    return body
  }

  /** 解析一个缩进块。 */
  private parseBlock(): Node[] {
    const body: Node[] = []
    /** 吃掉 `;` 之后的同一行语句（`if x: a=1; b=2`）。 */
    const eatSemicolons = (): void => {
      while (this.peek().type === 'op' && this.peek().value === ';') {
        this.pos += 1
        if (this.peek().type === 'newline' || this.peek().type === 'eof' || this.peek().type === 'dedent') break
        body.push(...this.parseStatement())
      }
    }
    if (this.peek().type === 'indent') {
      this.pos += 1
      this.skipNewlines()
      while (!this.eof() && this.peek().type !== 'dedent') {
        body.push(...this.parseStatement())
        eatSemicolons()
        this.skipNewlines()
      }
      if (this.peek().type === 'dedent') this.pos += 1
    } else {
      // 单行块：`if x: print(1)` / `if x: a=1; b=2`
      body.push(...this.parseStatement())
      eatSemicolons()
    }
    return body
  }

  private parseStatement(): Node[] {
    const token = this.peek()

    if (token.type === 'name') {
      if (token.value === 'if') return [this.parseIf()]
      if (token.value === 'while') return [this.parseWhile()]
      if (token.value === 'for') return [this.parseFor()]
      if (token.value === 'def') return [this.parseDef()]
      if (token.value === 'return') {
        this.pos += 1
        const line = token.line
        if (this.peek().type === 'newline' || this.peek().type === 'dedent' || this.eof()) {
          return [{ kind: 'Return', value: undefined, line }]
        }
        // ⚠️ 用 Tuple 版：`return 1, 2` 是 Python 常见写法，要返回元组
        const value = this.parseExpressionTuple()
        return [{ kind: 'Return', value, line }]
      }
      if (token.value === 'break') { this.pos += 1; return [{ kind: 'Break', line: token.line }] }
      if (token.value === 'continue') { this.pos += 1; return [{ kind: 'Continue', line: token.line }] }
      if (token.value === 'pass') { this.pos += 1; return [{ kind: 'Pass', line: token.line }] }
      if (token.value === 'import' || token.value === 'from') {
        /*
         * ⚠️ `import` 依然**一律拒绝** —— 这是沙箱的基石（没有 import 就没有
         * os / sys / socket）。但给一个**更有用的错误**：告诉用户
         * 「你需要的函数可能已经是内置的」。
         *
         * 实测模型会写 `import math` 然后 `math.sqrt(...)`：
         * 报错信息只说「不支持 import」的话，模型会换个写法再试一轮
         * （浪费一次工具调用），而真正该做的是让它知道 `sqrt` 直接可用。
         */
        throw new PyError(
          '这个 Python 子集不支持 import。数学函数（sqrt/floor/ceil/abs/round/min/max/pow）'
          + '与 len/sum/sorted/range/enumerate/zip/any/all 都是**内置**的，直接用即可，无需 import。',
          token.line,
        )
      }
      if (token.value === 'class') {
        throw new PyError('这个 Python 子集不支持 class', token.line)
      }
      if (token.value === 'try') {
        return [this.parseTry()]
      }
      if (token.value === 'raise') {
        this.pos += 1
        const value = this.parseExpressionTuple()
        return [{ kind: 'Raise', value, line: token.line }]
      }
      if (token.value === 'with') {
        throw new PyError('这个 Python 子集不支持 with', token.line)
      }
    }

    // 表达式语句 或 赋值
    /*
     * ⚠️ **先试探「多目标 =」形态**（`a, b = 1, 2`），确认失败才回退。
     *
     * 为什么必须试探：`a, b` 的逗号在**表达式层**，而 `parseExpression()`
     * 遇到逗号会停（元组由 `parseExpressionTuple` 在顶层收）。于是
     * `a, b = 1, 2` 会先解析成 `a`，随后 `opToken` 是 `,`（不是赋值符），
     * 落到「表达式语句」分支 ⇒ 剩下的 `, b = 1, 2` 报
     * 「无法解析的记号 `,`」—— 错误信息完全没指向真正的问题。
     *
     * ⇒ 用**回溯**：记住位置，试着解析「逗号分隔的目标列表」，
     * 若紧跟 `=` 就走多目标赋值；否则恢复位置走普通表达式。
     */
    const mark = this.pos
    const targetList = this.tryParseTargetList()
    if (targetList !== undefined && this.peek().type === 'op' && this.peek().value === '=') {
      this.pos += 1
      const value = this.parseExpressionTuple()
      return [{ kind: 'Assign', target: targetList, value, op: '=', line: targetList.line }]
    }
    this.pos = mark

    const expr = this.parseExpression()
    const opToken = this.peek()
    const ASSIGN_OPS = ['=', '+=', '-=', '*=', '/=', '//=', '**=', '%=']
    if (opToken.type === 'op' && ASSIGN_OPS.includes(opToken.value)) {
      this.pos += 1
      const value = this.parseExpressionTuple()
      /*
       * 多目标赋值：`a, b = f()`。
       *
       * ⚠️ `a, b` 会被解析成一个 `Tuple` 节点。这里**整节点作为 target**
       * 传给 `Assign`，由求值器负责解包 —— 不能在这里拆成多条 Assign：
       * 那会把「右侧只求值一次」破坏成「每条各求值一次」。
       */
      if (expr.kind !== 'Name' && expr.kind !== 'Index' && expr.kind !== 'Attr' && expr.kind !== 'Tuple') {
        throw new PyError('赋值左边必须是变量、索引、属性或多目标元组', opToken.line)
      }
      if (expr.kind === 'Tuple' && opToken.value !== '=') {
        throw new PyError('多目标赋值只支持 `=`', opToken.line)
      }
      return [{ kind: 'Assign', target: expr, value, op: opToken.value, line: opToken.line }]
    }
    return [{ kind: 'Expr', value: expr, line: expr.line }]
  }

  /**
   * 试探「逗号分隔的赋值目标列表」。
   *
   * 成功返回 `Tuple` 或单个目标节点；不像目标列表时返回 `undefined`
   * （调用方负责回退位置 —— 本函数**不**自己恢复，因为成功时也不能恢复）。
   */
  private tryParseTargetList(): Node | undefined {
    const items: Node[] = []
    for (;;) {
      const token = this.peek()
      if (token.type !== 'name' || KEYWORDS.has(token.value)) return undefined
      items.push({ kind: 'Name', name: token.value, line: token.line })
      this.pos += 1
      if (!(this.peek().type === 'op' && this.peek().value === ',')) break
      this.pos += 1
      // 尾逗号：`a, = [1]`
      if (this.peek().type === 'op' && this.peek().value === '=') break
    }
    if (items.length === 1) return items[0]
    return { kind: 'Tuple', items, line: (items[0] as Node).line }
  }

  /**
   * `try: ... except [name]: ... [finally: ...]`
   *
   * ⚠️ 不需要「异常类型」—— 这个子集的运行期错误只有一种（`PyError`），
   * 所以 `except:` 与 `except Exception:` 等价处理。真正需要区分的
   * 场景（按错误类型走不同分支）在这个工具里不会出现。
   *
   * ⚠️ **不捕获 `BreakSignal` / `ContinueSignal` / `ReturnSignal`** ——
   * 它们是控制流，不是异常。若被 `except` 吞掉，`break`/`return`
   * 会静默失效（这是极难排查的一类缺陷）。
   */
  private parseTry(): Node {
    const line = this.peek().line
    this.pos += 1
    this.expectOp(':')
    const body = this.parseBlock()
    let handler: Node[] | undefined
    let errorName: string | undefined
    if (this.peek().type === 'name' && this.peek().value === 'except') {
      this.pos += 1
      /*
       * `except` 后面可能有：类型名 / `(A, B)` / `Exception as e`。
       * 这个子集只有一种运行期错误（`PyError`），所以**类型一律忽略**；
       * 但 `as e` 里的 `e` **必须绑定** —— 模型经常在消息里引用它
       * （`print("err:", e)`），不绑定就报「未定义的变量 `e`」（实测踩到）。
       */
      while (!(this.peek().type === 'op' && this.peek().value === ':')) {
        const token = this.peek()
        if (token.type === 'name' && token.value === 'as') {
          this.pos += 1
          const nameToken = this.next()
          if (nameToken.type === 'name') errorName = nameToken.value
          continue
        }
        if (token.type === 'eof') throw new PyError('except 后面缺 `:`', line)
        this.pos += 1
      }
      this.expectOp(':')
      handler = this.parseBlock()
    }
    let orElse: Node[] | undefined
    if (this.peek().type === 'name' && this.peek().value === 'else') {
      this.pos += 1
      this.expectOp(':')
      orElse = this.parseBlock()
    }
    let finalizer: Node[] | undefined
    if (this.peek().type === 'name' && this.peek().value === 'finally') {
      this.pos += 1
      this.expectOp(':')
      finalizer = this.parseBlock()
    }
    if (handler === undefined && finalizer === undefined) {
      throw new PyError('try 后面必须有 except 或 finally', line)
    }
    return { kind: 'Try', body, handler, finalizer, orElse, errorName, line }
  }

  /**
   * 解析一层或多层推导式子句（`for t in iter [if cond]` 可重复）。
   *
   * ⚠️ 必须支持**多层**：`[(x,y) for x in A for y in B]` 是真实高频写法，
   * 只会解析一层时会在第二个 `for` 上报「期望 `]`，实际是 `for`」——
   * 报错指向括号，不指向「不支持多层」。
   */
  private parseCompClauses(): CompClause[] {
    const clauses: CompClause[] = []
    while (this.peek().type === 'name' && this.peek().value === 'for') {
      this.pos += 1
      const target = this.parseForTarget()
      if (!this.matchName('in')) throw new PyError('推导式缺 `in`', this.peek().line)
      const iter = this.parseOr()
      let condition: Node | undefined
      while (this.peek().type === 'name' && this.peek().value === 'if') {
        this.pos += 1
        const cond = this.parseOr()
        condition = condition === undefined ? cond : { kind: 'BoolOp', op: 'and', left: condition, right: cond, line: cond.line }
      }
      clauses.push({ target, iter, condition })
    }
    return clauses
  }

  private parseIf(): Node {
    const line = this.peek().line
    this.pos += 1 // if
    const branches: Array<{ test: Node | undefined, body: Node[] }> = []
    const test = this.parseExpression()
    this.expectOp(':')
    branches.push({ test, body: this.parseBlock() })
    this.skipNewlines()
    while (this.peek().type === 'name' && this.peek().value === 'elif') {
      this.pos += 1
      const elifTest = this.parseExpression()
      this.expectOp(':')
      branches.push({ test: elifTest, body: this.parseBlock() })
      this.skipNewlines()
    }
    if (this.peek().type === 'name' && this.peek().value === 'else') {
      this.pos += 1
      this.expectOp(':')
      branches.push({ test: undefined, body: this.parseBlock() })
    }
    return { kind: 'If', branches, line }
  }

  private parseWhile(): Node {
    const line = this.peek().line
    this.pos += 1
    const test = this.parseExpression()
    this.expectOp(':')
    const body = this.parseBlock()
    /*
     * `while ... else:` —— else 在**循环正常结束**（没有被 break）时执行。
     * ⚠️ 与 Python 一致：`break` 会跳过 else。这个语义很反直觉，
     * 写错的话表现是「else 分支永远执行」，而循环本身看起来是对的。
     */
    let orElse
    if (this.peek().type === 'name' && this.peek().value === 'else') {
      this.pos += 1
      this.expectOp(':')
      orElse = this.parseBlock()
    }
    return { kind: 'While', test, body, orElse, line }
  }

  private parseFor(): Node {
    const line = this.peek().line
    this.pos += 1
    /*
     * ⚠️ 循环目标必须用**受限解析**，不能用 `parseExpression()`。
     *
     * 真实的 bug（2026-12-11 自测发现）：用 `parseExpression()` 解析 `x in xs`
     * 时，`in` 会被 {@link parseComparison} 当成比较运算符吃掉，
     * 于是整个 `x in xs` 变成一条比较表达式，随后 `matchName('in')` 失败，
     * 报「for 语句缺 `in`」—— **明明写了 in**，错误信息完全误导。
     *
     * ⇒ 目标只允许 `name` 或 `(name, name, ...)`，遇到 `in` 立即停。
     */
    const name = this.parseForTarget()
    if (!this.matchName('in')) throw new PyError('for 语句缺 `in`', line)
    const iter = this.parseExpression()
    this.expectOp(':')
    const body = this.parseBlock()
    let orElse
    if (this.peek().type === 'name' && this.peek().value === 'else') {
      this.pos += 1
      this.expectOp(':')
      orElse = this.parseBlock()
    }
    return { kind: 'For', name, iter, body, orElse, line }
  }

  /**
   * 解析 for 的循环目标。
   *
   * 支持 `x`、`(a, b)`、`a, b` 三种形态（元组解包在真实 Python 里很常用）。
   */
  private parseForTarget(): Node {
    const line = this.peek().line
    const items: Node[] = []
    const readOne = (): Node => {
      const token = this.next()
      if (token.type !== 'name' || KEYWORDS.has(token.value)) {
        throw new PyError(`for 的循环变量必须是名字，实际是 \`${token.value || token.type}\``, token.line)
      }
      return { kind: 'Name', name: token.value, line: token.line }
    }
    const parenthesized = this.matchOp('(')
    items.push(readOne())
    while (this.matchOp(',')) {
      // 允许尾逗号：`for a, in xs:`
      const probe = this.peek()
      if (probe.type === 'name' && probe.value === 'in') break
      if (parenthesized && probe.type === 'op' && probe.value === ')') break
      items.push(readOne())
    }
    if (parenthesized) this.expectOp(')')
    return items.length === 1 ? items[0] as Node : { kind: 'Tuple', items, line }
  }

  private parseDef(): Node {
    const line = this.peek().line
    this.pos += 1
    const nameToken = this.next()
    if (nameToken.type !== 'name') throw new PyError('def 后面必须是函数名', line)
    this.expectOp('(')
    const params: Array<{ name: string, default: Node | undefined }> = []
    if (!this.matchOp(')')) {
      for (;;) {
        const paramToken = this.next()
        if (paramToken.type !== 'name') throw new PyError('函数参数必须是名字', line)
        let defaultValue: Node | undefined
        if (this.matchOp('=')) defaultValue = this.parseExpression()
        params.push({ name: paramToken.value, default: defaultValue })
        if (this.matchOp(',')) continue
        this.expectOp(')')
        break
      }
    }
    this.expectOp(':')
    return { kind: 'Def', name: nameToken.value, params, body: this.parseBlock(), line }
  }

  // ── 表达式（优先级由低到高） ──

  /**
   * 解析一个表达式（含逗号分隔的元组）。
   *
   * ## ⚠️ 为什么元组要在这一层收（而不是在 `parseAtom`）
   *
   * `return 1, 2` / `a, b = f()` / `x = 1, 2` 三种写法里，逗号都在
   * **表达式的顶层** —— 不是被括号包着的。若只在 `(` 分支里处理元组，
   * 这三种全会失败（实测 `a,b=f()` 报「无法解析的记号 `,`」）。
   *
   * ⚠️ 但**不能**在函数实参、列表/字典字面量里走这个分支 ——
   * 那些地方的逗号是分隔符。故这个合并只在本层，由调用方选择用哪个。
   */
  private parseExpressionTuple(): Node {
    const first = this.parseExpression()
    if (!(this.peek().type === 'op' && this.peek().value === ',')) return first
    const line = first.line
    const items: Node[] = [first]
    while (this.matchOp(',')) {
      // 允许尾逗号：`x = 1,` 在 Python 里是一个单元素元组
      const next = this.peek()
      if (next.type === 'newline' || next.type === 'eof' || next.type === 'dedent'
        || (next.type === 'op' && [')', ']', '}', ':'].includes(next.value))) break
      items.push(this.parseExpression())
    }
    return { kind: 'Tuple', items, line }
  }

  private parseExpression(): Node {
    /*
     * 三元表达式：`a if cond else b`。
     *
     * ⚠️ 必须在这里先探测 `if`，而且**必须吞掉 `else` 分支** ——
     * 只解析 `a if cond` 会把 `else b` 留给上层，接着报
     * 「期望 `)`，实际是 `if`」这种指错方向的错误（实测踩到）。
     */
    const value = this.parseOr()
    if (this.peek().type === 'name' && this.peek().value === 'if') {
      const line = this.peek().line
      this.pos += 1
      const test = this.parseOr()
      if (!this.matchName('else')) throw new PyError('三元表达式缺 `else`', line)
      const ifFalse = this.parseExpression()
      return { kind: 'IfExp', test, ifTrue: value, ifFalse, line }
    }
    return value
  }

  private parseOr(): Node {
    let left = this.parseAnd()
    while (this.peek().type === 'name' && this.peek().value === 'or') {
      const line = this.next().line
      left = { kind: 'BoolOp', op: 'or', left, right: this.parseAnd(), line }
    }
    return left
  }

  private parseAnd(): Node {
    let left = this.parseNot()
    while (this.peek().type === 'name' && this.peek().value === 'and') {
      const line = this.next().line
      left = { kind: 'BoolOp', op: 'and', left, right: this.parseNot(), line }
    }
    return left
  }

  private parseNot(): Node {
    if (this.peek().type === 'name' && this.peek().value === 'not') {
      const line = this.next().line
      return { kind: 'Unary', op: 'not', operand: this.parseNot(), line }
    }
    return this.parseComparison()
  }

  private parseComparison(): Node {
    const first = this.parseAdditive()
    const ops: string[] = []
    const operands: Node[] = [first]
    for (;;) {
      const token = this.peek()
      const op = token.type === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(token.value)
        ? token.value
        : token.type === 'name' && token.value === 'in'
          ? 'in'
          : token.type === 'name' && token.value === 'not' && this.peek(1).value === 'in'
            ? 'not in'
            : undefined
      if (op === undefined) break
      if (op === 'not in') { this.pos += 2 } else { this.pos += 1 }
      ops.push(op)
      operands.push(this.parseAdditive())
    }
    if (ops.length === 0) return first
    /*
     * 🔴 **链式比较必须整体求值**（真实缺陷，2026-12-11 自测发现）。
     *
     * 第一版把 `1 < 2 < 3` 解析成 `(1 < 2) < 3` ⇒ 拿 `True < 3` 比较，
     * 报「`True` 与 `3` 不能比较大小」。而 Python 的语义是
     * `1<2 and 2<3`，每个操作数**只求值一次**。
     *
     * ⇒ 单条 op 用 `Compare`（保持原有简单路径），多条用 `ChainedCompare`。
     */
    if (ops.length === 1) {
      return { kind: 'Compare', op: ops[0] as string, left: operands[0] as Node, right: operands[1] as Node, line: first.line }
    }
    return { kind: 'ChainedCompare', ops, operands, line: first.line }
  }

  private parseAdditive(): Node {
    let left = this.parseMultiplicative()
    for (;;) {
      const token = this.peek()
      if (token.type !== 'op' || (token.value !== '+' && token.value !== '-')) return left
      this.pos += 1
      left = { kind: 'BinOp', op: token.value, left, right: this.parseMultiplicative(), line: token.line }
    }
  }

  private parseMultiplicative(): Node {
    let left = this.parseUnary()
    for (;;) {
      const token = this.peek()
      if (token.type !== 'op' || !['*', '/', '//', '%'].includes(token.value)) return left
      this.pos += 1
      left = { kind: 'BinOp', op: token.value, left, right: this.parseUnary(), line: token.line }
    }
  }

  private parseUnary(): Node {
    const token = this.peek()
    if (token.type === 'op' && (token.value === '-' || token.value === '+')) {
      this.pos += 1
      return { kind: 'Unary', op: token.value, operand: this.parseUnary(), line: token.line }
    }
    return this.parsePower()
  }

  private parsePower(): Node {
    const base = this.parsePostfix()
    const token = this.peek()
    if (token.type === 'op' && token.value === '**') {
      this.pos += 1
      // 幂是右结合的：2**3**2 = 2**(3**2)
      return { kind: 'BinOp', op: '**', left: base, right: this.parseUnary(), line: token.line }
    }
    return base
  }

  private parsePostfix(): Node {
    let node = this.parseAtom()
    for (;;) {
      const token = this.peek()
      if (token.type === 'op' && token.value === '(') {
        this.pos += 1
        const args: Node[] = []
        const kwargs: Array<[string, Node]> = []
        if (!this.matchOp(')')) {
          for (;;) {
            // 关键字参数：`name=value`
            const maybeName = this.peek()
            if (maybeName.type === 'name' && this.peek(1).type === 'op' && this.peek(1).value === '=') {
              this.pos += 2
              kwargs.push([maybeName.value, this.parseExpression()])
            } else {
              const arg = this.parseExpression()
              /*
               * 🔴 **生成器表达式作为唯一参数**：`sum(x*x for x in xs)`。
               *
               * Python 里 `for` 直接跟在表达式后面、**不需要额外括号**。
               * 不支持就会在 `for` 处报「期望 `)`，实际是 `for`」，
               * 而那条代码完全正确 —— 实测模型写 `sum(...)`/`max(...)` 时就这样失败。
               *
               * ⚠️ 生成器是**这个 Call 的一个参数**（`sum` 是 func），
               * 所以 push 进 `args`，随后照常构造 Call。
               */
              const isGenerator = args.length === 0 && kwargs.length === 0
                && this.peek().type === 'name' && this.peek().value === 'for'
              if (isGenerator) {
                const clauses = this.parseCompClauses()
                args.push({ kind: 'GeneratorExpr', expr: arg, clauses, line: token.line })
                this.expectOp(')')
                break
              }
              args.push(arg)
            }
            if (this.matchOp(',')) continue
            this.expectOp(')')
            break
          }
        }
        node = { kind: 'Call', func: node, args, kwargs, line: token.line }
        continue
      }
      if (token.type === 'op' && token.value === '.') {
        this.pos += 1
        const nameToken = this.next()
        if (nameToken.type !== 'name') throw new PyError('`.` 后面必须是名字', token.line)
        node = { kind: 'Attr', object: node, name: nameToken.value, line: token.line }
        continue
      }
      if (token.type === 'op' && token.value === '[') {
        this.pos += 1
        const index = this.parseExpression()
        let slice: Node | undefined
        if (this.matchOp(':')) {
          const indexNode = index
          slice = this.parseExpression()
          node = { kind: 'Index', object: node, index: indexNode, slice, line: token.line }
          this.expectOp(']')
          continue
        }
        this.expectOp(']')
        node = { kind: 'Index', object: node, index, slice: undefined, line: token.line }
        continue
      }
      return node
    }
  }

  private parseAtom(): Node {
    const token = this.next()
    switch (token.type) {
      case 'number':
        return { kind: 'Const', value: Number(token.value), line: token.line }
      case 'string':
        return { kind: 'Const', value: token.value, line: token.line }
      case 'fstring':
        return { kind: 'FString', parts: this.parseFString(token), line: token.line }
      case 'name': {
        if (token.value === 'True') return { kind: 'Const', value: true, line: token.line }
        if (token.value === 'False') return { kind: 'Const', value: false, line: token.line }
        if (token.value === 'None') return { kind: 'Const', value: null, line: token.line }
        /*
         * lambda：`lambda x: x*2` / `lambda a, b=1: a+b`
         *
         * ⚠️ Python 的 lambda 体是**单个表达式**，不是语句块 ——
         * 所以这里复用 `parseExpression` 包成一条隐式 `return`。
         */
        if (token.value === 'lambda') {
          const params: Array<{ name: string, default: Node | undefined }> = []
          while (!(this.peek().type === 'op' && this.peek().value === ':')) {
            const paramToken = this.next()
            if (paramToken.type !== 'name') throw new PyError('lambda 的参数必须是名字', token.line)
            let defaultValue: Node | undefined
            if (this.matchOp('=')) defaultValue = this.parseExpression()
            params.push({ name: paramToken.value, default: defaultValue })
            if (!this.matchOp(',')) break
          }
          this.expectOp(':')
          const body = this.parseExpression()
          return { kind: 'Lambda', params, body, line: token.line }
        }
        if (KEYWORDS.has(token.value)) {
          throw new PyError(`\`${token.value}\` 不能出现在这里`, token.line)
        }
        return { kind: 'Name', name: token.value, line: token.line }
      }
      case 'op': {
        if (token.value === '(') {
          if (this.matchOp(')')) return { kind: 'Tuple', items: [], line: token.line }
          const first = this.parseExpression()
          if (this.matchOp(',')) {
            const items = [first]
            while (!this.matchOp(')')) {
              items.push(this.parseExpression())
              if (this.matchOp(')')) break
              this.expectOp(',')
            }
            return { kind: 'Tuple', items, line: token.line }
          }
          this.expectOp(')')
          return first
        }
        if (token.value === '[') {
          /*
           * 列表推导式：`[expr for target in iter if cond]`
           *
           * ⚠️ 先解析第一个表达式，再看下一个记号是不是 `for` ——
           * 不能一进门就按推导式解析：`[1, 2, 3]` 也是 `[` 开头。
           */
          if (this.matchOp(']')) return { kind: 'List', items: [], line: token.line }
          const first = this.parseExpression()
          if (this.peek().type === 'name' && this.peek().value === 'for') {
            const clauses = this.parseCompClauses()
            this.expectOp(']')
            return { kind: 'ListComp', expr: first, clauses, line: token.line }
          }
          const items: Node[] = [first]
          while (this.matchOp(',')) {
            if (this.matchOp(']')) return { kind: 'List', items, line: token.line }
            items.push(this.parseExpression())
          }
          this.expectOp(']')
          return { kind: 'List', items, line: token.line }
        }
        if (token.value === '{') {
          /*
           * `{` 开头有三种东西，**只能边解析边判断**：
           *
           * | 形态 | 判据 |
           * |---|---|
           * | 空 dict `{}` | 紧跟 `}` |
           * | dict / 集合字面量 | 第一项之后是 `:` ⇒ dict；是 `,`/`}` ⇒ 集合 |
           * | 推导式 | 第一项之后是 `for` |
           * | 字典解包 `{**a, ...}` | 第一项以 `**` 开头 |
           *
           * ⚠️ 一次性重写这段是因为：分开写四个分支会互相覆盖，
           * 而 `**` 解包最容易漏（模型常用 `{**a, "k": v}` 合并字典）。
           */
          if (this.matchOp('}')) return { kind: 'Dict', pairs: [], line: token.line }

          // 字典解包
          if (this.peek().type === 'op' && this.peek().value === '**') {
            const entries: Array<[Node, Node] | Node> = []
            for (;;) {
              if (this.peek().type === 'op' && this.peek().value === '**') {
                this.pos += 1
                entries.push(this.parseExpression())
              } else {
                const entryKey = this.parseExpression()
                this.expectOp(':')
                entries.push([entryKey, this.parseExpression()])
              }
              if (!this.matchOp(',')) break
              if (this.matchOp('}')) return { kind: 'DictUnpack', entries, line: token.line }
            }
            this.expectOp('}')
            return { kind: 'DictUnpack', entries, line: token.line }
          }

          const first = this.parseExpression()

          // dict 推导式 / 集合推导式
          if (this.peek().type === 'name' && this.peek().value === 'for') {
            const clauses = this.parseCompClauses()
            this.expectOp('}')
            return { kind: 'SetComp', expr: first, clauses, line: token.line }
          }

          // dict 字面量或 dict 推导式
          if (this.matchOp(':')) {
            const value = this.parseExpression()
            if (this.peek().type === 'name' && this.peek().value === 'for') {
              const clauses = this.parseCompClauses()
              this.expectOp('}')
              return { kind: 'DictComp', keyExpr: first, valueExpr: value, clauses, line: token.line }
            }
            const pairList: Array<[Node, Node]> = [[first, value]]
            while (this.matchOp(',')) {
              if (this.matchOp('}')) return { kind: 'Dict', pairs: pairList, line: token.line }
              // 混合形态：`{"a": 1, **b}`
              if (this.peek().type === 'op' && this.peek().value === '**') {
                const entries: Array<[Node, Node] | Node> = [...pairList]
                for (;;) {
                  if (this.peek().type === 'op' && this.peek().value === '**') {
                    this.pos += 1
                    entries.push(this.parseExpression())
                  } else {
                    const entryKey = this.parseExpression()
                    this.expectOp(':')
                    entries.push([entryKey, this.parseExpression()])
                  }
                  if (!this.matchOp(',')) break
                  if (this.matchOp('}')) return { kind: 'DictUnpack', entries, line: token.line }
                }
                this.expectOp('}')
                return { kind: 'DictUnpack', entries, line: token.line }
              }
              const nextKey = this.parseExpression()
              this.expectOp(':')
              pairList.push([nextKey, this.parseExpression()])
            }
            this.expectOp('}')
            return { kind: 'Dict', pairs: pairList, line: token.line }
          }

          // 没有 `:` ⇒ 集合
          const setItems: Node[] = [first]
          while (this.matchOp(',')) {
            if (this.matchOp('}')) return { kind: 'SetLiteral', items: setItems, line: token.line }
            setItems.push(this.parseExpression())
          }
          this.expectOp('}')
          return { kind: 'SetLiteral', items: setItems, line: token.line }
        }
        break
      }
      default:
        break
    }
    throw new PyError(`无法解析的记号 \`${token.value === '' ? token.type : token.value}\``, token.line)
  }

  /** 把 f-string 拆成「文本段」与「表达式段」。 */
  private parseFString(token: Token): Array<{ text: string } | { expr: Node, spec: string | undefined }> {
    const parts: Array<{ text: string } | { expr: Node, spec: string | undefined }> = []
    let buffer = ''
    let i = 0
    while (i < token.value.length) {
      if (token.value[i] === '{' && token.value[i + 1] !== '{') {
        if (buffer !== '') { parts.push({ text: buffer }); buffer = '' }
        let depth = 1
        let j = i + 1
        let exprText = ''
        /*
         * ⚠️ 遇到**顶层**的 `:` 就要停止收表达式 —— 后面的部分是格式说明符。
         *
         * 第一版把整段（含 `:.2f`）都当表达式，于是 tokenizer 在 `:` 处
         * 报错或被吞掉，格式说明符**静默丢失**：`f"{x:.2f}"` 输出完整位数。
         *
         * 但 `:` 在 dict 字面量（`{"a":1}`）与切片（`x[1:2]`）里也是合法字符，
         * 故要跟踪括号深度：只有深度为 0 时的 `:` 才是分隔符。
         */
        let spec = ''
        let conversion = ''
        let bracketDepth = 0
        let inSpec = false
        while (j < token.value.length) {
          const ch = token.value[j] as string
          if (inSpec) {
            if (ch === '}') { depth -= 1; if (depth === 0) break }
            spec += ch
            j += 1
            continue
          }
          if (ch === '(' || ch === '[' || ch === '{') bracketDepth += 1
          else if (ch === ')' || ch === ']') bracketDepth -= 1
          else if (ch === '}') { depth -= 1; if (depth === 0) break }
          else if (ch === ':' && bracketDepth === 0) { inSpec = true; j += 1; continue }
          else if (ch === '!' && bracketDepth === 0) {
            /*
             * 转换标志：`{x!r}` / `{x!s}`。吃掉 `!` 与紧跟的一个字母，
             * 记进 `spec` 的前缀（由 formatValue 处理）。
             * ⚠️ 不吃掉就会报「不认识的字符 `!`」（实测踩到）。
             */
            const flag = token.value[j + 1] ?? ''
            if (flag === 'r' || flag === 's' || flag === 'a') {
              conversion = flag
              j += 2
              continue
            }
          }
          exprText += ch
          j += 1
        }
        if (depth !== 0) throw new PyError('f-string 的 `{` 没有闭合', token.line)
        if (exprText.trim() === '') throw new PyError('f-string 里有一个空的 `{}`', token.line)
        // 递归解析表达式（tokenize 一个片段）
        const inner = tokenize(exprText)
        const parser = new Parser(inner)
        parser.skipNewlines()
        const expr = parser.parseExpression()
        const fullSpec = `${conversion}${spec}`
        parts.push({ expr, spec: fullSpec === '' ? undefined : fullSpec })
        i = j + 1
        continue
      }
      if (token.value[i] === '{' && token.value[i + 1] === '{') { buffer += '{'; i += 2; continue }
      if (token.value[i] === '}' && token.value[i + 1] === '}') { buffer += '}'; i += 2; continue }
      buffer += token.value[i]
      i += 1
    }
    if (buffer !== '') parts.push({ text: buffer })
    return parts
  }
}

// ─────────────────────────── 求值 ───────────────────────────

/** 控制流信号（用异常传递 break/continue/return，避免给每个节点加返回类型）。 */
class BreakSignal extends Error {}
class ContinueSignal extends Error {}
class ReturnSignal extends Error {
  readonly value: PyValue
  constructor(value: PyValue) { super('return'); this.value = value }
}

/** 函数值（用户定义的 def）。 */
class PyFunction {
  readonly name: string
  readonly params: Array<{ name: string, default: Node | undefined }>
  readonly body: Node[]
  readonly closure: Environment
  constructor(name: string, params: Array<{ name: string, default: Node | undefined }>, body: Node[], closure: Environment) {
    this.name = name
    this.params = params
    this.body = body
    this.closure = closure
  }
}

/** 内置函数值。 */
class PyBuiltin {
  readonly name: string
  readonly impl: (args: PyValue[], kwargs: Map<string, PyValue>, ctx: Interpreter) => PyValue
  constructor(name: string, impl: (args: PyValue[], kwargs: Map<string, PyValue>, ctx: Interpreter) => PyValue) {
    this.name = name
    this.impl = impl
  }
}

/** 作用域链。 */
class Environment {
  private readonly values = new Map<string, PyValue>()
  private readonly parent: Environment | undefined
  constructor(parent?: Environment) {
    this.parent = parent
  }

  get(name: string): PyValue {
    if (this.values.has(name)) return this.values.get(name) as PyValue
    if (this.parent !== undefined) return this.parent.get(name)
    throw new PyError(`未定义的变量 \`${name}\``)
  }

  has(name: string): boolean {
    return this.values.has(name) || (this.parent?.has(name) ?? false)
  }

  set(name: string, value: PyValue): void {
    this.values.set(name, value)
  }

  /** 赋值到**已存在**的作用域（否则在当层新建）。 */
  assign(name: string, value: PyValue): void {
    if (this.values.has(name)) { this.values.set(name, value); return }
    if (this.parent !== undefined && this.parent.has(name)) { this.parent.assign(name, value); return }
    this.values.set(name, value)
  }
}

/**
 * 按格式说明符输出一个值（f-string 的 `{x:...}` 部分）。
 *
 * ⚠️ 只支持**少数几种**真实高频用法，其余原样输出 `str(value)` ——
 * 不做「尽力猜」：猜错的格式比不格式化更糟（用户会以为数字算错了）。
 */
function formatValue(value: PyValue, spec: string): string {
  const raw = spec.trim()
  if (raw === '') return pyStr(value)

  /*
   * 转换标志：`!r`（repr）/ `!s`（str）。吃掉前缀后再看剩下的格式说明符。
   */
  let rest = raw
  if (rest.startsWith('!r')) return pyRepr(value)
  if (rest.startsWith('!s')) return pyStr(value)
  if (rest.startsWith('!a')) return pyRepr(value)

  // 科学计数法：`.2e` / `e`
  const scientific = /^(?:\.(\d+))?e$/.exec(rest)
  if (scientific !== null) {
    const number = typeof value === 'number' ? value : Number(pyStr(value))
    if (!Number.isFinite(number)) return pyStr(value)
    return number.toExponential(scientific[1] === undefined ? undefined : Number(scientific[1]))
  }

  // 百分比
  if (rest.endsWith('%')) {
    const number = typeof value === 'number' ? value * 100 : Number(pyStr(value))
    const precision = /\.(\d+)%$/.exec(rest)
    return `${precision === null ? String(number) : number.toFixed(Number(precision[1]))}%`
  }

  // 对齐：`>10` / `<10` / `^10`，可带填充字符（`0>5`、`*>5`）
  const align = /^(.?)([<>^])(\d+)$/.exec(rest)
  if (align !== null) {
    const fill = align[1] === '' ? ' ' : (align[1] as string)
    const direction = align[2] as string
    const width = Number(align[3])
    const body = pyStr(value)
    if (body.length >= width) return body
    const pad = fill.repeat(width - body.length)
    if (direction === '>') return pad + body
    if (direction === '<') return body + pad
    const half = Math.floor(pad.length / 2)
    return pad.slice(0, half) + body + pad.slice(half)
  }

  // 小数位：`.2f`
  const fixed = /^\.(\d+)f$/.exec(rest)
  if (fixed !== null) {
    const number = typeof value === 'number' ? value : Number(pyStr(value))
    if (!Number.isFinite(number)) return pyStr(value)
    return number.toFixed(Number(fixed[1]))
  }

  // 千分位：`,`
  if (rest === ',') {
    const number = typeof value === 'number' ? value : Number(pyStr(value))
    if (!Number.isFinite(number)) return pyStr(value)
    return number.toLocaleString('en-US')
  }

  // 整数显示：`d`
  if (rest === 'd') {
    const number = typeof value === 'number' ? Math.trunc(value) : Number(pyStr(value))
    return Number.isFinite(number) ? String(number) : pyStr(value)
  }

  return pyStr(value)
}

/** 把值转成 Python 的 `str()` 形式。 */
export function pyStr(value: PyValue): string {
  if (value === null) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return String(value)
    return String(value)
  }
  if (value instanceof PyTuple) return `(${value.map((item) => pyRepr(item)).join(', ')})`
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  // 错误对象 ⇒ 消息文本（`print(e)` 最自然的期望，而不是内部结构）
  if (value instanceof PyErrorValue) return value.error.message
  // 类型对象 ⇒ 类型名（`str(type(x))` 与 `type(x) == 'int'` 都靠这个）
  if (value instanceof PyTypeValue) return value.name
  /*
   * ⚠️ dict **必须把内部键还原成真实值**（`keyToValue`），不能直接打印
   * `entries` 的键 —— 那是 `s:a` / `n:1` 这种内部编码。
   *
   * 真实的 bug（2026-12-11 自测发现）：`print({"a":1})` 输出
   * `{'s:a': 1}`。内部编码泄漏到用户界面，看起来像数据被改了。
   */
  if (value.isSet) {
    const items = [...value.entries.keys()].map((key) => pyRepr(decodeDictKey(key)))
    return `{${items.join(', ')}}`
  }
  const parts = [...value.entries.entries()].map(([key, item]) => {
    const realKey = decodeDictKey(key)
    return `${pyRepr(realKey)}: ${pyRepr(item)}`
  })
  return `{${parts.join(', ')}}`
}

/**
 * 把内部 dict 键还原成原值。
 *
 * ⚠️ 抽成独立函数：`pyStr`、`keys()`、`items()`、`list(dict)` 都要用它。
 * 三处各写一遍就会出现「有的地方还原了、有地方没还原」这种半修状态。
 */
function decodeDictKey(key: string): PyValue {
  const prefix = key.slice(0, 2)
  const rest = key.slice(2)
  if (prefix === 's:') return rest
  if (prefix === 'n:') return Number(rest)
  if (prefix === 'b:') return rest === 'true'
  // 元组键：与 dictKey 对称地递归还原
  if (prefix === 't:') {
    try {
      const parts = JSON.parse(rest) as string[]
      return parts.map((part) => decodeDictKey(part))
    } catch {
      return null
    }
  }
  return null
}

/** 把值转成 Python 的 `repr()` 形式。 */
function pyRepr(value: PyValue): string {
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  return pyStr(value)
}

/** 真值判断（与 Python 一致：空容器/空串/0/None 为假）。 */
function truthy(value: PyValue): boolean {
  if (value === null || value === false) return false
  if (value === true) return true
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (value instanceof PyDict) return value.entries.size > 0
  // 错误 / 类型对象恒为真（与 Python 一致：任何实例都是真值）
  return true
}

/** 解释器主体。 */
export class Interpreter {
  private steps = 0
  private depth = 0
  readonly output: string[] = []
  private outputChars = 0

  run(program: Node[]): void {
    const global = new Environment()
    this.installBuiltins(global)
    for (const statement of program) this.execute(statement, global)
  }

  private tick(line: number): void {
    this.steps += 1
    if (this.steps > MAX_STEPS) {
      throw new PyError(`执行步数超过上限 ${MAX_STEPS}（可能是死循环）`, line)
    }
  }

  private write(text: string): void {
    this.outputChars += text.length
    if (this.outputChars > MAX_OUTPUT_CHARS) {
      throw new PyError(`输出超过 ${MAX_OUTPUT_CHARS} 字符上限`)
    }
    this.output.push(text)
  }

  // ── 语句 ──

  private execute(node: Node, env: Environment): void {
    this.tick(node.line)
    switch (node.kind) {
      case 'Expr':
        this.evaluate(node.value, env)
        return
      case 'Assign': {
        const value = this.evaluate(node.value, env)
        const target = node.op === '=' ? value : this.applyBinary(node.op.slice(0, -1), this.readTarget(node.target, env), value, node.line)
        this.writeTarget(node.target, target, env)
        return
      }
      case 'If': {
        for (const branch of node.branches) {
          if (branch.test === undefined || truthy(this.evaluate(branch.test, env))) {
            for (const statement of branch.body) this.execute(statement, env)
            return
          }
        }
        return
      }
      case 'While': {
        for (;;) {
          this.tick(node.line)
          if (!truthy(this.evaluate(node.test, env))) break
          try {
            for (const statement of node.body) this.execute(statement, env)
          } catch (error) {
            // ⚠️ `break` 会**跳过** else 分支（Python 语义）
            if (error instanceof BreakSignal) return
            if (error instanceof ContinueSignal) continue
            throw error
          }
        }
        // 循环自然结束（条件变假）才执行 else
        if (node.orElse !== undefined) {
          for (const statement of node.orElse) this.execute(statement, env)
        }
        return
      }
      case 'For': {
        const iterable = this.evaluate(node.iter, env)
        /*
         * 循环变量可能是元组（`for a, b in pairs:`）—— 那就逐个解包。
         * ⚠️ 元素数量对不上时要报错，**不能静默把 undefined 塞进去**：
         * 那会让 `a` 变成 `None`，用户看到的结果是「莫名其妙的 None」。
         */
        const targets = node.name.kind === 'Tuple' ? node.name.items : [node.name]
        let broke = false
        for (const item of this.iterate(iterable, node.line)) {
          this.tick(node.line)
          if (targets.length === 1) {
            this.writeTarget(targets[0] as Node, item, env)
          } else {
            if (!Array.isArray(item) || item.length !== targets.length) {
              throw new PyError(
                `for 的解包需要 ${targets.length} 个值，实际拿到 ${Array.isArray(item) ? item.length : 1} 个`,
                node.line,
              )
            }
            targets.forEach((target, index) => this.writeTarget(target, item[index] as PyValue, env))
          }
          try {
            for (const statement of node.body) this.execute(statement, env)
          } catch (error) {
            if (error instanceof BreakSignal) { broke = true; break }
            if (error instanceof ContinueSignal) continue
            throw error
          }
        }
        // Python 语义：只有「没被 break」时 else 才执行
        if (!broke && node.orElse !== undefined) {
          for (const statement of node.orElse) this.execute(statement, env)
        }
        return
      }
      case 'Def':
        env.set(node.name, new PyFunction(node.name, node.params, node.body, env) as unknown as PyValue)
        return
      case 'Return':
        throw new ReturnSignal(node.value === undefined ? null : this.evaluate(node.value, env))
      case 'Break':
        throw new BreakSignal()
      case 'Continue':
        throw new ContinueSignal()
      case 'Pass':
        return
      case 'Try': {
        /*
         * ⚠️ 只捕获 `PyError`（运行期错误）。控制流信号
         * （Break/Continue/Return）**必须**继续往上抛 —— 被 `except`
         * 吞掉的 `break` 会静默失效，症状是「循环不退出」而不是报错。
         *
         * `else` 子句只在**没有异常**时执行；`finally` 无条件执行。
         */
        let raised: PyError | undefined
        try {
          for (const statement of node.body) this.execute(statement, env)
        } catch (error) {
          if (error instanceof PyError) raised = error
          else { if (node.finalizer !== undefined) { for (const s of node.finalizer) this.execute(s, env) } throw error }
        }
        if (raised === undefined) {
          if (node.orElse !== undefined) {
            for (const statement of node.orElse) this.execute(statement, env)
          }
        } else if (node.handler !== undefined) {
          // `except ... as e` 的 `e` 绑定成**错误对象**。
          //
          // ⚠️ 用专门的 `PyErrorValue` 而不是 PyDict：
          // 模型几乎总会写 `print("err:", e)` 或 `str(e)`，期望得到**消息文本**；
          // 若 `e` 是 dict，输出就变成 `{'message': ..., '__class__': ...}`——
          // 用户看到的是内部结构而不是错误原因（实测踩到）。
          // 同时要支持 `e.message`、`type(e).__name__`。
          const handlerEnv = node.errorName === undefined ? env : new Environment(env)
          if (node.errorName !== undefined) {
            handlerEnv.set(node.errorName, new PyErrorValue(raised) as unknown as PyValue)
          }
          for (const statement of node.handler) this.execute(statement, handlerEnv)
        } else {
          if (node.finalizer !== undefined) { for (const s of node.finalizer) this.execute(s, env) }
          throw raised
        }
        if (node.finalizer !== undefined) {
          for (const statement of node.finalizer) this.execute(statement, env)
        }
        return
      }
      case 'Raise':
        throw new PyError(`raise ${pyStr(this.evaluate(node.value, env))}`, node.line)
      default:
        throw new PyError(`不支持的语句 ${node.kind}`, node.line)
    }
  }

  /** 把可迭代对象转成数组。 */
  private iterate(value: PyValue, line: number): PyValue[] {
    if (Array.isArray(value)) return value
    if (typeof value === 'string') return [...value]
    if (value instanceof PyDict) return [...value.entries.keys()] as PyValue[]
    throw new PyError(`\`${pyStr(value)}\` 不可迭代`, line)
  }

  private readTarget(target: Node, env: Environment): PyValue {
    if (target.kind === 'Name') return env.get(target.name)
    if (target.kind === 'Index') return this.evaluate({ kind: 'Index', object: target.object, index: target.index, slice: target.slice, line: target.line }, env)
    return this.evaluate(target, env)
  }

  private writeTarget(target: Node, value: PyValue, env: Environment): void {
    if (target.kind === 'Name') { env.assign(target.name, value); return }
    /*
     * 多目标解包：`a, b = f()` / `a, b = 1, 2`。
     *
     * ⚠️ 数量不匹配必须**报错**，不能把多余的目标塞 `None` ——
     * 那会让用户拿到一个「看起来成功、值是 None」的结果，
     * 比直接报错更难排查。
     */
    if (target.kind === 'Tuple') {
      const targets = target.items
      if (!Array.isArray(value) || value.length !== targets.length) {
        throw new PyError(
          `解包需要 ${targets.length} 个值，实际拿到 ${Array.isArray(value) ? value.length : 1} 个`,
          target.line,
        )
      }
      targets.forEach((item, index) => this.writeTarget(item, value[index] as PyValue, env))
      return
    }
    if (target.kind === 'Index' && target.slice === undefined) {
      const container = this.evaluate(target.object, env)
      const index = this.evaluate(target.index, env)
      if (Array.isArray(container)) {
        const i = this.toIndex(index, container.length, target.line)
        container[i] = value
        return
      }
      if (container instanceof PyDict) {
        container.entries.set(this.dictKey(index), value)
        return
      }
      throw new PyError('只有 list 与 dict 支持按下标赋值', target.line)
    }
    throw new PyError('不支持的赋值目标', target.line)
  }

  // ── 表达式 ──

  private evaluate(node: Node, env: Environment): PyValue {
    this.tick(node.line)
    switch (node.kind) {
      case 'Const':
        return node.value
      case 'Name': {
        const value = env.get(node.name)
        return value
      }
      case 'List':
        return node.items.map((item) => this.evaluate(item, env))
      case 'Tuple': {
        const values = node.items.map((item) => this.evaluate(item, env))
        // ⚠️ 用 PyTuple 而不是普通数组：显示形态要与 Python 一致
        const tuple = new PyTuple()
        tuple.push(...values)
        return tuple
      }
      case 'Dict': {
        const dict = new PyDict()
        for (const [key, valueNode] of node.pairs) {
          dict.entries.set(this.dictKey(this.evaluate(key, env)), this.evaluate(valueNode, env))
        }
        return dict
      }
      case 'FString': {
        let text = ''
        for (const part of node.parts) {
          if ('text' in part) { text += part.text; continue }
          const value = this.evaluate(part.expr, env)
          /*
           * 格式说明符：`{x:.2f}` / `{x:>5}`。
           *
           * ⚠️ 第一版把 `:.2f` 整段当成表达式的一部分喂给了 `eval` 之外的
           * 解析器，结果是「`:.2f` 被丢弃、按默认格式输出」——
           * 用户看到 `3.14159` 而不是 `3.14`，而**没有报错**。
           *
           * 支持的子集（覆盖绝大多数真实用法）：
           * - `.Nf`：固定小数位
           * - `>N` / `<N` / `^N`：右/左/居中对齐，可配填充字符
           * - `,`：千分位
           * - `%`：乘 100 加百分号
           */
          const spec = part.spec
          text += spec === undefined ? pyStr(value) : formatValue(value, spec)
        }
        return text
      }
      case 'Unary': {
        const operand = this.evaluate(node.operand, env)
        if (node.op === 'not') return !truthy(operand)
        if (node.op === '-') {
          if (typeof operand !== 'number') throw new PyError(`不能对 \`${pyStr(operand)}\` 取负`, node.line)
          return -operand
        }
        if (node.op === '+') {
          if (typeof operand !== 'number') throw new PyError(`一元 + 只支持数字`, node.line)
          return operand
        }
        throw new PyError(`未知一元运算符 ${node.op}`, node.line)
      }
      case 'BoolOp': {
        const left = this.evaluate(node.left, env)
        if (node.op === 'and') return truthy(left) ? this.evaluate(node.right, env) : left
        return truthy(left) ? left : this.evaluate(node.right, env)
      }
      case 'BinOp':
        return this.applyBinary(node.op, this.evaluate(node.left, env), this.evaluate(node.right, env), node.line)
      case 'Compare': {
        const left = this.evaluate(node.left, env)
        const right = this.evaluate(node.right, env)
        return this.compare(node.op, left, right, node.line)
      }
      /*
       * 链式比较：`1 < x < 10` 等价于 `1<x and x<10`，
       * 且**每个操作数只求值一次**（Python 的语义；重复求值会有副作用差异）。
       */
      case 'ChainedCompare': {
        const values = node.operands.map((operand) => this.evaluate(operand, env))
        for (let index = 0; index < node.ops.length; index += 1) {
          const left = values[index] as PyValue
          const right = values[index + 1] as PyValue
          if (this.compare(node.ops[index] as string, left, right, node.line) === false) return false
        }
        return true
      }
      case 'IfExp':
        return truthy(this.evaluate(node.test, env))
          ? this.evaluate(node.ifTrue, env)
          : this.evaluate(node.ifFalse, env)
      case 'Lambda':
        return new PyFunction('<lambda>', node.params, [{ kind: 'Return', value: node.body, line: node.line }], env) as unknown as PyValue
      case 'ListComp':
      case 'DictComp':
      case 'SetComp':
      case 'GeneratorExpr': {
        const out: PyValue[] = []
        const dict = node.kind === 'DictComp' ? new PyDict() : undefined
        /*
         * 多层推导式用**递归**展开：每层一个 `for`，内层在上一层的作用域里跑。
         * ⚠️ 每层都要建一个子环境 —— 共用同一个会让不同层的同名变量互相覆盖
         * （`[(x,y) for x in A for y in B]` 里两个 `x`/`y` 会串）。
         */
        const runClauses = (level: number, scope: Environment): void => {
          if (level >= node.clauses.length) {
            if (node.kind === 'DictComp') {
              dict?.entries.set(this.dictKey(this.evaluate(node.keyExpr, scope)), this.evaluate(node.valueExpr, scope))
              return
            }
            out.push(this.evaluate(node.expr, scope))
            if (out.length > MAX_LIST_ITEMS) throw new PyError('推导式结果过长', node.line)
            return
          }
          const clause = node.clauses[level] as CompClause
          const inner = new Environment(scope)
          for (const item of this.iterate(this.evaluate(clause.iter, scope), node.line)) {
            this.tick(node.line)
            this.writeTarget(clause.target, item, inner)
            if (clause.condition !== undefined && !truthy(this.evaluate(clause.condition, inner))) continue
            runClauses(level + 1, inner)
          }
        }
        runClauses(0, env)
        if (dict !== undefined) return dict
        if (node.kind === 'SetComp') {
          // 集合：用 dict 的去重能力实现（值固定为 null）
          const set = new PyDict(true)
          for (const item of out) set.entries.set(this.dictKey(item), null)
          return set
        }
        return out
      }
      case 'DictUnpack': {
        /*
         * `{**a, "k": v}`：先用 a 的键值铺底，再逐项覆盖（与 Python 一致：
         * **后面的覆盖前面的**）。
         */
        const dict = new PyDict()
        for (const entry of node.entries) {
          if (Array.isArray(entry)) {
            const [keyNode, valueNode] = entry
            dict.entries.set(this.dictKey(this.evaluate(keyNode, env)), this.evaluate(valueNode, env))
            continue
          }
          const source = this.evaluate(entry, env)
          if (!(source instanceof PyDict)) {
            throw new PyError('`**` 后面必须是 dict', node.line)
          }
          for (const [key, item] of source.entries) dict.entries.set(key, item)
        }
        return dict
      }
      case 'SetLiteral': {
        const set = new PyDict(true)
        for (const itemNode of node.items) {
          set.entries.set(this.dictKey(this.evaluate(itemNode, env)), null)
        }
        return set
      }
      case 'Call':
        return this.callFunction(node, env)
      case 'Attr':
        return this.getMember(this.evaluate(node.object, env), node.name, node.line)
      case 'Index': {
        const container = this.evaluate(node.object, env)
        if (node.slice !== undefined) {
          const start = node.index.kind === 'Const' && node.index.value === null ? 0 : Number(this.evaluate(node.index, env))
          const end = node.slice.kind === 'Const' && node.slice.value === null
            ? undefined
            : Number(this.evaluate(node.slice, env))
          return this.sliceValue(container, start, end, node.line)
        }
        const index = this.evaluate(node.index, env)
        return this.indexValue(container, index, node.line)
      }
      default:
        throw new PyError(`不支持的表达式 ${node.kind}`, node.line)
    }
  }

  private dictKey(value: PyValue): string {
    if (typeof value === 'string') return `s:${value}`
    if (typeof value === 'number') return `n:${value}`
    if (typeof value === 'boolean') return `b:${value}`
    if (value === null) return 'none'
    /*
     * 🔴 **元组作键**（`memo[(i, w)] = best`）。
     *
     * 这是动态规划「记忆化」的标准写法，模型写背包 / LCS 必用。
     * 第一版只允许标量键 ⇒ 报「dict 的键只能是字符串、数字、布尔或 None」，
     * 而那条代码完全正确（Python 里元组可哈希）。
     *
     * ⚠️ 编码必须**递归且无歧义**：直接 join(',') 会让 `(1,23)` 与 `(12,3)`
     * 撞成同一个键 —— 哈希拼接的经典陷阱。用 JSON 化的子键数组则安全。
     */
    if (Array.isArray(value)) return `t:${JSON.stringify(value.map((item) => this.dictKey(item)))}`
    throw new PyError('dict 的键只能是字符串、数字、布尔、None 或元组')
  }

  private toIndex(value: PyValue, length: number, line: number): number {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new PyError('下标必须是整数', line)
    }
    return value < 0 ? length + value : value
  }

  private indexValue(container: PyValue, index: PyValue, line: number): PyValue {
    if (typeof container === 'string') {
      const chars = [...container]
      const i = this.toIndex(index, chars.length, line)
      const ch = chars[i]
      if (ch === undefined) throw new PyError('字符串下标越界', line)
      return ch
    }
    if (Array.isArray(container)) {
      const i = this.toIndex(index, container.length, line)
      const item = container[i]
      if (item === undefined) throw new PyError('list 下标越界', line)
      return item
    }
    if (container instanceof PyDict) {
      const key = this.dictKey(index)
      const value = container.entries.get(key)
      if (value === undefined) throw new PyError(`dict 里没有键 ${pyRepr(index)}`, line)
      return value
    }
    throw new PyError(`\`${pyStr(container)}\` 不支持下标访问`, line)
  }

  private sliceValue(container: PyValue, start: number, end: number | undefined, line: number): PyValue {
    if (typeof container === 'string') return [...container].slice(start, end).join('')
    if (Array.isArray(container)) return container.slice(start, end)
    throw new PyError('只有字符串与 list 支持切片', line)
  }

  private applyBinary(op: string, left: PyValue, right: PyValue, line: number): PyValue {
    // 字符串拼接 / 重复
    if (op === '+') {
      if (typeof left === 'string' && typeof right === 'string') {
        if (left.length + right.length > MAX_STRING_CHARS) throw new PyError('字符串过长', line)
        return left + right
      }
      if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right]
    }
    if (op === '*') {
      if (typeof left === 'string' && typeof right === 'number') return left.repeat(Math.max(0, Math.floor(right)))
      if (typeof left === 'number' && typeof right === 'string') return right.repeat(Math.max(0, Math.floor(left)))
      if (Array.isArray(left) && typeof right === 'number') {
        const out: PyValue[] = []
        for (let k = 0; k < Math.max(0, Math.floor(right)); k += 1) out.push(...left)
        if (out.length > MAX_LIST_ITEMS) throw new PyError('list 过长', line)
        return out
      }
    }
    if (typeof left !== 'number' || typeof right !== 'number') {
      if (op === '%' && typeof left === 'string') {
        // 极简的 % 格式化：只支持 %s / %d
        let index = 0
        const values = Array.isArray(right) ? right : [right]
        return left.replace(/%[sd]/g, () => {
          const value = values[index]
          index += 1
          return value === undefined ? '' : pyStr(value)
        })
      }
      throw new PyError(`\`${pyStr(left)}\` 与 \`${pyStr(right)}\` 不支持运算符 \`${op}\``, line)
    }
    switch (op) {
      case '+': return left + right
      case '-': return left - right
      case '*': return left * right
      case '/':
        if (right === 0) throw new PyError('除以零', line)
        return left / right
      case '//':
        if (right === 0) throw new PyError('除以零', line)
        return Math.floor(left / right)
      case '%':
        if (right === 0) throw new PyError('取模零', line)
        return ((left % right) + right) % right
      case '**': {
        const result = left ** right
        if (!Number.isFinite(result)) throw new PyError('结果不是有限数', line)
        return result
      }
      default:
        throw new PyError(`未知运算符 \`${op}\``, line)
    }
  }

  private compare(op: string, left: PyValue, right: PyValue, line: number): boolean {
    switch (op) {
      case '==': return this.deepEqual(left, right)
      case '!=': return !this.deepEqual(left, right)
      case 'in': return this.contains(right, left, line)
      case 'not in': return !this.contains(right, left, line)
      default: break
    }
    /*
     * 🔴 **列表 / 元组的字典序比较**（`[v, items] > best`）。
     *
     * 「在若干候选里取最优」的标准写法，模型写 DP / 贪心必用：
     *
     * ```python
     * if [value, chosen] > [best_value, best_chosen]: ...
     * ```
     *
     * 第一版只允许数字与字符串 ⇒ 报「`[0, []]` 与 `[0, []]` 不能比较大小」。
     *
     * ⚠️ 语义：先比前 k 个元素；都相等时**短的更小**（`[1,2] < [1,2,3]`）。
     */
    if (Array.isArray(left) && Array.isArray(right)) {
      const order = this.compareSequences(left, right)
      switch (op) {
        case '<': return order < 0
        case '>': return order > 0
        case '<=': return order <= 0
        case '>=': return order >= 0
        default: throw new PyError(`未知比较运算符 \`${op}\``, line)
      }
    }
    const bothNumbers = typeof left === 'number' && typeof right === 'number'
    const bothStrings = typeof left === 'string' && typeof right === 'string'
    if (!bothNumbers && !bothStrings) {
      throw new PyError(`\`${pyStr(left)}\` 与 \`${pyStr(right)}\` 不能比较大小`, line)
    }
    switch (op) {
      case '<': return left < right
      case '>': return left > right
      case '<=': return left <= right
      case '>=': return left >= right
      default: throw new PyError(`未知比较运算符 \`${op}\``, line)
    }
  }

  /**
   * 序列的字典序比较：负数 / 0 / 正数。
   *
   * 逐项比较，某项不等即以此为准；全都相等时短的更小。
   * ⚠️ 递归调用 compare 复用同一套规则，因此嵌套列表（`[[1],[2]]`）也对。
   */
  private compareSequences(left: PyValue[], right: PyValue[]): number {
    const shared = Math.min(left.length, right.length)
    for (let index = 0; index < shared; index += 1) {
      const a = left[index] as PyValue
      const b = right[index] as PyValue
      if (this.deepEqual(a, b)) continue
      if (this.compare('<', a, b, 0)) return -1
      if (this.compare('>', a, b, 0)) return 1
      // 混合类型（int 与 str）：按字符串兜个稳定顺序，而不是抛错
      return pyStr(a) < pyStr(b) ? -1 : 1
    }
    return left.length - right.length
  }

  private deepEqual(left: PyValue, right: PyValue): boolean {
    if (left === right) return true
    /*
     * 类型对象与字符串比较：`type(x) == 'int'`。
     * ⚠️ 真实写法里两种都存在（有人写 `== int`，有人写 `== 'int'`），
     * 这里都按「类型名相等」处理。
     */
    if (left instanceof PyTypeValue) {
      if (right instanceof PyTypeValue) return left.name === right.name
      if (typeof right === 'string') return left.name === right
      return false
    }
    if (right instanceof PyTypeValue) return this.deepEqual(right, left)
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) return false
      return left.every((item, i) => this.deepEqual(item, right[i] as PyValue))
    }
    if (left instanceof PyDict && right instanceof PyDict) {
      if (left.entries.size !== right.entries.size) return false
      for (const [key, value] of left.entries) {
        const other = right.entries.get(key)
        if (other === undefined || !this.deepEqual(value, other)) return false
      }
      return true
    }
    return false
  }

  private contains(container: PyValue, needle: PyValue, line: number): boolean {
    if (typeof container === 'string') return container.includes(pyStr(needle))
    if (Array.isArray(container)) return container.some((item) => this.deepEqual(item, needle))
    if (container instanceof PyDict) return container.entries.has(this.dictKey(needle))
    throw new PyError('`in` 只支持字符串、list 与 dict', line)
  }

  private callFunction(node: Extract<Node, { kind: 'Call' }>, env: Environment): PyValue {
    const callee = this.evaluate(node.func, env)
    const args = node.args.map((arg) => this.evaluate(arg, env))
    const kwargs = new Map<string, PyValue>()
    for (const [key, valueNode] of node.kwargs) kwargs.set(key, this.evaluate(valueNode, env))

    if (callee instanceof PyBuiltin) return callee.impl(args, kwargs, this)
    if (callee instanceof PyFunction) {
      if (this.depth >= MAX_CALL_DEPTH) {
        throw new PyError(`函数调用嵌套超过 ${MAX_CALL_DEPTH} 层（可能是无限递归）`, node.line)
      }
      const local = new Environment(callee.closure)
      // 绑定参数（位置参数 + 关键字参数 + 默认值）
      for (let i = 0; i < callee.params.length; i += 1) {
        const param = callee.params[i] as { name: string, default: Node | undefined }
        if (i < args.length) local.set(param.name, args[i] as PyValue)
        else if (kwargs.has(param.name)) local.set(param.name, kwargs.get(param.name) as PyValue)
        else if (param.default !== undefined) local.set(param.name, this.evaluate(param.default, callee.closure))
        else throw new PyError(`调用 \`${callee.name}\` 缺少参数 \`${param.name}\``, node.line)
      }
      this.depth += 1
      try {
        for (const statement of callee.body) this.execute(statement, local)
      } catch (error) {
        if (error instanceof ReturnSignal) return error.value
        throw error
      } finally {
        this.depth -= 1
      }
      return null
    }
    throw new PyError('只能调用函数', node.line)
  }

  /**
   * 取属性 / 方法。
   *
   * ⚠️ **只查显式白名单**，绝不做动态属性查找 —— 那会让
   * `().__class__.__bases__` 这类经典逃逸路径重现。
   */
  private getMember(target: PyValue, name: string, line: number): PyValue {
    // 类型对象：只暴露 `__name__`
    if (target instanceof PyTypeValue) {
      if (name === '__name__') return target.name
      throw new PyError(`类型对象没有属性 \`${name}\``, line)
    }
    // 错误对象的只读属性（`e.message` / `e.__class__`）
    if (target instanceof PyErrorValue) {
      if (name === 'message' || name === 'args') return target.error.message
      if (name === '__class__') return target.error.name
      throw new PyError(`错误对象没有属性 \`${name}\``, line)
    }
    if (typeof target === 'string') {
      const methods: Record<string, PyValue> = {
        upper: this.builtinMethod((args) => this.checkArity(name, args, 0, 0) ?? target.toUpperCase()),
        lower: this.builtinMethod(() => target.toLowerCase()),
        strip: this.builtinMethod(() => target.trim()),
        title: this.builtinMethod(() => target.replace(/\w\S*/g, (w) => w[0]?.toUpperCase() + w.slice(1).toLowerCase())),
        split: this.builtinMethod((args) => {
          const sep = args[0]
          if (sep === undefined) return target.split(/\s+/).filter((part) => part !== '')
          return target.split(pyStr(sep))
        }),
        join: this.builtinMethod((args) => {
          const items = args[0]
          if (!Array.isArray(items)) throw new PyError('join 需要 list', line)
          return items.map((item) => pyStr(item)).join(target)
        }),
        replace: this.builtinMethod((args) => {
          const from = args[0] === undefined ? '' : pyStr(args[0])
          const to = args[1] === undefined ? '' : pyStr(args[1])
          return target.split(from).join(to)
        }),
        startswith: this.builtinMethod((args) => target.startsWith(pyStr(args[0] ?? ''))),
        endswith: this.builtinMethod((args) => target.endsWith(pyStr(args[0] ?? ''))),
        find: this.builtinMethod((args) => target.indexOf(pyStr(args[0] ?? ''))),
        count: this.builtinMethod((args) => {
          const needle = pyStr(args[0] ?? '')
          return needle === '' ? 0 : target.split(needle).length - 1
        }),
        format: this.builtinMethod((args) => {
          let index = 0
          return target.replace(/\{(\d*)\}/g, (_m, digits: string) => {
            const position = digits === '' ? index++ : Number(digits)
            return pyStr(args[position] ?? '')
          })
        }),
        isnumeric: this.builtinMethod(() => /^-?\d+(\.\d+)?$/.test(target)),
        isalpha: this.builtinMethod(() => /^[A-Za-z\u4e00-\u9fa5]+$/.test(target)),
      }
      const found = methods[name]
      if (found !== undefined) return found
      throw new PyError(`字符串没有方法 \`${name}\``, line)
    }

    if (Array.isArray(target)) {
      const methods: Record<string, PyValue> = {
        append: this.builtinMethod((args) => {
          if (target.length >= MAX_LIST_ITEMS) throw new PyError('list 已达上限', line)
          target.push(args[0] ?? null)
          return null
        }),
        extend: this.builtinMethod((args) => {
          const items = args[0]
          if (!Array.isArray(items)) throw new PyError('extend 需要 list', line)
          target.push(...items)
          if (target.length > MAX_LIST_ITEMS) throw new PyError('list 已达上限', line)
          return null
        }),
        pop: this.builtinMethod(() => {
          const value = target.pop()
          if (value === undefined) throw new PyError('pop 时 list 为空', line)
          return value
        }),
        sort: this.builtinMethod(() => {
          target.sort((a, b) => (pyStr(a) < pyStr(b) ? -1 : pyStr(a) > pyStr(b) ? 1 : 0))
          return null
        }),
        reverse: this.builtinMethod(() => { target.reverse(); return null }),
        index: this.builtinMethod((args) => {
          const needle = args[0] ?? null
          const found = target.findIndex((item) => this.deepEqual(item, needle))
          if (found < 0) throw new PyError('值不在 list 里', line)
          return found
        }),
        count: this.builtinMethod((args) => target.filter((item) => this.deepEqual(item, args[0] ?? null)).length),
        clear: this.builtinMethod(() => { target.length = 0; return null }),
        copy: this.builtinMethod(() => [...target]),
        insert: this.builtinMethod((args) => {
          const at = Number(args[0] ?? 0)
          target.splice(at < 0 ? target.length + at : at, 0, args[1] ?? null)
          return null
        }),
      }
      const found = methods[name]
      if (found !== undefined) return found
      throw new PyError(`list 没有方法 \`${name}\``, line)
    }

    if (target instanceof PyDict) {
      const methods: Record<string, PyValue> = {
        keys: this.builtinMethod(() => [...target.entries.keys()].map((key) => decodeDictKey(key))),
        values: this.builtinMethod(() => [...target.entries.values()]),
        items: this.builtinMethod(() => [...target.entries.entries()].map(([key, value]) => [decodeDictKey(key), value] as PyValue)),
        get: this.builtinMethod((args) => {
          const key = this.dictKey(args[0] ?? null)
          const found = target.entries.get(key)
          return found === undefined ? (args[1] ?? null) : found
        }),
        pop: this.builtinMethod((args) => {
          const key = this.dictKey(args[0] ?? null)
          const found = target.entries.get(key)
          if (found === undefined) return args[1] ?? null
          target.entries.delete(key)
          return found
        }),
        update: this.builtinMethod((args) => {
          const other = args[0]
          if (!(other instanceof PyDict)) throw new PyError('update 需要 dict', line)
          for (const [key, value] of other.entries) target.entries.set(key, value)
          return null
        }),
        setdefault: this.builtinMethod((args) => {
          const key = this.dictKey(args[0] ?? null)
          const found = target.entries.get(key)
          if (found !== undefined) return found
          const fallback = args[1] ?? null
          target.entries.set(key, fallback)
          return fallback
        }),
        clear: this.builtinMethod(() => { target.entries.clear(); return null }),
        copy: this.builtinMethod(() => {
          const dict = new PyDict()
          for (const [key, value] of target.entries) dict.entries.set(key, value)
          return dict
        }),
      }
      const found = methods[name]
      if (found !== undefined) return found
      throw new PyError(`dict 没有方法 \`${name}\``, line)
    }

    throw new PyError(`\`${pyStr(target)}\` 没有属性 \`${name}\``, line)
  }


  private builtinMethod(impl: (args: PyValue[], kwargs: Map<string, PyValue>) => PyValue): PyValue {
    return new PyBuiltin('method', (args, kwargs) => impl(args, kwargs)) as unknown as PyValue
  }

  private checkArity(_name: string, _args: PyValue[], _min: number, _max: number): PyValue { return null }

  // ── 内置函数 ──

  private installBuiltins(env: Environment): void {
    const define = (name: string, impl: (args: PyValue[], kwargs: Map<string, PyValue>, ctx: Interpreter) => PyValue): void => {
      env.set(name, new PyBuiltin(name, impl) as unknown as PyValue)
    }
    const need = (args: PyValue[], index: number, name: string, line = 0): PyValue => {
      const value = args[index]
      if (value === undefined) throw new PyError(`\`${name}\` 缺少第 ${index + 1} 个参数`, line)
      return value
    }

    define('print', (args) => {
      this.write(args.map((arg) => pyStr(arg)).join(' ') + '\n')
      return null
    })
    define('len', (args) => {
      const value = need(args, 0, 'len')
      if (typeof value === 'string') return [...value].length
      if (Array.isArray(value)) return value.length
      if (value instanceof PyDict) return value.entries.size
      throw new PyError('len 不支持这个类型')
    })
    define('str', (args) => pyStr(args[0] ?? null))
    define('repr', (args) => pyRepr(args[0] ?? null))
    define('int', (args) => {
      const value = args[0] ?? 0
      if (typeof value === 'string') {
        const parsed = Number.parseInt(value.trim(), 10)
        if (Number.isNaN(parsed)) throw new PyError(`不能把 ${pyRepr(value)} 转成整数`)
        return parsed
      }
      if (typeof value === 'number') return Math.trunc(value)
      if (typeof value === 'boolean') return value ? 1 : 0
      throw new PyError('int 不支持这个类型')
    })
    define('float', (args) => {
      const value = args[0] ?? 0
      if (typeof value === 'string') {
        const parsed = Number.parseFloat(value.trim())
        if (Number.isNaN(parsed)) throw new PyError(`不能把 ${pyRepr(value)} 转成浮点`)
        return parsed
      }
      if (typeof value === 'number') return value
      if (typeof value === 'boolean') return value ? 1 : 0
      throw new PyError('float 不支持这个类型')
    })
    define('bool', (args) => truthy(args[0] ?? null))
    define('abs', (args) => {
      const value = need(args, 0, 'abs')
      if (typeof value !== 'number') throw new PyError('abs 需要数字')
      return Math.abs(value)
    })
    define('round', (args) => {
      const value = need(args, 0, 'round')
      if (typeof value !== 'number') throw new PyError('round 需要数字')
      const digits = args[1]
      if (digits === undefined) return Math.round(value)
      const factor = 10 ** Number(digits)
      return Math.round(value * factor) / factor
    })
    define('min', (args) => this.minmax(args, 'min'))
    define('max', (args) => this.minmax(args, 'max'))
    define('sum', (args) => {
      const items = args[0]
      if (!Array.isArray(items)) throw new PyError('sum 需要 list')
      let total = args[1] !== undefined && typeof args[1] === 'number' ? args[1] : 0
      for (const item of items) {
        if (typeof item !== 'number') throw new PyError('sum 的 list 里必须都是数字')
        total += item
      }
      return total
    })
    define('sorted', (args, kwargs) => {
      const items = args[0]
      if (!Array.isArray(items)) throw new PyError('sorted 需要 list')
      const copy = [...items]
      const reverse = kwargs.get('reverse')
      copy.sort((a, b) => (pyStr(a) < pyStr(b) ? -1 : pyStr(a) > pyStr(b) ? 1 : 0))
      if (truthy(reverse ?? false)) copy.reverse()
      return copy
    })
    define('range', (args) => {
      const numbers = args.map((arg) => {
        if (typeof arg !== 'number') throw new PyError('range 的参数必须是整数')
        return Math.trunc(arg)
      })
      const start = numbers.length >= 2 ? numbers[0] as number : 0
      const stop = numbers.length >= 2 ? numbers[1] as number : numbers[0] ?? 0
      const step = numbers[2] ?? 1
      if (step === 0) throw new PyError('range 的步长不能是 0')
      const out: PyValue[] = []
      for (let value = start; step > 0 ? value < stop : value > stop; value += step) {
        out.push(value)
        if (out.length > MAX_LIST_ITEMS) throw new PyError('range 太大')
      }
      return out
    })
    define('list', (args) => {
      const value = args[0]
      if (value === undefined) return []
      if (Array.isArray(value)) return [...value]
      if (typeof value === 'string') return [...value]
      if (value instanceof PyDict) return [...value.entries.keys()].map((key) => decodeDictKey(key))
      throw new PyError('list 不支持这个类型')
    })
    define('dict', (args) => {
      const dict = new PyDict()
      const value = args[0]
      if (value instanceof PyDict) {
        for (const [key, item] of value.entries) dict.entries.set(key, item)
      } else if (Array.isArray(value)) {
        for (const pair of value) {
          if (!Array.isArray(pair) || pair.length !== 2) throw new PyError('dict 需要 (key, value) 对')
          dict.entries.set(this.dictKey(pair[0] as PyValue), pair[1] as PyValue)
        }
      } else if (value !== undefined) {
        throw new PyError('dict 不支持这个类型')
      }
      return dict
    })
    define('tuple', (args) => {
      const value = args[0]
      if (Array.isArray(value)) return [...value]
      throw new PyError('tuple 需要 list')
    })
    define('type', (args) => {
      const value = args[0] ?? null
      let name: string
      if (value === null) name = 'NoneType'
      else if (typeof value === 'number') name = Number.isInteger(value) ? 'int' : 'float'
      else if (typeof value === 'string') name = 'str'
      else if (typeof value === 'boolean') name = 'bool'
      else if (Array.isArray(value)) name = 'list'
      else if (value instanceof PyErrorValue) name = value.error.name
      else name = (value as PyDict).isSet ? 'set' : 'dict'
      /*
       * 返回**带 `__name__` 的对象**，而不是裸字符串。
       *
       * ⚠️ 模型几乎只用一种写法：`type(e).__name__`。
       * 之前返回字符串时，`type(e).__name__` 报「字符串没有方法 `__name__`」，
       * 而 `type(x) == 'int'` 这种比较也会因为对象化而失效 ——
       * 所以这个类型对象**同时**支持 `__name__` 与跟字符串/自身比较。
       */
      return new PyTypeValue(name)
    })
    define('enumerate', (args) => {
      const items = args[0]
      if (!Array.isArray(items)) throw new PyError('enumerate 需要 list')
      const start = typeof args[1] === 'number' ? args[1] : 0
      return items.map((item, index) => [start + index, item] as PyValue)
    })
    define('zip', (args) => {
      const lists = args.map((arg) => {
        if (!Array.isArray(arg)) throw new PyError('zip 的参数必须是 list')
        return arg
      })
      const length = Math.min(...lists.map((items) => items.length))
      const out: PyValue[] = []
      for (let index = 0; index < length; index += 1) {
        out.push(lists.map((items) => items[index] as PyValue))
      }
      return out
    })
    define('any', (args) => {
      const items = args[0]
      if (!Array.isArray(items)) throw new PyError('any 需要 list')
      return items.some((item) => truthy(item))
    })
    define('all', (args) => {
      const items = args[0]
      if (!Array.isArray(items)) throw new PyError('all 需要 list')
      return items.every((item) => truthy(item))
    })
    define('chr', (args) => {
      const code = args[0]
      if (typeof code !== 'number') throw new PyError('chr 需要整数')
      return String.fromCodePoint(code)
    })
    define('ord', (args) => {
      const text = args[0]
      if (typeof text !== 'string' || text.length === 0) throw new PyError('ord 需要非空字符串')
      return (text.codePointAt(0) ?? 0)
    })
    define('isinstance', (args) => {
      const value = args[0] ?? null
      const name = pyStr(args[1] ?? '')
      const actual = value === null ? 'NoneType'
        : typeof value === 'number' ? (Number.isInteger(value) ? 'int' : 'float')
          : typeof value === 'string' ? 'str'
            : typeof value === 'boolean' ? 'bool'
              : Array.isArray(value) ? 'list' : 'dict'
      return actual === name
    })
    // 极简 math（不暴露模块对象，直接给函数）
    define('sqrt', (args) => {
      const value = args[0]
      if (typeof value !== 'number') throw new PyError('sqrt 需要数字')
      if (value < 0) throw new PyError('sqrt 的定义域是 [0, +∞)')
      return Math.sqrt(value)
    })
    define('floor', (args) => {
      const value = args[0]
      if (typeof value !== 'number') throw new PyError('floor 需要数字')
      return Math.floor(value)
    })
    define('ceil', (args) => {
      const value = args[0]
      if (typeof value !== 'number') throw new PyError('ceil 需要数字')
      return Math.ceil(value)
    })
  }

  private minmax(args: PyValue[], name: 'min' | 'max'): PyValue {
    let items: PyValue[]
    if (args.length === 1 && Array.isArray(args[0])) items = args[0]
    else items = args
    if (items.length === 0) throw new PyError(`${name} 需要至少一个值`)
    let best = items[0] as PyValue
    for (const item of items) {
      if (this.compare(name === 'min' ? '<' : '>', item, best, 0)) best = item
    }
    return best
  }
}

/**
 * 执行一段 Python 代码，返回 stdout 与最后一个表达式的值。
 *
 * ⚠️ 与真实 REPL 的差别：**不自动打印最后一个表达式的值**（那会让
 * 用户写 `x = 1` 时也收到输出，反而混乱）。要看值请显式 `print()`。
 */
export function runPython(source: string): { ok: boolean, output: string, error?: string } {
  if (typeof source !== 'string' || source.trim() === '') {
    return { ok: false, output: '', error: '代码为空' }
  }
  if (source.length > MAX_SOURCE_CHARS) {
    return { ok: false, output: '', error: `代码超过 ${MAX_SOURCE_CHARS} 字符上限` }
  }
  const interpreter = new Interpreter()
  try {
    const tokens = tokenize(source)
    const program = new Parser(tokens).parseProgram()
    interpreter.run(program)
  } catch (error) {
    const message = error instanceof PyError
      ? `${error.line > 0 ? `第 ${error.line} 行：` : ''}${error.message}`
      : error instanceof Error ? error.message : String(error)
    return { ok: false, output: interpreter.output.join(''), error: message }
  }
  return { ok: true, output: interpreter.output.join('') }
}