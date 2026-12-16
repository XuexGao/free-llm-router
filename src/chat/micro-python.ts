/**
 * MicroPython WASM 的**最小加载器**（自己实现，不用 Emscripten 胶水层）。
 *
 * ## 为什么不直接用官方 `micropython.mjs`
 *
 * 那是 Emscripten 生成的胶水层，它在**模块初始化时**判断运行环境：
 *
 * ```js
 * ENVIRONMENT_IS_NODE = globalThis.process?.versions?.node && ...
 * if (ENVIRONMENT_IS_NODE) { const { createRequire } = await import('node:module')
 *                            var require = createRequire(import.meta.url) }  // ← 打包后 undefined
 * ```
 *
 * Cloudflare Workers **确实暴露 `process`**，于是它走 Node 分支、拿 `undefined`
 * 去 `createRequire`，直接抛：
 * `The argument 'path' ... Received 'undefined'`。
 *
 * 我们试过打补丁（关掉 NODE 判定），但紧接着又会撞上
 * `ENVIRONMENT_IS_SHELL` 的「not compiled for this environment」检查 ——
 * 这是个**编译期绑死**的三选一（node / web / worker），而 Workers 恰好
 * 哪个都不完全像。补丁永远在跟下一处判定打架。
 *
 * ⇒ 干脆不依赖它。wasm 一共只 import **61 个函数**，其中绝大多数是
 * 「JS ↔ Python 对象互操作」的桩 —— 我们**从不把 JS 对象传进 Python**，
 * 所以它们只需要是一个会报错的占位。真正要实现的是：stdout、随机数、时间、
 * 内存增长。这份文件就是那几十行。
 *
 * ## 好处（不只是「能跑」）
 *
 * | | 官方胶水层 | 本加载器 |
 * |---|---|---|
 * | 体积 | +107 KB | 0（wasm 自带全部所需导出） |
 * | 环境判断 | 三选一，Workers 不匹配 | 没有这个概念 |
 * | 行为可控性 | minified 十万字节 | 全部可读、可注释 |
 *
 * ## 安全边界（与之前一致）
 *
 * Python 侧的值域仍是 MicroPython 自己的对象；**没有文件系统、没有网络**
 * （`__syscall_*` 一律返回 ENOSYS）。`import` 只能拿到 MicroPython 内置的
 * `math`/`json`/`re` 等，摸不到宿主能力。
 */

import { PYTHON_PRELUDE } from './py-prelude.js'

/** 单次执行的输出上限（结果会进下一轮上下文）。 */
const MAX_OUTPUT_CHARS = 20_000
/** 源码上限。 */
const MAX_SOURCE_CHARS = 20_000
/**
 * Python 堆（字节）。
 *
 * 🔴 **1 MiB 太小**（真实缺陷，2026-12-11）：模型写 `[True] * 1000000`（4 MB）
 * 时直接 `MemoryError: memory allocation failed, allocating 4000004 bytes`。
 * 用户看到的是「跑一半就终止」。
 *
 * 实测 16 MiB：初始化仍是 1–7 ms（堆是**按需增长**的，不会预先占满），
 * 能容纳几百万元素的数据结构，且离 Workers 的 128 MB 上限还很远。
 */
const DEFAULT_HEAP = 16 * 1024 * 1024
/** Python 栈。 */
const DEFAULT_STACK = 8 * 1024
/**
 * 执行预算（PR3）：循环/函数入口插桩 tick 计数 + 墙钟检查。
 *
 * MicroPython 无 settrace、wasm 同步执行无法从 JS 中断，
 * 故预算只能靠源码插桩在 Python 侧自检（见 instrumentPythonSource）。
 * 12 万次 tick 约对应工具说明里的「10 万次基本操作」量级并留余量；
 * tick 本身有函数调用成本，上限再高死循环要烧近一秒才触发。
 */
const MAX_TICKS = 120_000
const MAX_WALL_MS = 2_000
/** wasm 内存硬上限：堆 16 MiB 之外不许无限 grow 吃掉 Worker 内存。 */
const MAX_WASM_BYTES = 64 * 1024 * 1024

