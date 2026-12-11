/**
 * `run_python` 的执行引擎：**真正的 MicroPython**（WASM）。
 *
 * 这一层只做三件事：拿到构建期编译好的 wasm 模块、**每个请求建一个新实例**、
 * 把结果整理成工具要的形状。所有 wasm 细节都在
 * {@link ./micro-python.ts}（自写加载器，不用 Emscripten 胶水层）。
 *
 * ## 为什么不是 Pyodide
 *
 * Pyodide 是 CPython + 完整科学计算栈，包体 **13.5 MB**，初始化数百毫秒。
 * MicroPython 的 wasm 只有 **439 KB**，热态执行 1–8 ms —— 对 Free 计划的
 * 10 ms CPU 预算来说，这是唯一可行的选择。
 *
 * ## 为什么每个请求都要新实例
 *
 * ⚠️ 绝不复用 `WebAssembly.Instance`：
 *
 * - MicroPython 的 `__main__` 全局状态会**跨请求泄漏** —— 用户 A 定义的变量
 *   用户 B 能看见（既错又是隐私问题）；
 * - 堆只增不减，长时间运行会 OOM。
 *
 * 实测 `new WebAssembly.Instance(module, imports)` 只要 **3–6 ms**
 * （模块在构建期已编译好），换来干净的初始状态 —— 这笔开销必须付。
 */

import wasmModule from '../../vendor/micropython/micropython.wasm'
import { createPyRuntime } from './micro-python.js'

/** 结果形状（与工具层的契约）。 */
export interface MicroPythonResult {
  ok: boolean
  output: string
  error?: string
}

/**
 * 取编译好的 wasm 模块。
 *
 * ⚠️ 同一个 import 在**三种构建方式**下运行时值不同：
 *
 * | 场景 | 打包方式 | 导入的值 |
 * |---|---|---|
 * | Worker 部署 | wrangler（`.wasm` 默认 CompiledWasm） | `WebAssembly.Module` |
 * | 单测（Node） | esbuild `--loader:.wasm=base64` | **base64 字符串** |
 *
 * 判据用**构建期标志**（见 `env-flags.d.ts`），不靠字符串特征猜：
 * 第一版猜「含 `.`/`/` 就是路径」，而 base64 输出里含 `\/` 转义，
 * 599 KB 的 base64 被当成文件名去 open，报 `ENAMETOOLONG`。
 */
let cachedModule: WebAssembly.Module | undefined

function resolveWasmModule(): WebAssembly.Module {
  if (cachedModule !== undefined) return cachedModule
  if (wasmModule instanceof WebAssembly.Module) {
    cachedModule = wasmModule
    return cachedModule
  }
  const raw = wasmModule as string
  const bytes = typeof __MPY_WASM_BASE64__ !== 'undefined' && __MPY_WASM_BASE64__
    ? decodeBase64(raw)
    : readFileSyncSync(raw)
  const compiler = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module
  cachedModule = new compiler(bytes)
  return cachedModule
}

/** 解码 base64（浏览器 / Node / Workers 里都有 `atob`）。 */
function decodeBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/**
 * 同步读文件（**仅单测**会走到）。
 *
 * ⚠️ 刻意避开任何静态 `node:` 导入：Worker 打包时不该出现 node 内置模块
 * （本项目不启用 `nodejs_compat`，静态导入会直接构建失败）。
 */
function readFileSyncSync(path: string): Uint8Array {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
  const fs = proc?.getBuiltinModule?.('node:fs') as { readFileSync: (p: string) => Uint8Array } | undefined
  if (fs === undefined) {
    throw new Error('当前环境无法读取 wasm 文件（只应在 Node 单测里出现）')
  }
  return new Uint8Array(fs.readFileSync(path))
}

/** 执行一段 Python 代码。 */
export function runMicroPython(source: string): MicroPythonResult {
  const module = resolveWasmModule()
  const runtime = createPyRuntime(module)
  return runtime.run(source)
}