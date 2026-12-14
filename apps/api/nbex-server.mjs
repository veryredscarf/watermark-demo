import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { isIPv4 } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStorage } from './storage.mjs'
import { formatCode, issueWatermark, normalizeCode, recordWatermarkAudit, watermarkSchema } from './watermark-lease.mjs'

const RESOURCE_ID = 'nbex-management'
const LOCAL_RESOURCE_ID = 'nbex-local-test'
const ISSUE = '/api/watermark/v1/leases'
const VERIFY = '/api/watermark/v1/verify'
const hashKey = value => createHash('sha256').update(value).digest()
const isLoopback = host => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)

function isPrivateIPv4(host) {
  if (!isIPv4(host)) return false
  const [first, second] = host.split('.').map(Number)
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
}

function browserOrigin(value) {
  try {
    const origin = new URL(value)
    if (['http:', 'https:'].includes(origin.protocol) && origin.origin === value) return origin
  } catch { /* Missing or malformed Origin. */ }
  return null
}

function parseLanOrigins(value) {
  const origins = new Set()
  for (const entry of (value ?? '').split(',')) {
    const candidate = entry.trim()
    if (!candidate) continue
    const origin = browserOrigin(candidate)
    if (!origin || !isPrivateIPv4(origin.hostname)) {
      throw new Error('WM_NBEX_LAN_ORIGIN must contain HTTP or HTTPS origins with private IPv4 addresses')
    }
    origins.add(origin.origin)
  }
  return origins
}

function matchesLocalOrigin(value, expected) {
  const actual = browserOrigin(value)
  return actual && isLoopback(actual.hostname) && actual.protocol === expected.protocol && actual.port === expected.port
}

function identifier(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null
  return (typeof value === 'string' || typeof value === 'number') && /^[a-zA-Z0-9_:@.-]{1,128}$/.test(String(value))
    ? String(value)
    : null
}

async function readVerification(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2048) return null
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return null }
}