/** 一次执行的结果。 */
export interface PyRunResult {
  ok: boolean
  /** `print` 的输出；失败时是**已产生的部分输出**。 */
  output: string
  /** 失败原因（`类型: 消息`）。 */
  error?: string
}

/**
 * wasm 实例的导出面（只列我们调用的）。
 *
 * ⚠️ `__indirect_function_table` 与两个栈接口是**必须**的：
 * Emscripten 编译产物用 `invoke_*` 导入来做「带签名转换的间接调用」，
 * 而 `mp_js_init` 在初始化阶段就会用到它们（实测第一次跑就命中
 * `invoke_ii`）。没有函数表就无法实现。
 */
interface PyExports {
  memory: WebAssembly.Memory
  __indirect_function_table: WebAssembly.Table
  malloc: (size: number) => number
  free: (ptr: number) => void
  mp_js_init: (stack: number, heap: number) => void
  proxy_c_init: () => void
  mp_js_do_exec: (codePtr: number, codeLen: number, outPtr: number) => void
  emscripten_stack_get_current: () => number
  setThrew: (a: number, b: number) => void
  _emscripten_stack_restore: (ptr: number) => void
  [key: string]: unknown
}

/** 已初始化的运行时（可复用实例，但每次 `run` 状态不清空 —— 见 run 的说明）。 */
export interface PyRuntime {
  run: (source: string) => PyRunResult
}


/**
 * 给用户 Python 源码插桩执行预算检查点（PR3）。
 *
 * 在每个 `while`/`for` 循环体首行与每个 `def` 函数体首行插入
 * `__mpy_tick()`；单行复合语句（`while True: pass`）拆成两行再插。
 *
 * ⚠️ 这是**文本级**变换，不是 AST：多行字符串内不插（粗粒度跟踪
 * 三引号状态），括号续行内的伪 header 不插。绕过方式存在
 * （如推导式大循环靠 range 上限兜底、单条重表达式靠堆上限），
 * 目标是挡住最常见的死循环/大循环，不是形式化沙箱。
 */
export function instrumentPythonSource(source: string): string {
  const lines = source.split('\n')
  const out: string[] = []
  let triple: string | undefined
  let bracketDepth = 0

  const countTriple = (line: string, quote: string): number => {
    let n = 0
    let idx = line.indexOf(quote)
    while (idx >= 0) {
      if (line[idx - 1] !== '\\') n += 1
      idx = line.indexOf(quote, idx + quote.length)
    }
    return n
  }
  const updateTriple = (line: string): void => {
    for (const quote of ['"""', "'''"]) {
      if (triple === undefined && countTriple(line, quote) % 2 === 1) triple = quote
      else if (triple === quote && countTriple(line, quote) % 2 === 1) triple = undefined
    }
  }
  const updateBrackets = (line: string): void => {
    let quote = ''
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i] as string
      if (quote !== '') {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '#') break
      else if ('([{'.includes(ch)) bracketDepth += 1
      else if (')]}'.includes(ch)) bracketDepth = Math.max(0, bracketDepth - 1)
    }
  }
  /** 找 header 的冒号位置（括号深度 0、非 :=、不在字符串/注释里）。 */
  const headerColon = (line: string): number => {
    let depth = 0
    let quote = ''
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i] as string
      if (quote !== '') {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '#') return -1
      else if ('([{'.includes(ch)) depth += 1
      else if (')]}'.includes(ch)) depth -= 1
      else if (ch === ':' && depth === 0 && line[i + 1] !== '=') return i
    }
    return -1
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] as string
    const inTripleBefore = triple !== undefined
    const depthBefore = bracketDepth
    updateTriple(line)
    updateBrackets(line)

    const header = /^([ \t]*)(while|for|def|async[ \t]+def)\b/.exec(line)
    if (header === null || inTripleBefore || depthBefore > 0) {
      out.push(line)
      continue
    }
    const indent = header[1] as string
    const unit = indent.includes('\t') ? '\t' : '    '
    const colon = headerColon(line)
    if (colon < 0) {
      out.push(line)
      continue
    }
    const rest = line.slice(colon + 1).trim()
    if (rest !== '' && !rest.startsWith('#')) {
      // 单行复合语句：拆开，tick 与原语句同行（分号连接，语义不变）
      out.push(`${line.slice(0, colon + 1)}`)
      out.push(`${indent}${unit}__mpy_tick(); ${rest}`)
      continue
    }
    out.push(line)
    // 下一非空行必须是更深缩进的语句体，否则是语法错误代码，不插桩
    let next = idx + 1
    while (next < lines.length && (lines[next] as string).trim() === '') next += 1
    if (next < lines.length) {
      const nextIndent = /^([ \t]*)/.exec(lines[next] as string)?.[1] ?? ''
      if (nextIndent.length > indent.length) {
        out.push(`${indent}${unit}__mpy_tick()`)
      }
    }
  }
  return out.join('\n')
}

