#!/usr/bin/env node
// DO 备份导出/解密校验（PR8）。
// 用法：
//   BASE_URL=https://api.example.com API_KEY=... BACKUP_PASSPHRASE=... \
//     node scripts/do-export.mjs [realm=cn] [out=do-export.enc]
//   BACKUP_PASSPHRASE=... node scripts/do-export.mjs --decrypt do-export.enc
// 快照含凭据密文，文件再以口令 AES-256-GCM 加密（scrypt 派生）；
// 口令与 CREDENTIAL_KEY 必须分开保管，丢任一都无法恢复（见 DEPLOY.md）。
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const pass = process.env.BACKUP_PASSPHRASE ?? ''
if (pass.length < 16) {
  console.error('BACKUP_PASSPHRASE 至少 16 字符')
  process.exit(1)
}
const derive = (salt) => scryptSync(pass, salt, 32)

if (process.argv[2] === '--decrypt') {
  const raw = JSON.parse(readFileSync(process.argv[3], 'utf8'))
  const decipher = createDecipheriv('aes-256-gcm', derive(Buffer.from(raw.salt, 'base64')), Buffer.from(raw.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(raw.tag, 'base64'))
  const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()])
  const snap = JSON.parse(plain.toString('utf8'))
  console.log(`解密校验通过：realm=${snap.realm} accounts=${snap.snapshot.accounts.length} credentials=${snap.snapshot.credentials.length}`)
  process.exit(0)
}

const base = (process.env.BASE_URL ?? '').replace(/\/$/, '')
const apiKey = process.env.API_KEY ?? ''
if (!base || !apiKey) {
  console.error('需要 BASE_URL 与 API_KEY 环境变量')
  process.exit(1)
}
const realm = process.argv[2] === 'global' ? 'global' : 'cn'
const out = process.argv[3] ?? `do-export-${realm}.enc`
const res = await fetch(`${base}/admin/backup/export?realm=${realm}`, {
  method: 'POST',
  headers: { authorization: `Bearer ${apiKey}` },
})
if (!res.ok) {
  console.error(`导出失败 HTTP ${res.status}`)
  process.exit(1)
}
const payload = Buffer.from(JSON.stringify(await res.json()), 'utf8')
const salt = randomBytes(16)
const iv = randomBytes(12)
const cipher = createCipheriv('aes-256-gcm', derive(salt), iv)
const data = Buffer.concat([cipher.update(payload), cipher.final()])
writeFileSync(out, JSON.stringify({
  version: 1,
  salt: salt.toString('base64'),
  iv: iv.toString('base64'),
  tag: cipher.getAuthTag().toString('base64'),
  data: data.toString('base64'),
}, null, 2), { mode: 0o600 })
console.log(`已写加密备份 ${out}（${payload.length} 字节明文快照）`)
