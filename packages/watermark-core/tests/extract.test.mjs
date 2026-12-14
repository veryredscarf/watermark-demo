import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCurrentSignal } from '../src/index.ts'

const FIRST_TILE_X = 27
const FIRST_TILE_Y = 49
const TILE_SIZE = 160

function sample(signalId, watermarked, { width = 640, height = 360, obscuredTileColumns = [], obscuredColors = [219, 231] } = {}) {
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < pixels.length; i += 4) { pixels[i] = 230; pixels[i + 1] = 230; pixels[i + 2] = 230; pixels[i + 3] = 255 }
  if (watermarked) {
    const bits = [...signalId].flatMap(ch => Number.parseInt(ch, 16).toString(2).padStart(4, '0').split(''))
    for (let tileY = FIRST_TILE_Y; tileY < height; tileY += TILE_SIZE) for (let tileX = FIRST_TILE_X; tileX < width; tileX += TILE_SIZE) {
      for (let bit = 0; bit < 64; bit++) {
        const x = tileX + (bit % 8) * 20
        const y = tileY + 32 + Math.floor(bit / 8) * 16
        const obscured = tileY === FIRST_TILE_Y && obscuredTileColumns.includes(tileX) && bit === 7
        const darkOnLeft = obscured ? bits[bit] !== '1' : bits[bit] === '1'
        const [darkValue, lightValue] = obscured ? obscuredColors : [219, 231]
        for (const [offset, dark] of [[2, darkOnLeft], [12, !darkOnLeft]]) {
          for (let yy = y + 5; yy < y + 11 && yy < height; yy++) for (let xx = x + offset; xx < x + offset + 6 && xx < width; xx++) {
            const value = dark ? darkValue : lightValue
            const p = (yy * width + xx) * 4
            pixels[p] = pixels[p + 1] = pixels[p + 2] = value
          }
        }
      }
    }
  }
  return { pixels, width, height }
}

function swapSamplePair({ pixels, width }, tileX, tileY, bit, column, row) {
  const x = tileX + (bit % 8) * 20 + column + 2
  const y = tileY + Math.floor(bit / 8) * 16 + row + 37
  const left = (y * width + x) * 4
  const right = left + 10 * 4
  const leftValue = pixels[left]
  const rightValue = pixels[right]
  pixels.fill(rightValue, left, left + 3)
  pixels.fill(leftValue, right, right + 3)
}

function detect({ pixels, width, height }, id) {
  return extractCurrentSignal(pixels, width, height, id)
}

test('640×360 原图可提取当前实验图块；无水印不误匹配', () => {
  const id = '0123456789abcdef'
  const positive = sample(id, true)
  const matched = extractCurrentSignal(positive.pixels, positive.width, positive.height, id)
  assert.equal(matched.status, 'matched')
  assert.equal(matched.recoveredSignalId, id)
  assert.notEqual(extractCurrentSignal(positive.pixels, positive.width, positive.height, 'fedcba9876543210').status, 'matched')
  const negative = sample(id, false)
  assert.equal(extractCurrentSignal(negative.pixels, negative.width, negative.height, id).status, 'not_detected')
})

test('低于暂定最小尺寸时返回证据不足', () => {
  assert.equal(extractCurrentSignal(new Uint8ClampedArray(320 * 180 * 4), 320, 180, '0123456789abcdef').status, 'uncertain')
})

test('首个候选有误时以两个同相位完整图块确认标识', () => {
  const id = '0123456789abcdef'
  const obscured = sample(id, true, { obscuredTileColumns: [27] })
  const matched = extractCurrentSignal(obscured.pixels, obscured.width, obscured.height, id)
  assert.equal(matched.status, 'matched')
  assert.equal(matched.recoveredSignalId, id)
  assert.equal(matched.matchingBits, 64)
  assert.ok(matched.x >= 160)
  assert.notEqual(extractCurrentSignal(obscured.pixels, obscured.width, obscured.height, '0123456789abcdee').status, 'matched')

  const insufficient = sample(id, true, { obscuredTileColumns: [27, 187] })
  const uncertain = extractCurrentSignal(insufficient.pixels, insufficient.width, insufficient.height, id)
  assert.equal(uncertain.status, 'uncertain')
  assert.equal(uncertain.recoveredSignalId, null)
})