/**
 * 创建一个运行时。
 *
 * @param module 构建期编译好的 `WebAssembly.Module`
 * @param heapBytes Python 堆大小（测试里可以调小以验证 OOM 行为）
 */
export function createPyRuntime(module: WebAssembly.Module, heapBytes = DEFAULT_HEAP): PyRuntime {
  let output: string[] = []
  let outputChars = 0
  /** 内存对象在实例化之后才能拿到，故用闭包变量。 */
  let memory: WebAssembly.Memory | undefined
  let exports: PyExports | undefined

  const appendOutput = (text: string, countedChars = text.length): void => {
    if (countedChars === 0) return
    outputChars += countedChars
    // ⚠️ 超限后**继续丢弃**而不是抛错：抛错会掩盖真正的程序错误，
    // 而用户此刻更想知道「输出被截断了」。
    if (outputChars <= MAX_OUTPUT_CHARS) output.push(text)
  }

  /** 读取 wasm 内存里的一段字节。 */
  const readBytes = (ptr: number, len: number): Uint8Array => {
    if (memory === undefined) throw new Error('wasm 尚未实例化')
    return new Uint8Array(memory.buffer, ptr, len)
  }

  /** 把字符串写进 wasm 内存（调用方负责 free）。 */
  const writeString = (text: string): { ptr: number, len: number } => {
    if (exports === undefined) throw new Error('wasm 尚未实例化')
    const bytes = new TextEncoder().encode(text)
    const ptr = exports.malloc(bytes.length + 1)
    if (ptr === 0) throw new Error('MicroPython 堆内存不足')
    new Uint8Array(memory?.buffer as ArrayBuffer, ptr, bytes.length).set(bytes)
    // NUL 结尾：C 侧按 C 字符串读取
    new Uint8Array(memory?.buffer as ArrayBuffer, ptr + bytes.length, 1)[0] = 0
    return { ptr, len: bytes.length }
  }

  /*
   * ## 导入实现
   *
   * 全部 61 个导入都要有，否则实例化失败；但**大部分只需要存在**。
   */

  /** JS ↔ Python 互操作桩：我们从不调用，真被调用说明有 bug。 */
  const refuse = (name: string) => (): never => {
    throw new Error(`MicroPython 调用了未实现的宿主接口 ${name}（本沙箱不提供 JS 对象互操作）`)
  }

  /**
   * Emscripten 的异常标记类。
   *
   * ## 为什么必须有这两个类（这是整件事的关键）
   *
   * MicroPython 的异常处理走 C 的 `setjmp`/`longjmp`（它叫 nlr）。在 Emscripten
   * 的 wasm 产物里，`longjmp` 变成两步：
   *
   * 1. C 侧调 `_emscripten_throw_longjmp` → JS **抛出一个 `EmscriptenSjLj` 实例**；
   * 2. 该 JS 异常沿调用栈冒到最近的 `invoke_*` 跳板，跳板识别出这是
   *    「Emscripten 异常」而不是真实错误，于是调用 wasm 导出的
   *    `setThrew(1, 0)` —— **把控制权交还 C 侧**，由它从 setjmp 点恢复。
   *
   * ⚠️ 我第一版把 `_emscripten_throw_longjmp` 实现成「抛普通 Error」，
   * 于是 `mp_js_init` 初始化阶段就炸了：那次 longjmp 是 MicroPython 的
   * **正常控制流**（用于顶层异常捕获），不是错误。
   *
   * 这两个类的**唯一作用**就是让跳板能区分这两种情况。
   */
  const EmscriptenEH = class {}
  const EmscriptenSjLj = class extends EmscriptenEH {}

  /**
   * 实现 Emscripten 的 `invoke_*` —— 带签名转换的间接调用跳板。
   *
   * ## 它们是什么
   *
   * Emscripten 把「经函数指针调用」编译成调用导入的 `invoke_X(index, ...args)`：
   * **索引是第一个参数**，其余是实参；跳板再 `table.get(index)(...args)` 真调过去。
   *
   * ⚠️ 我第一版把这一族写成「拒绝」，结果 `mp_js_init` 一进门就命中
   * `invoke_ii`。它不是「JS 互操作」，而是 wasm 内部函数指针调用的**通用机制**。
   *
   * ⚠️ 第二版把索引当成**最后一个**参数，报
   * `Table.get(): Argument 0 must be convertible to a valid number`。
   *
   * ## 三个必须做的动作
   *
   * 1. 调用前 `stackSave()`：记住 C 栈指针；
   * 2. 抛异常时 `stackRestore(sp)`：否则下一次调用踩在错乱的栈上（随机的内存错误）；
   * 3. 若是 `EmscriptenEH`：**不继续抛**，而是 `setThrew(1, 0)` 让 C 侧恢复 ——
   *    这是 `try/except` 能工作的前提。
   */
  const makeInvoke = () => (...args: unknown[]): unknown => {
    if (exports === undefined) throw new Error('wasm 尚未实例化')
    const index = args[0] as number
    const rest = args.slice(1)
    const table = exports.__indirect_function_table
    const fn = table.get(index) as ((...callArgs: unknown[]) => unknown) | null
    if (fn === null || fn === undefined) {
      throw new Error(`MicroPython 调用了空函数表项 ${String(index)}`)
    }
    const stack = exports.emscripten_stack_get_current()
    try {
      return fn(...rest)
    } catch (error) {
      exports._emscripten_stack_restore(stack)
      if (error instanceof EmscriptenEH) {
        // 交还 C 侧：它会在 setjmp 处恢复，继续 Python 的 try/except 流程
        ;(exports.setThrew as (a: number, b: number) => void)(1, 0)
        return 0
      }
      throw error
    }
  }

  /**
   * 文件系统类 syscall：一律失败（沙箱没有文件系统）。
   *
   * ⚠️ **必须返回负数**（Emscripten 的 libc syscall 约定是「失败 = 负 errno」）。
   *
   * 我第一版返回**正的** 38（ENOSYS），于是 `os.listdir("/")` 把 38 当成
   * 「读到了 38 字节目录项」—— 解析出垃圾条目后继续调用，**陷入死循环**。
   * 实测本地跑 `os.listdir("/")` 直接把测试进程挂死 5 分钟以上。
   *
   * ⇒ 返回 `-2`（-ENOENT）：MicroPython 立刻抛 `OSError`，既不挂也不说谎。
   */
  const noFileSystem = (): number => -2 /* -ENOENT */

  const imports: WebAssembly.Imports = {
    env: {
      /*
       * 间接调用跳板（见 makeInvoke 的说明）：
       * 参数个数由名字后缀决定 —— `invoke_viii` = 3 个实参 + 1 个索引。
       */
      invoke_v: makeInvoke(),
      invoke_i: makeInvoke(),
      invoke_ii: makeInvoke(),
      invoke_iii: makeInvoke(),
      invoke_iiii: makeInvoke(),
      invoke_iiiii: makeInvoke(),
      invoke_iiiiii: makeInvoke(),
      invoke_vi: makeInvoke(),
      invoke_vii: makeInvoke(),
      invoke_viii: makeInvoke(),
      invoke_viiii: makeInvoke(),

      /*
       * ⚠️ **必须真实现**：MicroPython 用它初始化哈希种子与 `random`。
       * 返回一个常量会让每次运行的哈希顺序相同（可预测），
       * 而 `random` 也失去随机性 —— 静默降级，非常难发现。
       */
      mp_js_random_u32: (): number => {
        const view = new Uint32Array(1)
        crypto.getRandomValues(view)
        return view[0] as number
      },
      /** 单调时钟（毫秒）：`time.ticks_ms` 用。 */
      mp_js_ticks_ms: (): number => Math.floor(performance.now()),
      /** 墙钟（毫秒）：`time.time()` 用。 */
      mp_js_time_ms: (): number => Date.now(),

      // 其余是 JS 代理/属性访问/协程互操作，沙箱里用不到
      proxy_convert_mp_to_js_then_js_to_mp_obj_jsside: refuse('proxy_convert_mp_to_js_then_js_to_mp_obj_jsside'),
      proxy_convert_mp_to_js_then_js_to_js_then_js_to_mp_obj_jsside: refuse('proxy_convert_mp_to_js_then_js_to_js_then_js_to_mp_obj_jsside'),
      js_get_proxy_js_ref_info: refuse('js_get_proxy_js_ref_info'),
      call0_kwarg: refuse('call0_kwarg'),
      calln_kwarg: refuse('calln_kwarg'),
      call1: refuse('call1'),
      call2: refuse('call2'),
      calln: refuse('calln'),
      call0: refuse('call0'),
      lookup_attr: refuse('lookup_attr'),
      store_attr: refuse('store_attr'),
      js_subscr_load: refuse('js_subscr_load'),
      js_subscr_store: refuse('js_subscr_store'),
      has_attr: refuse('has_attr'),
      js_get_iter: refuse('js_get_iter'),
      proxy_js_free_obj: (): void => { /* 无需释放：我们从不注册 JS 对象 */ },
      js_reflect_construct: refuse('js_reflect_construct'),
      js_iter_next: refuse('js_iter_next'),
      js_check_existing: refuse('js_check_existing'),
      js_get_error_info: refuse('js_get_error_info'),
      js_then_resolve: refuse('js_then_resolve'),
      create_promise: refuse('create_promise'),
      js_then_continue: refuse('js_then_continue'),
      js_then_reject: refuse('js_then_reject'),

      // 文件系统：沙箱没有
      __syscall_chdir: noFileSystem,
      __syscall_getcwd: noFileSystem,
      __syscall_mkdirat: noFileSystem,
      __syscall_openat: noFileSystem,
      __syscall_poll_nonblocking: (): number => 0,
      __syscall_poll: (): number => 0,
      __syscall_getdents64: noFileSystem,
      __syscall_renameat: noFileSystem,
      __syscall_rmdir: noFileSystem,
      __syscall_fstat64: noFileSystem,
      __syscall_stat64: noFileSystem,
      __syscall_newfstatat: noFileSystem,
      __syscall_lstat64: noFileSystem,
      __syscall_statfs64: noFileSystem,
      __syscall_unlinkat: noFileSystem,

      /** 内存增长：把请求的字节数换算成页数并 grow 导出的 memory。 */
      emscripten_resize_heap: (requestedSize: number): number => {
        if (memory === undefined) return 0
        // 硬上限：超过直接拒绝增长（Python 侧表现为 MemoryError），
        // 不让单个脚本把 Worker 的 128 MB 吃满。
        if (requestedSize > MAX_WASM_BYTES) return 0
        const current = memory.buffer.byteLength
        if (requestedSize <= current) return 1
        const pages = Math.ceil((requestedSize - current) / 65536)
        try {
          memory.grow(pages)
          return 1
        } catch {
          return 0
        }
      },
      /*
       * MicroPython 的 nlr（setjmp/longjmp）经此抛出。
       * ⚠️ 必须是 `EmscriptenSjLj` 实例：跳板靠它区分「控制流」与「真错误」。
       */
      _emscripten_throw_longjmp: (): never => {
        throw new EmscriptenSjLj()
      },
      _abort_js: (): never => {
        throw new Error('MicroPython 内部 abort')
      },
    },

    /*
     * ## stdout / stderr 走 wasi 的 `fd_write`
     *
     * MicroPython 的 `print` 最终是一次 `write(1, ...)`，在 wasm 里表现为
     * 调用 `fd_write(fd, iovs, iovsLen, nwrittenPtr)`。
     * `iovs` 是 `{ buf: u32, len: u32 }` 组成的数组（每个 8 字节）。
     *
     * ⚠️ 必须按**字节**累加再统一按 UTF-8 解码：中文一个字三字节，
     * 逐字节解码会把一个字拆成三个乱码（`print("你好")` 变成 `ä½ å¥½`）。
     */
    wasi_snapshot_preview1: {
      fd_write: (fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number => {
        if (memory === undefined) return 8 /* EBADF */
        const view = new DataView(memory.buffer)
        let total = 0
        const chunks: Uint8Array[] = []
        for (let index = 0; index < iovsLen; index += 1) {
          const base = iovsPtr + index * 8
          const buf = view.getUint32(base, true)
          const len = view.getUint32(base + 4, true)
          if (len === 0) continue
          chunks.push(readBytes(buf, len).slice())
          total += len
        }
        view.setUint32(nwrittenPtr, total, true)
        if (total > 0) {
          // 单次 fd_write 只拷贝输出预算内剩余部分：print 一个几十 MB
          // 的字符串不该先整段复制进 JS 内存再截断。计数仍按总量记，
          // 截断提示里的总长才真实。
          const cap = Math.max(0, MAX_OUTPUT_CHARS - outputChars) + 1024
          const merged = new Uint8Array(Math.min(total, cap))
          let offset = 0
          for (const chunk of chunks) {
            if (offset >= merged.length) break
            const slice = chunk.subarray(0, merged.length - offset)
            merged.set(slice, offset)
            offset += slice.length
          }
          appendOutput(new TextDecoder().decode(merged), total)
        }
        // ⚠️ fd 2 是 stderr：也收进输出（模型写错语法时 traceback 在那），
        // 但不加前缀 —— 加前缀会污染用户看到的程序输出。
        return 0
      },
      fd_close: (): number => 0,
      fd_sync: (): number => 0,
      fd_seek: (): number => 0,
      /** 没有 stdin：返回 0 字节即 EOF，避免 C 侧无限等待。 */
      fd_read: (_fd: number, _iovs: number, _iovsLen: number, nreadPtr: number): number => {
        if (memory !== undefined) new DataView(memory.buffer).setUint32(nreadPtr, 0, true)
        return 0
      },
    },
  }

  const instance = new WebAssembly.Instance(module, imports)
  exports = instance.exports as unknown as PyExports
  memory = exports.memory
  exports.mp_js_init(DEFAULT_STACK, heapBytes)
  exports.proxy_c_init()

  /**
   * 注入**补全层**（每个实例一次）。
   *
   * ⚠️ 必须同步执行且**吞掉输出**：prelude 里的 `import` 可能打印警告，
   * 那些不该出现在用户的程序输出里。
   *
   * ⚠️ 失败也不能让整个运行时不可用：补全层只是「多给几个模块」，
   * 注入失败时用户仍能跑基础 Python —— 记一条日志比抛错更好。
   */
  const injectPrelude = (): void => {
    try {
      const result = execute(PYTHON_PRELUDE)
      if (!result.ok) {
        console.warn(`[python] 补全层注入失败：${result.error ?? '未知原因'}`)
      }
    } catch (error) {
      console.warn(`[python] 补全层注入异常：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 把一段源码交给 MicroPython 执行（内部用，含哨兵协议）。 */
  function execute(source: string, budgeted = false): PyRunResult {
    output = []
    outputChars = 0

    /*
     * 🔴 异常检测放在 **Python 侧**。
     *
     * `mp_js_do_exec` 在异常时不返回状态码（实测 `undefined`），
     * 异常对象写进 `outPtr`，而解析那个指针的 C→JS 转换函数
     * 属于 JS 互操作（我们刻意没实现）。
     *
     * ⇒ 用 try/except 把异常类型与消息**打印成一行哨兵**带回 JS。
     */
    const wrapped = budgeted
      ? [
          'import time as __mpy_time',
          '__mpy_state = [0, __mpy_time.ticks_ms()]',
          'def __mpy_tick():',
          '    __mpy_state[0] += 1',
          `    if __mpy_state[0] > ${MAX_TICKS}:`,
          "        raise RuntimeError('Python 执行预算超限：循环/调用次数过多，请缩小规模或分块处理')",
          '    if __mpy_state[0] % 1024 == 0:',
          '        __mpy_diff = getattr(__mpy_time, "ticks_diff", None)',
          '        __mpy_elapsed = __mpy_diff(__mpy_time.ticks_ms(), __mpy_state[1]) if __mpy_diff else __mpy_time.ticks_ms() - __mpy_state[1]',
          `        if __mpy_elapsed > ${MAX_WALL_MS}:`,
          "            raise RuntimeError('Python 执行预算超限：运行时间过长，请缩小规模或分块处理')",
          'def __mpy_range(*__mpy_args):',
          '    __mpy_r = range(*__mpy_args)',
          '    if len(__mpy_r) > 1000000:',
          "        raise RuntimeError('Python 执行预算超限：range 长度超过 1000000，请分块处理')",
          '    return __mpy_r',
          'def __mpy_pow(__mpy_base, __mpy_exp, __mpy_mod=None):',
          '    if __mpy_mod is None and isinstance(__mpy_exp, int) and __mpy_exp > 10000 and abs(__mpy_base) > 1:',
          "        raise RuntimeError('Python 执行预算超限：幂指数过大')",
          '    return pow(__mpy_base, __mpy_exp) if __mpy_mod is None else pow(__mpy_base, __mpy_exp, __mpy_mod)',
          `__mpy_src = ${JSON.stringify(instrumentPythonSource(source))}`,
          'try:',
          "    exec(compile(__mpy_src, '<tool>', 'exec'), {'__name__': '__main__', '__mpy_tick': __mpy_tick, 'range': __mpy_range, 'pow': __mpy_pow})",
          'except Exception as __mpy_e:',
          "    print('\\u0001MPYERR' + type(__mpy_e).__name__ + ': ' + str(__mpy_e))",
        ].join('\n')
      : [
          `__mpy_src = ${JSON.stringify(source)}`,
          'try:',
          "    exec(compile(__mpy_src, '<tool>', 'exec'), {'__name__': '__main__'})",
          'except Exception as __mpy_e:',
          "    print('\\u0001MPYERR' + type(__mpy_e).__name__ + ': ' + str(__mpy_e))",
        ].join('\n')

    const runtime = exports as PyExports
    const code = writeString(wrapped)
    const outPtr = runtime.malloc(12)
    let failedText = ''
    try {
      /*
       * ⚠️ 补全层用的是**模块级** globals（它给 `itertools` 打补丁），
       * 而用户代码走 `exec(..., {'__name__': '__main__'})` 的**新字典**。
       * 两者互不干扰 —— 但补全层必须直接在 `__main__` 里跑（见 injectPrelude），
       * 否则它改的是另一个命名空间里的模块对象（模块是全局单例，其实也生效）。
       */
      runtime.mp_js_do_exec(code.ptr, code.len, outPtr)
    } catch (error) {
      failedText = error instanceof Error ? error.message : String(error)
    } finally {
      runtime.free(code.ptr)
      runtime.free(outPtr)
    }

    if (failedText !== '') {
      return { ok: false, output: output.join(''), error: failedText }
    }

    const text = output.join('')
    const sentinelIndex = text.indexOf('\u0001MPYERR')
    if (sentinelIndex >= 0) {
      const after = text.slice(sentinelIndex + 1)
      const lineEnd = after.indexOf('\n')
      const line = (lineEnd < 0 ? after : after.slice(0, lineEnd)).slice('MPYERR'.length)
      return {
        ok: false,
        output: text.slice(0, sentinelIndex).trimEnd(),
        error: line.trim() === '' ? 'Python 执行出错' : line.trim(),
      }
    }
    return {
      ok: true,
      output: outputChars > MAX_OUTPUT_CHARS
        ? `${text}\n…（输出已截断，共 ${outputChars} 字符）`
        : text,
    }
  }

  injectPrelude()

  return {
    run(source: string): PyRunResult {
      if (typeof source !== 'string' || source.trim() === '') {
        return { ok: false, output: '', error: '代码为空' }
      }
      if (source.length > MAX_SOURCE_CHARS) {
        return { ok: false, output: '', error: `代码超过 ${MAX_SOURCE_CHARS} 字符上限` }
      }

      // 真正的执行逻辑在 execute() 里（它同时被补全层复用）
      return execute(source, true)
    },
  }
}