/**
 * MicroPython wasm 的导入声明。
 *
 * ⚠️ 用 `any` 而不是 `WebAssembly.Module`：`@cloudflare/workers-types`
 * 把 `WebAssembly.Module` 声明成**抽象类**，`new WebAssembly.Module(bytes)`
 * 会触发 TS2511；而单测（esbuild `--loader:.wasm=file`）拿到的又是**路径字符串**。
 * 两种形态无法用同一个静态类型表达 —— 在**最窄的边界**（这一行）用 `any`，
 * 换取 `micropython.ts` 里其余部分保持强类型。
 */
declare const micropythonWasm: any
export default micropythonWasm