/**
 * 测试共享 harness（PR8 去重）：把 node:sqlite 包成 DO SqlStorage 形状。
 * 此前 PR2/PR3/PR5/PR6 各抄一份 makeSql，形状漂移过；只留这一份。
 */
import { createRequire } from 'node:module'
import { migrate, type SqlStorage } from '../../src/store/db.ts'

const require = createRequire(import.meta.url)

export interface DatabaseSyncLike {
  prepare(query: string): {
    all(...bindings: unknown[]): unknown[]
    run(...bindings: unknown[]): { changes: number | bigint }
  }
}

export function makeSqlWithDump(): { sql: SqlStorage; dump: (table: string) => string } {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => DatabaseSyncLike
  }
  const db = new DatabaseSync(':memory:')
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (/^\s*select/i.test(query)) {
        const rows = db.prepare(query).all(...bindings)
        return { toArray: () => rows, rowsWritten: 0 }
      }
      const result = db.prepare(query).run(...bindings)
      return { toArray: () => [], rowsWritten: Number(result.changes) }
    },
  } as unknown as SqlStorage
  migrate(sql)
  return {
    sql,
    dump: (table: string) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()),
  }
}

export function makeSql(): SqlStorage {
  return makeSqlWithDump().sql
}
