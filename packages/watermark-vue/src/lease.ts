export interface WatermarkTile {
  imageDataUrl: string
  width: number
  height: number
  expiresAt: string
}

export function isWatermarkTile(value: unknown): value is WatermarkTile {
  if (!value || typeof value !== 'object') return false
  const tile = value as Partial<WatermarkTile>
  return typeof tile.imageDataUrl === 'string'
    && /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(tile.imageDataUrl)
    && typeof tile.width === 'number' && Number.isInteger(tile.width) && tile.width > 0
    && typeof tile.height === 'number' && Number.isInteger(tile.height) && tile.height > 0
    && typeof tile.expiresAt === 'string' && Number.isFinite(Date.parse(tile.expiresAt))
}
