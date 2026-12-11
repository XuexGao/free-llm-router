/**
 * 构建期注入的标志（`--define`）。
 *
 * 目前只有一个：单测脚本用 `--loader:.wasm=base64` 把 wasm 变成 base64 字符串，
 * 于是运行时需要**解码**而不是当路径读。见 `scripts/test.sh` 与
 * `micropython.ts` 的 `resolveWasmModule`。
 *
 * ⚠️ 用「构建期标志」而不是「猜字符串特征」：base64 里含 `\/` 转义，
 * 按特征判断会把 599 KB 的 base64 当成文件名。
 */
declare const __MPY_WASM_BASE64__: boolean