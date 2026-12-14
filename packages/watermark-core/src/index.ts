export interface WatermarkLease {
  code: string
  signalId: string
  imageDataUrl: string
  width: number
  height: number
  algorithmVersion: 'lab-pair-1'
  issuedAt: string
  expiresAt: string
  displayText: string
  policyVersion: string
  layout: { density: 'standard'; opacity: number }
}

export function isWatermarkLease(value: unknown): value is WatermarkLease {
  if (!value || typeof value !== 'object') return false
  const lease = value as Partial<WatermarkLease>
  return typeof lease.code === 'string'
    && /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){4}$/.test(lease.code)
    && typeof lease.signalId === 'string' && /^[0-9a-f]{16}$/.test(lease.signalId)
    && typeof lease.imageDataUrl === 'string' && /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(lease.imageDataUrl)
    && lease.width === 160 && lease.height === 160
    && lease.algorithmVersion === 'lab-pair-1'
    && typeof lease.issuedAt === 'string' && Number.isFinite(Date.parse(lease.issuedAt))
    && typeof lease.expiresAt === 'string' && Number.isFinite(Date.parse(lease.expiresAt))
    && typeof lease.displayText === 'string' && lease.displayText.length <= 120
    && typeof lease.policyVersion === 'string'
    && lease.layout?.density === 'standard'
    && typeof lease.layout.opacity === 'number'
    && lease.layout.opacity >= 0.04 && lease.layout.opacity <= 0.25
}

const TILE_SIZE = 160
const MIN_MATCHING_BITS = 52
const MIN_BIT_CONTRAST = 2
const MIN_TILES_PER_GROUP = 3
const MIN_DOT_OBSERVATIONS = 2
const LUMINANCE_ROUNDING_EPSILON = 1e-6
const DOT_BACKGROUND_RADII = [3] as const
const EXTENDED_DOT_BACKGROUND_RADII = [3, 4] as const
const NBEX_DOT_OPACITY = 0.04
const NBEX_DOT_COLORS = [[16, 24, 32], [255, 255, 255]] as const

type TilePosition = { x: number; y: number }
type TileMeasurement = TilePosition & { score: number; matchingBits: number }
type LuminanceSampler = (x: number, y: number) => number
type GroupDifference = (tiles: TilePosition[], bit: number) => number | null
type Rgb = [number, number, number]
type DotFit = { error: number; contrast: number }

export type ExtractionResult = TileMeasurement & { status: 'matched' | 'uncertain' | 'not_detected'; recoveredSignalId: string | null }

function median(values: number[]) {
  values.sort((left, right) => left - right)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle]
}

const rgbLuminance = (r: number, g: number, b: number) => r * .2126 + g * .7152 + b * .0722
const leftDotX = (x: number, bit: number) => x + (bit % 8) * 20 + 5
const dotY = (y: number, bit: number) => y + 40 + Math.floor(bit / 8) * 16

function nearbyPhases(phase: TilePosition, offsets: number[]) {
  return offsets.flatMap(dy => offsets.map(dx => ({
    x: (phase.x + dx + TILE_SIZE) % TILE_SIZE,
    y: (phase.y + dy + TILE_SIZE) % TILE_SIZE,
  })))
}