test('局部翻转同一位不能使错误标识匹配整页', () => {
  const original = '0123456789abcdef'
  const flipped = '0023456789abcdef'
  for (const columns of [[27], [187, 347]]) {
    const image = sample(original, true, { width: 1120, height: 690, obscuredTileColumns: columns })
    assert.equal(detect(image, original).recoveredSignalId, original)
    const wrong = detect(image, flipped)
    assert.notEqual(wrong.status, 'matched')
    assert.equal(wrong.recoveredSignalId, null)
  }
})

test('首个候选分数低但相位可靠时仍复核其他图块', () => {
  const id = '0123456789abcdef'
  const lowScore = { obscuredTileColumns: [27], obscuredColors: [0, 255] }
  const obscured = sample(id, true, lowScore)
  const matched = extractCurrentSignal(obscured.pixels, obscured.width, obscured.height, id)
  assert.equal(matched.status, 'matched')
  assert.equal(matched.recoveredSignalId, id)
  assert.equal(matched.matchingBits, 64)
  assert.ok(matched.x >= 160)

  const insufficient = sample(id, true, { ...lowScore, obscuredTileColumns: [27, 187] })
  const uncertain = extractCurrentSignal(insufficient.pixels, insufficient.width, insufficient.height, id)
  assert.equal(uncertain.status, 'uncertain')
  assert.ok(uncertain.score < 8)
  assert.equal(uncertain.recoveredSignalId, null)
})

test('相邻像素复核避开重复落在采样列上的竖线', () => {
  const id = '0123456789abcdef'
  const image = sample(id, true, { obscuredTileColumns: [FIRST_TILE_X] })
  for (const tileX of [FIRST_TILE_X + TILE_SIZE, FIRST_TILE_X + 2 * TILE_SIZE]) {
    for (let row = 0; row < 6; row++) swapSamplePair(image, tileX, FIRST_TILE_Y, 7, 0, row)
  }
  const result = detect(image, id)
  assert.equal(result.status, 'matched')
  assert.equal(result.recoveredSignalId, id)
  assert.equal(result.x % TILE_SIZE, FIRST_TILE_X - 2)
  assert.notEqual(detect(image, '0123456789abcdee').status, 'matched')
})

test('区域中位数恢复每个采样位置里零散的像素错误', () => {
  const id = '0123456789abcdef'
  const image = sample(id, true)
  for (let tileX = FIRST_TILE_X; tileX + TILE_SIZE <= image.width; tileX += TILE_SIZE) {
    for (let row = 0; row < 6; row++) {
      for (let column = 0; column < 6; column++) {
        swapSamplePair(image, tileX, FIRST_TILE_Y, row * 6 + column, column, row)
      }
    }
  }
  const result = detect(image, id)
  assert.equal(result.status, 'matched')
  assert.equal(result.recoveredSignalId, id)
  assert.equal(result.matchingBits, 64)
  assert.notEqual(detect(image, '0123456789abcdee').status, 'matched')
})

test('跨图块汇总需两组独立读出完整标识', () => {
  const id = '0123456789abcdef'
  function obstructDifferentBits(height) {
    const image = sample(id, true, { height })
    let bit = 0
    for (let tileY = FIRST_TILE_Y; tileY + TILE_SIZE <= height; tileY += TILE_SIZE) {
      for (let tileX = FIRST_TILE_X; tileX + TILE_SIZE <= image.width; tileX += TILE_SIZE) {
        for (let row = 0; row < 6; row++) {
          for (let column = 0; column < 6; column++) {
            swapSamplePair(image, tileX, tileY, bit, column, row)
          }
        }
        bit++
      }
    }
    return image
  }

  const full = obstructDifferentBits(530)
  const result = detect(full, id)
  assert.equal(result.status, 'matched')
  assert.equal(result.recoveredSignalId, id)
  assert.equal(result.matchingBits, 64)
  assert.ok(result.x < TILE_SIZE && result.y < TILE_SIZE)
  assert.notEqual(detect(full, '0123456789abcdee').status, 'matched')

  const insufficient = detect(obstructDifferentBits(360), id)
  assert.equal(insufficient.status, 'uncertain')
  assert.equal(insufficient.recoveredSignalId, null)
})

