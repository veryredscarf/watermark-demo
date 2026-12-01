$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$sourcePath = (Resolve-Path 'tests/fixtures/original-chrome154.png').Path
$source = [System.Drawing.Bitmap]::new($sourcePath)
$jpeg = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
$nodeCode = @'
import { readFileSync } from 'node:fs'
import { extractCurrentSignal } from './packages/watermark-core/src/index.ts'
const [path, variant, widthText, heightText] = process.argv.slice(2)
const width = Number(widthText), height = Number(heightText)
const bgra = readFileSync(path)
const pixels = new Uint8ClampedArray(bgra.length)
for (let i = 0; i < bgra.length; i += 4) {
  pixels[i] = bgra[i + 2]
  pixels[i + 1] = bgra[i + 1]
  pixels[i + 2] = bgra[i]
  pixels[i + 3] = bgra[i + 3]
}
const { status, score, matchingBits, recoveredSignalId, x, y } =
  extractCurrentSignal(pixels, width, height, '49e350bb53366479')
console.log(JSON.stringify({ variant, width, height, status, score, matchingBits, recoveredSignalId, x, y }))
'@
$rawPath = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString() + '.bgra')
function Invoke-Detection([string]$Variant, [System.Drawing.Bitmap]$Bitmap) {
    $width = $Bitmap.Width
    $height = $Bitmap.Height
    $rectangle = [System.Drawing.Rectangle]::new(0, 0, $width, $height)
    $data = $Bitmap.LockBits($rectangle, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $bytes = [byte[]]::new($width * $height * 4)
        for ($row = 0; $row -lt $height; $row++) {
            $rowAddress = [IntPtr]::Add($data.Scan0, $row * $data.Stride)
            [Runtime.InteropServices.Marshal]::Copy($rowAddress, $bytes, ($row * $width * 4), ($width * 4))
        }
    } finally { $Bitmap.UnlockBits($data) }
    [IO.File]::WriteAllBytes($rawPath, $bytes)
    $nodeCode | node --import tsx --input-type=module - $rawPath $Variant $width $height
    if ($LASTEXITCODE) { throw "extractCurrentSignal failed: $LASTEXITCODE" }
}

try {
    Invoke-Detection 'original' $source
    foreach ($quality in 90, 75, 60) {
        $stream = [IO.MemoryStream]::new()
        $params = [System.Drawing.Imaging.EncoderParameters]::new(1)
        $params.Param[0] = [System.Drawing.Imaging.EncoderParameter]::new([System.Drawing.Imaging.Encoder]::Quality, [long]$quality)
        try {
            $source.Save($stream, $jpeg, $params)
            $stream.Position = 0
            $decoded = [System.Drawing.Bitmap]::new($stream)
            try { Invoke-Detection "jpeg-$quality" $decoded } finally { $decoded.Dispose() }
        } finally { $params.Dispose(); $stream.Dispose() }
    }
    foreach ($scale in 0.85, 0.75) {
        $resized = [System.Drawing.Bitmap]::new([int]($source.Width * $scale), [int]($source.Height * $scale))
        try {
            $graphics = [System.Drawing.Graphics]::FromImage($resized)
            try {
                $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $graphics.DrawImage($source, 0, 0, $resized.Width, $resized.Height)
            } finally { $graphics.Dispose() }
            Invoke-Detection "resize-$scale" $resized
        } finally { $resized.Dispose() }
    }
} finally {
    $source.Dispose()
    if (Test-Path -LiteralPath $rawPath) { Remove-Item -LiteralPath $rawPath }
}