export function extractCurrentSignal(pixels: Uint8ClampedArray, width: number, height: number, signalId: string): ExtractionResult {
  if (!/^[0-9a-f]{16}$/.test(signalId)) throw new Error('Invalid signal id')
  if (width < 640 || height < 360) return { status: 'uncertain', score: 0, matchingBits: 0, recoveredSignalId: null, x: 0, y: 0 }
  const bits = [...signalId].flatMap(ch => Number.parseInt(ch, 16).toString(2).padStart(4, '0').split('').map(Number))
  const luminance = (x: number, y: number) => {
    const p = (y * width + x) * 4
    return rgbLuminance(pixels[p], pixels[p + 1], pixels[p + 2])
  }
  function neighborhoodLuminance(x: number, y: number) {
    const samples = []
    for (let yy = y - 1; yy <= y + 1; yy++) {
      for (let xx = x - 1; xx <= x + 1; xx++) samples.push(luminance(xx, yy))
    }
    return median(samples)
  }

  function pixelPairDifference(x: number, y: number, bit: number, sample: LuminanceSampler) {
    const cx = leftDotX(x, bit)
    const cy = dotY(y, bit)
    return sample(cx + 10, cy) - sample(cx, cy)
  }

  function measureTile(x: number, y: number, sample = luminance): TileMeasurement {
    let total = 0
    let matchingBits = 0
    for (let bit = 0; bit < 64; bit++) {
      const delta = pixelPairDifference(x, y, bit, sample)
      const signed = bits[bit] ? delta : -delta
      total += signed
      if (signed > MIN_BIT_CONTRAST) matchingBits++
    }
    return { score: total / 64, matchingBits, x, y }
  }

  const passesMatchThreshold = ({ score, matchingBits }: TileMeasurement) => score >= 8 && matchingBits >= MIN_MATCHING_BITS

  function localBitsCompatible({ x, y }: TilePosition, sample = luminance) {
    for (let bit = 0; bit < 64; bit++) {
      const delta = pixelPairDifference(x, y, bit, sample)
      // A tie gives no local vote. The cross-tile median must resolve every bit.
      if (bits[bit] ? delta < 0 : delta > 0) return false
    }
    return true
  }

  function* alignedTiles(phase: TilePosition, includePartialTiles = false) {
    const startX = includePartialTiles && phase.x > 0 ? phase.x - TILE_SIZE : phase.x
    const startY = includePartialTiles && phase.y > 0 ? phase.y - TILE_SIZE : phase.y
    const requiredSize = includePartialTiles ? 1 : TILE_SIZE
    for (let y = startY; y + requiredSize <= height; y += TILE_SIZE) {
      for (let x = startX; x + requiredSize <= width; x += TILE_SIZE) yield { x, y }
    }
  }

  function confirmTwoTiles(phase: TilePosition, sample: LuminanceSampler) {
    let confirmedTile = false
    for (const { x, y } of alignedTiles(phase)) {
      const tile = measureTile(x, y, sample)
      if (!passesMatchThreshold(tile) || !localBitsCompatible(tile, sample)) continue
      if (confirmedTile) return tile
      confirmedTile = true
    }
    return null
  }

  function readRgb(x: number, y: number): Rgb {
    const p = (y * width + x) * 4
    return [pixels[p], pixels[p + 1], pixels[p + 2]]
  }

  function sampleDotContrast(x: number, y: number, referenceRadii: readonly number[]) {
    if (x < 0 || y < 0 || x >= width || y >= height) return null
    const color = readRgb(x, y)
    const axes: [Rgb, Rgb][] = []
    for (const radius of referenceRadii) {
      if (x >= radius && x + radius < width) axes.push([readRgb(x - radius, y), readRgb(x + radius, y)])
      if (y >= radius && y + radius < height) axes.push([readRgb(x, y - radius), readRgb(x, y + radius)])
    }
    const fits: [DotFit | null, DotFit | null] = [null, null]
    for (const [before, after] of axes) {
      if (before.some((value, i) => Math.abs(value - after[i]) > 2)) continue
      const background: Rgb = [(before[0] + after[0]) / 2, (before[1] + after[1]) / 2, (before[2] + after[2]) / 2]
      const contrast = rgbLuminance(...color) - rgbLuminance(...background)
      for (const [index, ink] of NBEX_DOT_COLORS.entries()) {
        // Allow one level of rounding error when testing the two rendered colors.
        const error = Math.max(...background.map((value, i) => Math.abs(color[i] - (value * (1 - NBEX_DOT_OPACITY) + ink[i] * NBEX_DOT_OPACITY))))
        if (error <= 1 && (fits[index] === null || error < fits[index].error)) fits[index] = { error, contrast }
      }
    }
    const [dark, light] = fits
    if (dark && light) return null
    return (dark ?? light)?.contrast ?? null
  }

  const rawGroupDifference: GroupDifference = (tiles, bit) =>
    median(tiles.map(({ x, y }) => pixelPairDifference(x, y, bit, luminance)))

  function dotResidual(x: number, y: number) {
    let center = 0
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) center += luminance(x + dx, y + dy)
    }
    const background = (luminance(x - 4, y) + luminance(x + 4, y) + luminance(x, y - 4) + luminance(x, y + 4)) / 4
    return center / 9 - background
  }

  function supportsLocalMatch(phase: TilePosition) {
    const tiles = [...alignedTiles(phase)]
    if (tiles.length < MIN_DOT_OBSERVATIONS) return false
    for (const sample of [luminance, dotResidual]) {
      const supported = bits.every((expected, bit) => {
        const delta = median(tiles.map(({ x, y }) => pixelPairDifference(x, y, bit, sample)))
        return (expected ? delta : -delta) > LUMINANCE_ROUNDING_EPSILON
      })
      if (supported) return true
    }
    return false
  }

  function correctedGroupDifference(tiles: TilePosition[], bit: number, referenceRadii: readonly number[] = DOT_BACKGROUND_RADII) {
    const left: number[] = []
    const right: number[] = []
    for (const { x, y } of tiles) {
      const cx = leftDotX(x, bit)
      const cy = dotY(y, bit)
      const first = sampleDotContrast(cx, cy, referenceRadii)
      const second = sampleDotContrast(cx + 10, cy, referenceRadii)
      if (first !== null) left.push(first)
      if (second !== null) right.push(second)
    }
    if (left.length < MIN_DOT_OBSERVATIONS || right.length < MIN_DOT_OBSERVATIONS) return null
    return median(right) - median(left)
  }

  function measureTileGroup(phase: TilePosition, tiles: TilePosition[], readDifference: GroupDifference): TileMeasurement | null {
    let total = 0
    let matchingBits = 0
    for (let bit = 0; bit < 64; bit++) {
      const delta = readDifference(tiles, bit)
      if (delta === null) return null
      const signed = bits[bit] ? delta : -delta
      if (!(signed > 0)) return null
      total += signed
      if (signed > MIN_BIT_CONTRAST) matchingBits++
    }
    const group = { ...phase, score: total / 64, matchingBits }
    return passesMatchThreshold(group) ? group : null
  }

  function confirmTileGroups(phase: TilePosition, readDifference: GroupDifference, { includePartialTiles = false } = {}) {
    const columns = Math.floor((width - phase.x) / TILE_SIZE)
    const rows = Math.floor((height - phase.y) / TILE_SIZE)
    if (columns * rows < 2 * MIN_TILES_PER_GROUP) return null

    const groups: [TilePosition[], TilePosition[]] = [[], []]
    for (const { x, y } of alignedTiles(phase, includePartialTiles)) {
      // Alternate the groups across rows and columns so each tile contributes to one result.
      const groupIndex = ((x - phase.x + y - phase.y) / TILE_SIZE) & 1
      groups[groupIndex].push({ x, y })
    }
    const first = measureTileGroup(phase, groups[0], readDifference)
    if (!first) return null
    const second = measureTileGroup(phase, groups[1], readDifference)
    if (!second) return null
    return first.score <= second.score ? first : second
  }

  let best: TileMeasurement = { score: -Infinity, matchingBits: 0, x: 0, y: 0 }
  for (let y = 0; y < TILE_SIZE && y + TILE_SIZE <= height; y++) {
    for (let x = 0; x < TILE_SIZE && x + TILE_SIZE <= width; x++) {
      const tile = measureTile(x, y)
      if (tile.matchingBits > best.matchingBits || (tile.matchingBits === best.matchingBits && tile.score > best.score)) {
        best = tile
      }
    }
  }

  if (passesMatchThreshold(best) && localBitsCompatible(best) && supportsLocalMatch(best)) {
    return { ...best, status: 'matched', recoveredSignalId: signalId }
  }

  if (best.matchingBits >= MIN_MATCHING_BITS) {
    const phases = nearbyPhases(best, [0, -1, 1])
    for (const sample of [luminance, neighborhoodLuminance]) {
      for (const phase of phases) {
        const tile = confirmTwoTiles(phase, sample)
        if (tile && supportsLocalMatch(phase)) return { ...tile, status: 'matched', recoveredSignalId: signalId }
      }
    }
    for (const readDifference of [rawGroupDifference, correctedGroupDifference]) {
      for (const phase of phases) {
        const group = confirmTileGroups(phase, readDifference)
        if (group) return { ...group, status: 'matched', recoveredSignalId: signalId }
      }
    }
    const cropPhases = nearbyPhases(best, [0, -1, 1, -2, 2])
    for (const referenceRadii of [DOT_BACKGROUND_RADII, EXTENDED_DOT_BACKGROUND_RADII]) {
      const readDifference: GroupDifference = (tiles, bit) => correctedGroupDifference(tiles, bit, referenceRadii)
      for (const phase of cropPhases) {
        const group = confirmTileGroups(phase, readDifference, { includePartialTiles: true })
        if (group) return { ...group, status: 'matched', recoveredSignalId: signalId }
      }
    }
  }

  const status = best.score >= 4 && best.matchingBits >= 42 ? 'uncertain' : 'not_detected'
  return { ...best, status, recoveredSignalId: null }
}
