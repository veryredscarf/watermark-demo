"""Development-only FFT carrier and blind decoder. Public layout, no lease lookup."""
import numpy as np

SIZE = 256
PILOTS = 48
COPIES = 6
PEAK_ALPHA = 3
SEED = 20261215

def layout():
    rng = np.random.default_rng(SEED)
    pool = [(y % SIZE, x) for y in range(-40, 41) for x in range(1, 41)
            if y and 12**2 <= x*x + y*y <= 40**2]
    selected = rng.choice(len(pool), PILOTS + 64 * COPIES, replace=False)
    y, x = np.array([pool[i] for i in selected]).T
    phase = np.exp(2j * np.pi * rng.random(len(selected)))
    return y, x, phase


def make_tile(signal_id, peak_alpha=PEAK_ALPHA):
    bits = np.unpackbits(np.frombuffer(bytes.fromhex(signal_id), dtype=np.uint8))
    if bits.size != 64:
        raise ValueError("Expected a 64-bit signal")
    y, x, phase = layout()
    spectrum = np.zeros((SIZE, SIZE // 2 + 1), dtype=complex)
    signs = np.r_[np.ones(PILOTS), np.repeat(2.0 * bits - 1, COPIES)]
    spectrum[y, x] = signs * phase
    field = np.fft.irfft2(spectrum, s=(SIZE, SIZE))
    # Clip rare peaks so a single outlier does not set the contrast of the tile.
    strength = np.clip(field / (2 * field.std()), -1, 1)
    tile = np.empty((SIZE, SIZE, 4), dtype=np.uint8)
    tile[:, :, :3] = np.where(strength[:, :, None] > 0, 255, 0)
    tile[:, :, 3] = np.rint(peak_alpha * np.abs(strength))
    return tile


def luminance(rgb):
    return np.asarray(rgb, dtype=float) @ np.array([0.2126, 0.7152, 0.0722])


def decode(rgb):
    gray = luminance(rgb)
    h, w = gray.shape
    if min(h, w) < SIZE:
        return {"candidate": None, "reason": "too small"}
    # Limit influence of text edges before combining corresponding pixels.
    surround = sum(np.roll(gray, shift, axis=axis)
                   for shift in (-4, 4) for axis in (0, 1)) / 4
    residual = np.clip(gray - surround, -3, 3)
    rows, cols = (h + SIZE - 1) // SIZE, (w + SIZE - 1) // SIZE
    padded = np.full((rows * SIZE, cols * SIZE), np.nan)
    padded[:h, :w] = residual
    folded = np.nanmedian(padded.reshape(rows, SIZE, cols, SIZE), axis=(0, 2))
    y, x, phase = layout()
    spectrum = np.fft.rfft2(folded)
    coefficients = spectrum[y, x]
    normalized = coefficients / np.maximum(np.abs(coefficients), 1e-9)
    locator = np.zeros_like(spectrum)
    locator[y[:PILOTS], x[:PILOTS]] = normalized[:PILOTS] * phase[:PILOTS].conj()
    correlation = np.fft.irfft2(locator, s=(SIZE, SIZE))
    dy, dx = np.unravel_index(np.argmax(correlation), correlation.shape)
    peak = float((correlation.max() - correlation.mean()) / max(correlation.std(), 1e-12))
    aligned = normalized * np.exp(2j * np.pi * (y * dy + x * dx) / SIZE)
    votes = ((aligned * phase.conj()).real[PILOTS:] > 0).reshape(64, COPIES).sum(axis=1)
    confident = int(np.minimum(votes, COPIES - votes).max()) <= 2
    candidate = np.packbits(votes > COPIES // 2).tobytes().hex()
    return {"candidate": candidate if confident and peak >= 6 else None,
            "peak": round(peak, 2), "min_votes": int(np.maximum(votes, COPIES-votes).min()),
            "shift_yx": [int(dy), int(dx)]}