export function createNbexServer({ leaseMode = 'api-key', preview5px = false, previewDotSize = preview5px ? 5 : 3, apiKey, userInfoUrl, webOrigin, lanOrigin, verifyPermission, dbPath, now = Date.now }) {
  if (!['api-key', 'local-test'].includes(leaseMode)) throw new Error('WM_NBEX_LEASE_MODE must be api-key or local-test')
  const localTest = leaseMode === 'local-test'
  if (localTest && ![3, 4, 5].includes(previewDotSize)) throw new Error('WM_NBEX_PREVIEW_DOT_SIZE must be 3, 4 or 5')
  const origin = browserOrigin(webOrigin)
  if (localTest && (!origin || !isLoopback(origin.hostname))) throw new Error('Local testing requires a loopback WEB_ORIGIN')
  const lanOrigins = localTest ? parseLanOrigins(lanOrigin) : null
  if (!localTest && (typeof apiKey !== 'string' || !/^[\x21-\x7e]{32,256}$/.test(apiKey))) {
    throw new Error('WM_NBEX_API_KEY must contain 32 to 256 printable non-space characters')
  }
  const expectedKey = localTest ? null : hashKey(apiKey)
  const upstream = verifyPermission ? new URL(userInfoUrl) : null
  if (upstream && ((upstream.protocol !== 'https:' && !(isLoopback(upstream.hostname) && upstream.protocol === 'http:')) || upstream.username || upstream.password || upstream.search || upstream.hash)) {
    throw new Error('WM_NBEX_USERINFO_URL must be an HTTPS user-info URL or an HTTP loopback URL')
  }
  if (verifyPermission && !origin) throw new Error('Verification requires a valid WEB_ORIGIN')
  const db = openStorage(dbPath)
  db.exec(watermarkSchema)
  const attempts = new Map()
  let windowStart = 0

  const server = createServer(async (req, res) => {
    const requestId = randomUUID()
    const send = (status, body) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Request-Id': requestId,
      })
      res.end(JSON.stringify(body))
    }
    const fail = (status, code, message) => send(status, { error: { code, message }, requestId })
    const pathname = req.url?.split('?')[0]
    if (pathname !== ISSUE && pathname !== VERIFY) return fail(404, 'NOT_FOUND', '接口不存在')
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST 请求')
    }
    let subjectId
    let tenantId
    let permissions
    if (pathname === ISSUE && localTest) {
      const requestOrigin = req.headers.origin
      const allowedOrigin = matchesLocalOrigin(requestOrigin, origin) || lanOrigins.has(requestOrigin)
      if (!isLoopback(req.socket.remoteAddress) || !allowedOrigin) {
        return fail(403, 'INVALID_ORIGIN', '请求来源与配置的联调地址不符')
      }
      subjectId = 'local-test-user'
      tenantId = 'local-test-tenant'
    } else if (pathname === ISSUE) {
      const suppliedKey = req.headers['x-watermark-api-key']
      if (typeof suppliedKey !== 'string' || suppliedKey.length > 256 || !timingSafeEqual(hashKey(suppliedKey), expectedKey)) {
        return fail(401, 'INVALID_API_KEY', '服务端 API Key 无效')
      }
      subjectId = identifier(req.headers['x-watermark-subject'])
      tenantId = identifier(req.headers['x-watermark-tenant'])
      if (!subjectId || !tenantId) return fail(400, 'INVALID_IDENTITY', '缺少已认证的主体或租户')
    } else {
      if (!verifyPermission) return fail(403, 'FORBIDDEN', '未启用可见码核验')
      if (req.headers.origin !== origin.origin) return fail(403, 'INVALID_ORIGIN', '请求来源无效')
      const authorization = req.headers.authorization
      const selectedTenant = identifier(req.headers['tenant-id'])
      if (typeof authorization !== 'string' || authorization.length > 8192 || !/^Bearer \S+$/i.test(authorization)) {
        return fail(401, 'UNAUTHENTICATED', '请先登录 NBEX')
      }
      if (!selectedTenant) return fail(400, 'INVALID_TENANT', '缺少有效的租户上下文')

      let identity
      try {
        const response = await fetch(upstream, {
          headers: { Authorization: authorization, 'TENANT-ID': selectedTenant, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        })
        if ([401, 403, 424, 426].includes(response.status)) return fail(401, 'UNAUTHENTICATED', 'NBEX 登录已失效或当前租户不可用')
        if (!response.ok) return fail(502, 'IDENTITY_UNAVAILABLE', 'NBEX 身份服务暂不可用')
        identity = await response.json()
      } catch {
        return fail(502, 'IDENTITY_UNAVAILABLE', 'NBEX 身份服务暂不可用')
      }
      const account = identity?.data?.sysUser
      subjectId = identifier(account?.userId ?? account?.id)
      tenantId = identifier(account?.tenantId)
      if (identity?.code !== 0 || !subjectId) return fail(401, 'UNAUTHENTICATED', 'NBEX 登录身份未通过校验')
      if (tenantId !== selectedTenant) return fail(403, 'TENANT_MISMATCH', 'NBEX 返回的租户与当前租户不一致')
      permissions = identity.data.permissions
    }

    const timestamp = now()
    const at = new Date(timestamp).toISOString()
    const audit = (type, fields = {}) => recordWatermarkAudit(db, type, at, { requestId, subjectId, tenantId, ...fields })
    try {
      if (timestamp - windowStart >= 60_000) {
        windowStart = timestamp
        attempts.clear()
      }
      const key = JSON.stringify([pathname, tenantId, subjectId])
      const count = attempts.get(key) ?? 0
      if (count >= 30) return fail(429, 'RATE_LIMITED', '水印请求过于频繁')
      attempts.set(key, count + 1)

      if (pathname === ISSUE) {
        const alias = localTest ? '联调水印' : '内部资料'
        const resourceId = localTest ? LOCAL_RESOURCE_ID : RESOURCE_ID
        const watermark = issueWatermark(db, { id: subjectId, tenantId, alias }, resourceId, timestamp, {
          showText: false,
          opacity: 0.04,
          dotSize: localTest ? previewDotSize : 3,
        })
        return send(200, { watermark })
      }

      if (!Array.isArray(permissions) || !permissions.includes(verifyPermission)) {
        audit('verify_denied')
        return fail(403, 'FORBIDDEN', '没有水印核验权限')
      }
      const body = await readVerification(req)
      const raw = normalizeCode(body?.code)
      const caseId = body?.caseId
      if (!raw || typeof caseId !== 'string' || !/^[A-Z0-9-]{4,40}$/.test(caseId)) {
        audit('verify_invalid')
        return fail(400, 'INVALID_INPUT', '核验输入无效')
      }
      const row = db.prepare('SELECT * FROM leases WHERE raw = ? AND resource_id = ?').get(raw, RESOURCE_ID)
      const codeHash = createHash('sha256').update(raw).digest('hex')
      if (!row || row.tenant_id !== tenantId) {
        audit(row ? 'verify_cross_tenant' : 'verify_not_found', { caseId, codeHash })
        return fail(404, 'NOT_FOUND', '未找到可核验记录')
      }
      audit('verify_match', { caseId, codeHash, accessEventId: row.access_event_id })
      return send(200, { match: {
        code: formatCode(raw), tenantId, subjectId: row.subject_id, resourceId: row.resource_id,
        issuedAt: row.issued_at, expiresAt: row.expires_at, accessEventId: row.access_event_id,
      } })
    } catch {
      return fail(503, 'STORAGE_UNAVAILABLE', '水印签发或核验存储暂不可用')
    }
  })
  server.on('close', () => db.close())
  return server
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 4174)
  const host = process.env.WM_NBEX_HOST ?? '127.0.0.1'
  const leaseMode = process.env.WM_NBEX_LEASE_MODE ?? 'api-key'
  if (leaseMode === 'local-test' && (!isLoopback(host) || process.env.NODE_ENV === 'production')) {
    throw new Error('Local testing requires a loopback listener outside production')
  }
  const server = createNbexServer({
    leaseMode,
    preview5px: process.env.WM_NBEX_PREVIEW_5PX === '1',
    previewDotSize: process.env.WM_NBEX_PREVIEW_DOT_SIZE === undefined ? undefined : Number(process.env.WM_NBEX_PREVIEW_DOT_SIZE),
    apiKey: process.env.WM_NBEX_API_KEY,
    userInfoUrl: process.env.WM_NBEX_USERINFO_URL,
    webOrigin: process.env.WEB_ORIGIN,
    lanOrigin: process.env.WM_NBEX_LAN_ORIGIN,
    verifyPermission: process.env.WM_NBEX_VERIFY_PERMISSION,
    dbPath: process.env.WM_NBEX_DB_PATH ?? resolve(leaseMode === 'local-test' ? 'artifacts/runtime/nbex-watermark-local.sqlite' : 'artifacts/runtime/nbex-watermark.sqlite'),
  })
  server.listen(port, host, () => {
    process.stdout.write(`NBEX watermark API (${leaseMode}) listening on ${host}:${port}\n`)
  })
}
