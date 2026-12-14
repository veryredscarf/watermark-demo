import { readonly, shallowRef, watch, type Ref } from 'vue'
import { isWatermarkTile, type WatermarkTile } from './lease'

export function useWatermarkLease(
  scope: Readonly<Ref<string | number | null>>,
  loadLease: (signal: AbortSignal) => Promise<unknown>,
) {
  const lease = shallowRef<WatermarkTile | null>(null)
  const unavailable = shallowRef(false)

  watch(scope, (current, _, onCleanup) => {
    lease.value = null
    unavailable.value = false
    if (current === null) return

    const request = new AbortController()
    let renewTimer: ReturnType<typeof setTimeout> | undefined
    let expiryTimer: ReturnType<typeof setTimeout> | undefined
    onCleanup(() => {
      request.abort()
      clearTimeout(renewTimer)
      clearTimeout(expiryTimer)
    })

    async function renew() {
      try {
        const tile = await loadLease(request.signal)
        if (request.signal.aborted) return
        if (!isWatermarkTile(tile)) throw new Error('Invalid watermark image')
        const remaining = Date.parse(tile.expiresAt) - Date.now()
        if (remaining <= 0) throw new Error('Expired watermark image')
        lease.value = tile
        unavailable.value = false
        clearTimeout(expiryTimer)
        expiryTimer = setTimeout(() => {
          lease.value = null
          unavailable.value = true
        }, remaining)
        renewTimer = setTimeout(renew, Math.max(1000, remaining - 30_000))
      } catch {
        if (request.signal.aborted) return
        clearTimeout(expiryTimer)
        lease.value = null
        unavailable.value = true
        renewTimer = setTimeout(renew, 15_000)
      }
    }

    void renew()
  }, { immediate: true, flush: 'sync' })

  return { lease: readonly(lease), unavailable: readonly(unavailable) }
}
