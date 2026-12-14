<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import { extractCurrentSignal, type ExtractionResult, type WatermarkLease } from '../../../packages/watermark-core/src/index'

const props = defineProps<{ lease: WatermarkLease | null }>()
const enteredSignal = shallowRef('')
const manualSignal = computed(() => enteredSignal.value.trim().toLowerCase())
const expectedSignal = computed(() => manualSignal.value || (props.lease?.signalId ?? ''))
const canInspect = computed(() => /^[0-9a-f]{16}$/.test(expectedSignal.value))
const uploadedName = shallowRef('')
const extraction = shallowRef<ExtractionResult | null>(null)
const inspectionError = shallowRef('')
let inspectionRequest = 0

function clearInspection() {
  ++inspectionRequest
  uploadedName.value = ''
  extraction.value = null
  inspectionError.value = ''
}

watch(expectedSignal, clearInspection, { flush: 'sync' })
onBeforeUnmount(clearInspection)

async function inspectFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !canInspect.value) return

  clearInspection()
  const request = inspectionRequest
  const signalId = expectedSignal.value
  uploadedName.value = file.name
  try {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('仅接受 PNG、JPEG 或 WebP 图片')
    if (file.size > 20 * 1024 * 1024) throw new Error('图片不能超过 20 MiB')
    const bitmap = await createImageBitmap(file)
    try {
      if (request !== inspectionRequest) return
      if (bitmap.width * bitmap.height > 16_000_000) throw new Error('图片像素不能超过 1600 万')
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('无法读取图片像素')
      context.drawImage(bitmap, 0, 0)
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
      extraction.value = extractCurrentSignal(pixels.data, canvas.width, canvas.height, signalId)
    } finally {
      bitmap.close()
    }
  } catch (error) {
    if (request === inspectionRequest) inspectionError.value = error instanceof Error ? error.message : '图片提取失败'
  }
}
</script>

<template>
  <section id="image-check" class="panel lab-panel">
    <div class="panel-heading">
      <h3>截图水印自检</h3>
      <p id="signal-help">NBEX 截图请填入截图对应签发响应中的 <code>watermark.signalId</code>。留空时使用当前演示租约的标识。</p>
    </div>
    <label class="signal-field">
      待比对的水印标识
      <input v-model="enteredSignal" type="text" autocomplete="off" spellcheck="false"
        placeholder="16 位十六进制标识" aria-describedby="signal-help" :aria-invalid="!!manualSignal && !canInspect" />
    </label>
    <p v-if="manualSignal && !canInspect" class="status-message" role="alert">请输入 16 位十六进制标识。</p>
    <template v-if="lease && !manualSignal">
      <img class="watermark-preview" :src="lease.imageDataUrl" width="160" height="160" alt="当前演示水印图块" />
      <p>图块版本 {{ lease.algorithmVersion }} · 当前演示码 {{ lease.code }}</p>
    </template>
    <p>图片在浏览器本地处理，暂定最小尺寸 640×360 像素。</p>
    <label class="upload-label">
      上传页面原始截图自检
      <input type="file" accept="image/png,image/jpeg,image/webp" :disabled="!canInspect" @change="inspectFile" />
    </label>
    <p v-if="extraction" role="status">
      {{ uploadedName }}：{{ extraction.status === 'matched' ? (manualSignal ? '匹配输入的水印标识' : '匹配当前水印') : extraction.status === 'uncertain' ? '证据不足' : '未检出' }}；{{ extraction.recoveredSignalId ? `提取标识 ${extraction.recoveredSignalId}；` : '' }}检测分数 {{ extraction.score.toFixed(2) }}，匹配位 {{ extraction.matchingBits }}/64。
    </p>
    <p v-if="inspectionError" class="status-message" role="alert">{{ inspectionError }}</p>
  </section>
</template>

<style scoped>
.signal-field {
  display: grid;
  gap: 7px;
  max-width: 360px;
  margin-top: 18px;
  font-weight: 700;
}

.signal-field input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #cbdad2;
  border-radius: 5px;
  color: #183943;
}
</style>
