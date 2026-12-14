import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createNbexServer } from '../nbex-server.mjs'

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

async function close(server) {
  if (server?.listening) await new Promise(resolve => server.close(resolve))
}

function assertCovertWatermark(watermark, dotSize = 3) {
  assert.equal(watermark.displayText, '')
  assert.equal(watermark.algorithmVersion, 'lab-pair-1')
  assert.equal(watermark.width, 160)
  assert.equal(watermark.height, 160)
  assert.deepEqual(watermark.layout, { density: 'standard', opacity: 0.04 })
  assert.match(watermark.code, /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){4}$/)
  assert.match(watermark.signalId, /^[0-9a-f]{16}$/)
  assert.match(watermark.imageDataUrl, /^data:image\/svg\+xml;base64,/)
  const svg = Buffer.from(watermark.imageDataUrl.split(',')[1], 'base64').toString('utf8')
  assert.doesNotMatch(svg, /<text\b|联调水印|内部资料/)
  assert.ok(!svg.includes(watermark.code))
  const dots = svg.match(/<rect\b[^>]*\/>/g)
  assert.equal(dots?.length, 128)
  const offset = Math.floor(dotSize / 2)
  for (const [index, dot] of dots.entries()) {
    const bit = Math.floor(index / 2)
    const x = (bit % 8) * 20 + 5 + (index % 2) * 10 - offset
    const y = 40 + Math.floor(bit / 8) * 16 - offset
    assert.ok(dot.includes(`x="${x}" y="${y}" width="${dotSize}" height="${dotSize}"`))
    assert.match(dot, /opacity="0\.04"/)
  }
}

test('API-key signing does not require an NBEX token and retains tenant-scoped verification', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nbex-watermark-'))
  const webOrigin = 'http://localhost:5173'
  const verifyPermission = 'test_watermark_verify'
  const apiKey = 'fixture-gateway-key-for-local-tests-only'
  const users = {
    employee: { sysUser: { userId: '781352592718350081', tenantId: 1 }, permissions: [] },
    auditor: { sysUser: { userId: 2, tenantId: 1 }, permissions: [verifyPermission] },
    other: { sysUser: { userId: 3, tenantId: 2 }, permissions: [verifyPermission] },
  }
  const gateway = createServer((req, res) => {
    assert.equal(req.url, '/admin/user/info')
    const token = req.headers.authorization?.split(' ')[1]
    const identity = Object.hasOwn(users, token) ? users[token] : undefined
    res.writeHead(identity ? 200 : 401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(identity ? { code: 0, data: identity } : { code: 1 }))
  })
  let server
  try {
    const userInfoUrl = `${await listen(gateway)}/admin/user/info`
    const options = { webOrigin, userInfoUrl, verifyPermission, apiKey, preview5px: true, dbPath: join(directory, 'test.sqlite') }
    server = createNbexServer(options)
    let base = await listen(server)
    const post = (path, token, tenant = 1, body, origin = webOrigin) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'TENANT-ID': String(tenant), 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const leases = '/api/watermark/v1/leases'
    const verify = '/api/watermark/v1/verify'
    assert.equal((await post(leases)).status, 401)
    assert.equal((await post(leases, 'employee')).status, 401)
    assert.equal((await post('/api/demo/login')).status, 404)

    const sign = headers => fetch(`${base}${leases}`, { method: 'POST', headers })
    const identityHeaders = {
      'X-Watermark-Subject': users.employee.sysUser.userId,
      'X-Watermark-Tenant': '1',
    }
    assert.equal((await sign({ ...identityHeaders, 'X-Watermark-Api-Key': 'wrong' })).status, 401)
    assert.equal((await sign({ 'X-Watermark-Api-Key': apiKey })).status, 400)
    const response = await sign({ ...identityHeaders, 'X-Watermark-Api-Key': apiKey })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const { watermark } = await response.json()
    assertCovertWatermark(watermark)
    assert.equal(watermark.subjectId, undefined)

    await close(server)
    server = createNbexServer(options)
    base = await listen(server)
    const query = { code: watermark.code, caseId: 'CASE-NBEX-001' }
    assert.equal((await post(verify, 'employee', 1, query)).status, 403)
    assert.equal((await post(verify, 'auditor', 2, query)).status, 403)
    assert.equal((await post(verify, 'other', 2, query)).status, 404)
    const result = await post(verify, 'auditor', 1, query)
    assert.equal(result.status, 200)
    const { match } = await result.json()
    assert.equal(match.subjectId, users.employee.sysUser.userId)
    assert.equal(match.resourceId, 'nbex-management')
    assert.equal(match.code, watermark.code)
  } finally {
    await close(server)
    await close(gateway)
    await rm(directory, { recursive: true, force: true })
  }
})

test('test signing accepts configured origins without tokens and reports POST on GET', async () => {
  const options = { leaseMode: 'local-test', webOrigin: 'http://127.0.0.1:5174', dbPath: ':memory:' }
  const lanOrigins = ['http://192.168.10.36:5174', 'http://192.168.10.36:8810']
  assert.throws(() => createNbexServer({ ...options, lanOrigin: 'http://8.8.8.8:5174' }), /private IPv4/)
  const server = createNbexServer({ ...options, lanOrigin: lanOrigins.join(', ') })
  try {
    const base = await listen(server)
    const post = (path, origin) => fetch(`${base}/api/watermark/v1/${path}`, { method: 'POST', headers: { Origin: origin } })
    for (const origin of ['http://127.0.0.1:5174', 'http://localhost:5174', ...lanOrigins]) {
      const result = await post('leases', origin)
      assert.equal(result.status, 200)
      const { watermark } = await result.json()
      assertCovertWatermark(watermark)
    }
    assert.equal((await post('leases', 'http://localhost:5173')).status, 403)
    assert.equal((await post('leases', 'http://192.168.10.37:5174')).status, 403)
    assert.equal((await post('leases', 'http://192.168.10.36:5175')).status, 403)
    assert.equal((await post('leases', 'https://example.test')).status, 403)
    assert.equal((await post('verify', 'http://127.0.0.1:5174')).status, 403)
    const getResult = await fetch(`${base}/api/watermark/v1/leases`)
    assert.equal(getResult.status, 405)
    assert.equal(getResult.headers.get('allow'), 'POST')
    assert.equal((await getResult.json()).error.code, 'METHOD_NOT_ALLOWED')
  } finally {
    await close(server)
  }
})

test('local preview signs the selected dot size at 4% opacity', async t => {
  const webOrigin = 'http://127.0.0.1:5174'
  const options = { leaseMode: 'local-test', preview5px: true, webOrigin, dbPath: ':memory:' }
  assert.throws(() => createNbexServer({ ...options, previewDotSize: 6 }), /WM_NBEX_PREVIEW_DOT_SIZE/)
  for (const [label, config, expected] of [['legacy preview', options, 5], ['4px preview', { ...options, previewDotSize: 4 }, 4]]) {
    await t.test(label, async () => {
      const server = createNbexServer(config)
      try {
        const base = await listen(server)
        const response = await fetch(base + '/api/watermark/v1/leases', { method: 'POST', headers: { Origin: webOrigin } })
        assert.equal(response.status, 200)
        assertCovertWatermark((await response.json()).watermark, expected)
      } finally {
        await close(server)
      }
    })
  }
})
