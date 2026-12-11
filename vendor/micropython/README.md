# 内置的 MicroPython WASM 引擎

`micropython.wasm` 来自 npm 包 `@micropython/micropython-webassembly-pyscript@1.29.0-6`
（上游：<https://github.com/micropython/micropython>，MIT 许可）。

**只有这一个文件**。官方 npm 包里还有一个 107 KB 的 `micropython.mjs`
（Emscripten 胶水层），我们**刻意不用**——原因见下。

## 为什么自己写加载器，而不是用官方的 `micropython.mjs`

胶水层在**模块初始化时**判断运行环境：

```js
ENVIRONMENT_IS_NODE = globalThis.process?.versions?.node && ...
if (ENVIRONMENT_IS_NODE) {
  const { createRequire } = await import('node:module')
  var require = createRequire(import.meta.url)   // ← 打包后是 undefined
}
```

Cloudflare Workers **确实暴露 `process`**，于是它走 Node 分支、拿 `undefined`
去 `createRequire`，直接抛：

```
The argument 'path' ... Received 'undefined'
```

打补丁关掉 NODE 判定也不行：`ENVIRONMENT_IS_SHELL` 会变成 true，撞上
`not compiled for this environment` —— 这是个**编译期绑死**的三选一
（node / web / worker），而 Workers 恰好哪个都不完全像。

⇒ 不依赖它。wasm 一共只 import **61 个函数**，其中真正需要实现的只有：

| 实现 | 用途 |
|---|---|
| `invoke_*`（11 个） | 函数指针间接调用跳板 —— **通用机制**，不是 JS 互操作 |
| `_emscripten_throw_longjmp` + `setThrew` | MicroPython 的 nlr（setjmp/longjmp）异常流 |
| `wasi.fd_write` | `print` 的输出通道（按字节累加后按 UTF-8 解码） |
| `mp_js_random_u32` / `mp_js_ticks_ms` / `mp_js_time_ms` | 随机数与时间 |
| `emscripten_resize_heap` | 堆增长 |
| 其余 ~40 个 | 桩（JS 互操作、文件 syscall） |

加载器在 `src/chat/micro-python.ts`，约 250 行，**全部可读可注释**。

| | 官方胶水层 | 自写加载器 |
|---|---|---|
| 体积 | +107 KB | 0 |
| 环境判断 | 三选一，Workers 不匹配 | 没有这个概念 |
| 可控性 | minified 十万字节 | 全可读 |

代价是**升级要手动重新复制 wasm**。这可以接受：升级是一个需要重跑测试的
**显式动作**，比「CI 装了新版本然后行为变了」更好。

## 沙箱边界（实测，不是推断）

| 语句 | 实际行为 |
|---|---|
| `import math` / `json` / `time` / `re`(部分) | ✅ 可用 |
| `class` / `try/except` / 生成器 / 推导式 / f-string | ✅ 原生支持 |
| `import socket` / `urllib` / `subprocess` | ❌ ImportError（模块不存在） |
| `open("/etc/passwd")` | ❌ `OSError: ENOENT` —— 读不到宿主文件 |
| `import os` | ⚠️ 能 import，也有 `listdir`，但调用即 `ENOENT`（没有真实文件系统） |

⚠️ 所有 `__syscall_*` 桩必须返回**负** errno（Emscripten 的 libc 约定）。
我第一版返回正的 38（ENOSYS），`os.listdir("/")` 把 38 当成「读到 38 字节」
继续解析，**陷入死循环**——直接把测试进程挂死五分钟以上。现在返回 `-2`（ENOENT）。