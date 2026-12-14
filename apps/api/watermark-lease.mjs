import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createWatermarkImage } from './watermark-image.mjs'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const LEASE_MS = 5 * 60 * 1000

export const watermarkSchema = 'CREATE TABLE IF NOT EXISTS leases (raw TEXT PRIMARY KEY, signal_id TEXT UNIQUE NOT NULL, tenant_id TEXT NOT NULL, subject_id TEXT NOT NULL, alias TEXT NOT NULL, resource_id TEXT NOT NULL, access_event_id TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL)'

function encodeBase32(bytes) {
  let buffer = 0
  let bits = 0
  let result = ''
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      result += ALPHABET[(buffer >>> bits) & 31]
    }
    buffer &= (1 << bits) - 1
  }
  if (bits > 0) result += ALPHABET[(buffer << (5 - bits)) & 31]
  return result
}

export function formatCode(raw) {
  return raw.match(/.{1,4}/g).join('-')
}

export function normalizeCode(value) {
  if (typeof value !== 'string') return null
  const raw = value.toUpperCase().replaceAll('-', '')
  return /^[A-Z2-7]{20}$/.test(raw) ? raw : null
}

export function recordWatermarkAudit(db, type, at, detail) {
  db.prepare('INSERT INTO audit_events (id, type, at, detail) VALUES (?, ?, ?, ?)').run(randomUUID(), type, at, JSON.stringify(detail))
}

export function issueWatermark(db, user, resourceId, timestamp, { showText = true, opacity, dotSize } = {}) {
  const raw = encodeBase32(randomBytes(12))
  const signalId = randomBytes(8).toString('hex')
  const issuedAt = new Date(timestamp).toISOString()
  const expiresAt = new Date(timestamp + LEASE_MS).toISOString()
  const accessEventId = randomUUID()
  const code = formatCode(raw)
  const image = createWatermarkImage({ signalId, code, alias: user.alias, showText, opacity, dotSize })
  const displayText = showText ? (user.displayText ?? `内部资料 · ${user.alias}`) : ''

  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('INSERT INTO leases (raw, signal_id, tenant_id, subject_id, alias, resource_id, access_event_id, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(raw, signalId, user.tenantId, user.id, user.alias, resourceId, accessEventId, issuedAt, expiresAt)
    recordWatermarkAudit(db, 'lease_issued', issuedAt, { accessEventId, codeHash: createHash('sha256').update(raw).digest('hex') })
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* Preserve the original storage failure. */ }
    throw error
  }
  return { code, issuedAt, expiresAt, displayText, policyVersion: 'lab-v1', ...image }
}
