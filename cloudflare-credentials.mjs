import { createCipheriv,createDecipheriv,randomBytes } from 'node:crypto'
import { readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { db,folder } from './storage.mjs'

db.exec(`CREATE TABLE IF NOT EXISTS cloudflare_credentials (
  room INTEGER PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  sealed TEXT NOT NULL
)`)
const keyPath=join(folder,'.cloudflare-key')

function encryptionKey(create=false) {
  let key
  try { key=readFileSync(keyPath) }
  catch(error) {
    if(error.code!=='ENOENT'||!create)throw error
    try { writeFileSync(keyPath,randomBytes(32),{flag:'wx',mode:0o600}) }
    catch(conflict) { if(conflict.code!=='EEXIST')throw conflict }
    key=readFileSync(keyPath)
  }
  if(key.length!==32)throw Error('Cloudflare credential key has an invalid length')
  return key
}

const aad=room=>Buffer.from('xian:cloudflare:'+room)
export function cloudflareSaved(room) {
  return Boolean(db.prepare('SELECT 1 FROM cloudflare_credentials WHERE room=?').get(room))
}
export function setCloudflareCredentials(room,values) {
  const accountId=typeof values.accountId==='string'?values.accountId.trim().toLowerCase():''
  const token=typeof values.token==='string'?values.token.trim():''
  if(!/^[a-f0-9]{32}$/.test(accountId))throw Error('请输入 Cloudflare 的 32 位 Account ID')
  if(!/^[!-~]{20,512}$/.test(token))throw Error('请粘贴完整的 Workers AI API Token')
  const nonce=randomBytes(12)
  const cipher=createCipheriv('aes-256-gcm',encryptionKey(true),nonce)
  cipher.setAAD(aad(room))
  const payload=Buffer.concat([cipher.update(JSON.stringify({accountId,token}),'utf8'),cipher.final()])
  const sealed=Buffer.concat([nonce,cipher.getAuthTag(),payload]).toString('base64')
  db.prepare(`INSERT INTO cloudflare_credentials(room,sealed) VALUES(?,?)
    ON CONFLICT(room) DO UPDATE SET sealed=excluded.sealed`).run(room,sealed)
}

export function readCloudflareCredentials(room) {
  const row=db.prepare('SELECT sealed FROM cloudflare_credentials WHERE room=?').get(room)
  if(!row)return null
  const bytes=Buffer.from(row.sealed,'base64')
  const decipher=createDecipheriv('aes-256-gcm',encryptionKey(),bytes.subarray(0,12))
  decipher.setAAD(aad(room))
  decipher.setAuthTag(bytes.subarray(12,28))
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8'))
}

export function clearCloudflareCredentials(room) {
  db.prepare('DELETE FROM cloudflare_credentials WHERE room=?').run(room)
}
