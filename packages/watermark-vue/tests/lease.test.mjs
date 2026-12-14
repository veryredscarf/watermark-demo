import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, shallowRef } from 'vue'
import { useWatermarkLease } from '../src/useWatermarkLease.ts'

test('late responses cannot restore leases from a previous identity', async () => {
  const scope = effectScope()
  const identity = shallowRef(null)
  const requests = []
  const { lease, unavailable } = scope.run(() => useWatermarkLease(identity, signal => new Promise(resolve => {
    requests.push({ signal, resolve })
  })))
  const tile = {
    imageDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
    width: 160,
    height: 160,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  }

  try {
    assert.equal(requests.length, 0)
    identity.value = 1
    identity.value = 2
    assert.equal(requests[0].signal.aborted, true)
    requests[0].resolve(tile)
    await Promise.resolve()
    assert.equal(lease.value, null)

    requests[1].resolve(tile)
    await Promise.resolve()
    assert.deepEqual(lease.value, tile)
    assert.equal(unavailable.value, false)
    identity.value = null
    assert.equal(requests[1].signal.aborted, true)
    assert.equal(lease.value, null)
  } finally {
    scope.stop()
  }
})
