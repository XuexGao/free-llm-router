/**
 * `scripts/check-bundle.mjs` 的类型声明。
 *
 * ## 为什么需要这个文件
 *
 * `tests/check-bundle.test.ts` 直接 import 那个 `.mjs` 来测**真实实现**
 * （而不是复刻一份算法）。但 `.mjs` 没有类型声明，TS 会把它当成隐式 `any`
 * ⇒ `npm run typecheck` 的测试配置报 TS7016，而本项目**禁止用 `any` 糊弄**。
 *
 * ⇒ 给脚本补声明。文件放在 `.mjs` 旁边、后缀 `.d.mts`，`moduleResolution:
 *   bundler` 会自动把它匹配到 `check-bundle.mjs` 上，不需要改 tsconfig 的
 *   `include`（被 import 的文件本身会被纳入编译图）。
 */

/** 总包体积上限（KiB）。 */
export declare const MAX_TOTAL_KIB: number

/** gzip 后体积上限（KiB）。 */
export declare const MAX_GZIP_KIB: number

/** `spawnSync` 需要的「命令 + 参数」二元组。 */
export interface WranglerCommand {
  command: string
  args: string[]
}

/** `resolveWranglerCommand` 的可选项。 */
export interface ResolveOptions {
  /** 本模块的 URL（默认 `import.meta.url`；测试可传假值）。 */
  scriptUrl?: string
  /** 备用查找根（默认 `process.cwd()`；测试可传无效目录）。 */
  cwd?: string
}

/** 解析「怎么启动 wrangler」（优先 node + 项目内 wrangler.js）。 */
export declare function resolveWranglerCommand(options?: ResolveOptions): WranglerCommand

/** wrangler 输出里的体积（KiB）。 */
export interface BundleSize {
  totalKiB: number
  gzipKiB: number
}

/** 从 wrangler 输出解析体积；解析不了返回 `undefined`。 */
export declare function parseBundleSize(output: string): BundleSize | undefined

/** 是否在预算内（等于上限算通过）。 */
export declare function withinBudget(
  size: BundleSize,
  limits?: { total: number; gzip: number },
): boolean

/** CLI 主流程；返回退出码。 */
export declare function main(): number

/** 是否被当作脚本直接执行（按 argv[1] 的文件名判）。 */
export declare function isDirectInvocation(argv?: string[]): boolean