function denseListSample(id, height, {
  width = 640,
  phaseX = FIRST_TILE_X,
  phaseY = FIRST_TILE_Y,
  includeEdges = false,
  shadedBackground = 200,
  unstableBackground = () => false,
} = {}) {
  const bits = BigInt('0x' + id).toString(2).padStart(64, '0')
  const image = sample(id, false, { width, height })
  const paint = (x, y, color) => {
    if (x >= 0 && x < width && y >= 0 && y < height) image.pixels.set(color, (y * width + x) * 4)
  }
  const firstIndex = includeEdges ? -1 : 0
  const requiredSize = includeEdges ? 1 : TILE_SIZE
  for (let row = firstIndex; phaseY + row * TILE_SIZE + requiredSize <= height; row++) {
    for (let column = firstIndex; phaseX + column * TILE_SIZE + requiredSize <= width; column++) {
      for (let bit = 0; bit < 64; bit++) {
        const centerX = phaseX + column * TILE_SIZE + bit % 8 * 20 + 5
        const centerY = phaseY + row * TILE_SIZE + Math.floor(bit / 8) * 16 + 40
        for (const side of [0, 1]) {
          const dotX = centerX + side * 10
          const shaded = bit === 7 && side === 1
          const slope = shaded && unstableBackground(column, row) ? 2 : 0
          const backgroundAt = (x, y) => shaded ? Math.min(255, shadedBackground + slope * (x - dotX + y - centerY)) : 230
          if (shaded) {
            for (let yy = centerY - 4; yy <= centerY + 4; yy++) {
              for (let xx = dotX - 4; xx <= dotX + 4; xx++) {
                const value = backgroundAt(xx, yy)
                paint(xx, yy, [value, value, value])
              }
            }
          }
          const dark = Number(bits[bit]) === 1 - side
          const palette = dark ? [16, 24, 32] : [255, 255, 255]
          for (let yy = centerY - 1; yy <= centerY + 1; yy++) {
            for (let xx = dotX - 1; xx <= dotX + 1; xx++) {
              const color = palette.map(channel => Math.round(backgroundAt(xx, yy) * 0.96 + channel * 0.04))
              paint(xx, yy, color)
            }
          }
        }
      }
    }
  }
  return image
}

test('两组都能校正重复底色时读出密集列表暗码', () => {
  const id = '0123456789abcdef'
  const source = denseListSample(id, 530)
  const result = detect(source, id)
  assert.equal(result.status, 'matched')
  assert.equal(result.recoveredSignalId, id)
  assert.equal(result.matchingBits, 64)
  assert.notEqual(detect(source, '0123456789abcdee').status, 'matched')
  assert.equal(detect(denseListSample(id, 360), id).status, 'uncertain')
})

test('补充边缘可见点后两组分别确认同一个完整标识', () => {
  const id = '0023456789abcdef'
  const options = {
    width: 660,
    phaseX: 150,
    phaseY: 61,
    shadedBackground: 245,
    unstableBackground: (column, row) => column >= 0 && column < 3 && row >= 0 && row < 3 && (row !== 0 || column >= 2),
  }
  const censored = denseListSample(id, 570, options)
  assert.notEqual(detect(censored, id).status, 'matched')

  const withEdges = denseListSample(id, 570, { ...options, includeEdges: true })
  const result = detect(withEdges, id)
  assert.equal(result.status, 'matched')
  assert.equal(result.recoveredSignalId, id)
  assert.equal(result.matchingBits, 64)
  assert.notEqual(detect(withEdges, '0023456789abcdee').status, 'matched')
})

test('扩大底色参考避开重复经过水印点附近的边线', () => {
  const id = '0023456789abcdef'
  const image = denseListSample(id, 530, { shadedBackground: 245, includeEdges: true })
  const stroke = (x, y, value) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return
    const offset = (y * image.width + x) * 4
    image.pixels.fill(value, offset, offset + 3)
  }
  for (let y = FIRST_TILE_Y - TILE_SIZE; y < image.height; y += TILE_SIZE) {
    for (let x = FIRST_TILE_X - TILE_SIZE; x < image.width; x += TILE_SIZE) {
      const cx = x + 7 * 20 + 15
      const cy = y + 40
      for (const across of [-1, 0, 1]) {
        for (const distance of [2, 3]) {
          stroke(cx - distance, cy + across, 225)
          stroke(cx + distance, cy + across, 255)
          stroke(cx + across, cy - distance, 225)
          stroke(cx + across, cy + distance, 255)
        }
      }
    }
  }

  const result = detect(image, id)
  assert.equal(result.status, 'matched')
  assert.equal(result.recoveredSignalId, id)
  assert.equal(result.matchingBits, 64)
  assert.notEqual(detect(image, '0023456789abcdee').status, 'matched')
})
