# 内置的 MicroPython WASM 引擎

`micropython.wasm` 来自 npm 包 `@micropython/micropython-webassembly-pyscript@1.29.0-6`
（上游：<https://github.com/micropython/micropython>，MIT 许可）。

## 文件

| 文件 | 说明 |
|---|---|
| `micropython.wasm` | MicroPython 编译产物（439 KB），构建期由 wrangler 的 `.wasm` 默认规则编译成 `WebAssembly.Module` |
| `micropython.wasm.d.ts` | 让 `.wasm` 的默认导入通过类型检查 |

## 为什么不直接用官方的 `micropython.mjs`

官方包里还有一个 107 KB 的 Emscripten 胶水层。它在初始化时按 `process`
判断运行环境，而 Workers 暴露 `process` ⇒ 走 Node 分支 ⇒ `createRequire(undefined)`
直接抛错；打补丁又会撞上 `ENVIRONMENT_IS_SHELL` 的编译期检查。

⇒ 由 `src/chat/micro-python.ts` 自己实现 wasm 的 61 个导入（约 250 行），
不再依赖胶水层，同时省掉 107 KB。

## 升级步骤

1. 重新下载该 npm 包，只取 `micropython.wasm` 覆盖本目录；
2. `npm test` —— 标准库补全层的断言会覆盖语法与模块面；
3. `npx wrangler deploy --dry-run` 确认体积（当前整包 2.3 MB，上限 64 MiB）。

> 沙箱边界与语法支持见仓库根目录 `README.md` 的「Python 执行」一节。
