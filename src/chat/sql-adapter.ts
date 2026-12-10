/**
 * SQL 适配器：把两种真实实现包成 {@link SqlLike}。
 *
 * ## 为什么需要适配（而不是让 `chat/sql.ts` 直接依赖平台类型）
 *
 * 平台 `DurableObjectStorage['sql'].exec()` 返回的是**游标对象**
 * （要调 `.toArray()` 才拿到行），而 `node:sqlite` 的 `prepare().all()` 直接返回数组。
 * 两者的**调用形状不同**，但 SQL 语句本身完全一致。
 *
 * ⇒ 把差异收在这一个文件里，`chat/sql.ts` 只管写 SQL。
 * 单测因此能跑**真实的 SQL**（而不是 mock 掉整个存储层）—— 那正是本项目
 * 反复强调的「断言要打在真实实现上」。
 */

import type { SqlLike } from './sql.js'

/**
 * 平台实现的适配。
 *
 * ⚠️ 平台 `exec` 的绑定值类型是 `SqlStorageValue`，而本层用 `unknown`。
 * 这里在**边界处**做一次断言：调用方传的都是 string/number/null，不会传函数或对象。
 * 不在运行时逐个校验 —— 那会在每个查询上加分支，而类型系统已经足够。
 */
export function doSqlAdapter(sql: DurableObjectStorage['sql']): SqlLike {
  return {
    exec<T>(query: string, ...bindings: unknown[]): T[] {
      const cursor = sql.exec(query, ...(bindings as SqlStorageValue[]))
      // ⚠️ 用 `toArray()` 而不是 `.one()`：`.one()` 在 0 行时**抛异常**
      //（本项目已踩过这个坑，见 `store/db.ts` 的 `firstRow`）。
      return cursor.toArray() as T[]
    },
  }
}

/** 平台侧绑定值的类型（只为上面的断言服务）。 */
type SqlStorageValue = string | number | bigint | ArrayBuffer | boolean | null

/**
 * `node:sqlite` 的适配（**仅单测**）。
 *
 * 入参故意写成结构性类型，避免 `src/` 里出现对 `node:sqlite` 的静态依赖
 * （Workers 上没有这个模块，静态 import 会让 bundler 失败）。
 */
export interface NodeSqliteLike {
  exec(query: string): void
  prepare(query: string): { all(...bindings: unknown[]): unknown[] }
}

/**
 * 把 `node:sqlite` 的 `DatabaseSync` 包成本项目的 `SqlLike`。
 *
 * ⚠️ 无参数语句的两种可能：DDL（`CREATE TABLE`）与 `SELECT COUNT(*)`。
 * `node:sqlite` 的 `prepare('CREATE ...')` 会**抛错**（它只接受可返回结果的语句），
 * 故这里先试 `prepare().all()`，失败再退回 `exec()`。
 * 判据不是「是不是 SELECT」—— 那要靠字符串嗅探，而试错法没有这个脆弱性。
 */
export function nodeSqlAdapter(db: NodeSqliteLike): SqlLike {
  return {
    exec<T>(query: string, ...bindings: unknown[]): T[] {
      if (bindings.length > 0) return db.prepare(query).all(...bindings) as T[]
      try {
        return db.prepare(query).all() as T[]
      } catch {
        db.exec(query)
        return []
      }
    },
  }
}
