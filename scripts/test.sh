#!/usr/bin/env bash
# 单测运行脚本。
#
# 为什么不用 `node --test --experimental-strip-types`：
# Node 的类型剥离**不做路径重写**，而本项目源码按 ESM 规范写 `.js` 后缀
# （`import './headers.js'` 指向 `headers.ts`）—— 这是 TypeScript 的标准做法，
# 但 Node 不认，会报 ERR_MODULE_NOT_FOUND。
#
# 故先用 esbuild 打包成真正的 .mjs 再跑测试。esbuild 是直接 devDependency（PR8），
# 不再依赖 wrangler 的传递依赖。
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=".build/tests"
rm -rf "$OUT"
mkdir -p "$OUT"

for f in tests/*.test.ts; do
  name=$(basename "$f" .test.ts)
  # --external:cloudflare:workers 是必需的：actions.ts 会（通过类型与常量）
  # 拽进 TaskRunnerDO，而后者 import 'cloudflare:workers'（Workers 运行时内置模块）。
  # 单测在 Node 下跑，标记为 external 即可 —— 测试不会真的实例化 DO。
  # --loader 让面板的静态资源在单测里也当**字符串**导入（与 wrangler 的
  # Text 规则一致）。不配的话 esbuild 会因为不知道 .html/.css.txt 怎么处理而报错。
  ./node_modules/.bin/esbuild "$f" \
    --bundle --format=esm --platform=node \
    --external:cloudflare:workers \
    --loader:.html=text --loader:.css.txt=text --loader:.js.txt=text \
    --loader:.wasm=base64 --define:__MPY_WASM_BASE64__=true \
    --outfile="$OUT/$name.test.mjs" --log-level=warning
done

# COVERAGE=1 时输出 Node 内置覆盖率（PR8，只报告不设门禁：
# 打包后行号对应 .mjs，绝对值仅作趋势参考）。
if [ "${COVERAGE:-}" = "1" ]; then
  node --experimental-test-coverage --test "$OUT"/*.test.mjs
else
  node --test "$OUT"/*.test.mjs
fi
