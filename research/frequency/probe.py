"""Run from repository root: python research/frequency/probe.py (numpy, Pillow, Chromium)."""
import hashlib
import argparse
import json
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, __version__ as pillow_version
from codec import PEAK_ALPHA, SEED, decode, luminance, make_tile

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "artifacts/runtime/frequency-042"
IDS = {"light": "9c7536a0ef294bd1", "dark": "24d6903fe7138bc5"}


def check_vectors(peak_alpha):
    for value in ["0000000000000000", "ffffffffffffffff", "aaaaaaaaaaaaaaaa",
                  IDS["dark"], IDS["light"], "9c7536a0ef294bd0"]:
        rgba = make_tile(value, peak_alpha)
        # Composite on white as in an ordinary page and supply only RGB to decode().
        gray = 255 - np.where(rgba[:, :, 0] == 0, rgba[:, :, 3], 0)
        for shift in [(0, 0), (19, 47)]:
            rgb = np.repeat(np.roll(gray, shift, axis=(0, 1))[:, :, None], 3, axis=2)
            if decode(rgb)["candidate"] != value:
                raise RuntimeError(f"T0 failed: {value}, {shift}")
    if decode(np.full((256, 256, 3), 255))["candidate"] is not None:
        raise RuntimeError("Blank vector accepted")


def browser_path():
    paths = [os.getenv("WM_CHROME_PATH"), shutil.which("chromium"),
             shutil.which("google-chrome"), "C:/Program Files/Google/Chrome/Application/chrome.exe"]
    return next(Path(p) for p in paths if p and Path(p).is_file())


def render(out, browser, theme, variant, source, scroll=False):
    stem = f"{theme}-{variant}"
    dark = theme == "dark"
    bg, fg, stripe, line = (("#20242a", "#e8ecf2", "#262c32", "#46505a") if dark else
                             ("#ffffff", "#232830", "#f6f8fa", "#dce1e6"))
    rows = "".join(f"<tr><td>NB-{i:04}</td><td>模拟仓库 {1+i%4}</td><td>测试物料 {300+i*7}</td>"
                   f"<td>在库</td><td>{20+i}</td></tr>" for i in range(30))
    layer = f"background-image:url('{source}')" if source else ""
    html = f"""<!doctype html><meta charset=utf-8><style>
    *{{box-sizing:border-box}}body{{margin:0;background:{bg};color:{fg};font:15px sans-serif}}
    header{{background:#3059ce;color:white;padding:14px 22px}}main{{margin:24px 36px}}
    table{{border-collapse:collapse;width:100%;text-align:left}}td,th{{padding:7px;border:1px solid {line}}}
    tr:nth-child(even){{background:{stripe}}}aside{{position:fixed;inset:0;pointer-events:none;{layer}}}
    </style><header>NB · 模拟工作区</header><main><h2>库存明细</h2>
    <p>仓库名称　　所有仓库</p><table><tr><th>序号<th>仓库<th>货品名称<th>状态<th>数量</tr>
    {rows}</table></main><aside aria-hidden=true></aside>"""
    if scroll:
        html += "<script>addEventListener('load', () => window.scrollTo(0,320))</script>"
    page = out / f"{stem}.html"
    page.write_text(html, encoding="utf-8")
    target = out / f"{stem}.png"
    # Capture into a new directory so stale screenshots cannot pass a rerun.
    with tempfile.TemporaryDirectory() as temp:
        shot = Path(temp) / "shot.png"
        subprocess.run([str(browser), "--headless=new", "--disable-gpu", "--no-first-run",
                        "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=1366,768",
                        "--virtual-time-budget=1500", f"--user-data-dir={temp}/profile",
                        f"--screenshot={shot}", page.as_uri()], check=True, capture_output=True, timeout=50)
        shutil.copyfile(shot, target)
    with Image.open(target) as im:
        if im.size != (1366, 768):
            raise RuntimeError(f"Unexpected viewport: {im.size}")
        return np.asarray(im.convert("RGB"))


def measure(reference, image):
    a, b = luminance(reference), luminance(image)
    def blocks(x):
        h, w = x.shape
        return x[:h//8*8, :w//8*8].reshape(h//8, 8, w//8, 8)
    x, y = blocks(a), blocks(b)
    axes = (1, 3)
    mx, my = x.mean(axes), y.mean(axes)
    cov = (x*y).mean(axes) - mx*my
    ssim = ((2*mx*my+6.5025)*(2*cov+58.5225) /
            ((mx**2+my**2+6.5025)*(x.var(axes)+y.var(axes)+58.5225)))
    patch = np.abs((a-b)[65:115, 620:1220])
    return {"ssim8": round(float(ssim.mean()), 6), "blank_max_delta": round(float(patch.max()), 3)}


def dot_url(signal):
    script = """import {createWatermarkImage} from './apps/api/watermark-image.mjs';
    console.log(createWatermarkImage({signalId:process.argv[2],showText:false,opacity:.04,dotSize:4}).imageDataUrl)"""
    result = subprocess.run(["node", "--input-type=module", "-", signal], input=script,
                            cwd=ROOT, capture_output=True, check=True, text=True).stdout.strip()
    if not result.startswith("data:image/svg+xml;base64,"):
        raise RuntimeError("Dot baseline returned no SVG")
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--peak-alpha", type=int, choices=[2, 3], default=PEAK_ALPHA)
    peak_alpha = parser.parse_args().peak_alpha
    out = OUT / f"alpha-{peak_alpha}"
    out.mkdir(parents=True, exist_ok=True)
    check_vectors(peak_alpha)
    browser = browser_path()
    reports, originals = {}, {}
    passed = True
    for theme, expected in IDS.items():
        tile = f"{theme}-tile.png"
        Image.fromarray(make_tile(expected, peak_alpha)).save(out/tile)
        clean = render(out, browser, theme, "clean", None)
        for variant, src in [("clean", None), ("dot", dot_url(expected)), ("fft", tile)]:
            image = clean if variant == "clean" else render(out, browser, theme, variant, src)
            result = decode(image)
            metrics = measure(clean, image)
            truth = expected if variant == "fft" else None
            ok = result["candidate"] == truth
            if variant == "dot" and np.array_equal(clean, image):
                raise RuntimeError("Dot baseline is identical to clean screenshot")
            if variant == "fft":
                originals[theme] = image
                ok = ok and metrics["ssim8"] >= 0.995
            passed &= ok
            reports[f"{theme}-{variant}"] = dict(result, **metrics, ok=bool(ok))
    if passed:
        for theme, image in originals.items():
            crop = image[53:413, 37:677]
            Image.fromarray(crop).save(out/f"{theme}-crop.png")
            result = decode(crop)
            ok = result["candidate"] == IDS[theme]
            reports[f"{theme}-crop"] = dict(result, ok=ok)
            passed &= ok
            scrolled = render(out, browser, theme, "scroll", f"{theme}-tile.png", scroll=True)
            if np.array_equal(scrolled, image):
                raise RuntimeError("Scroll did not change the viewport")
            result = decode(scrolled)
            ok = result["candidate"] == IDS[theme]
            reports[f"{theme}-scroll"] = dict(result, ok=ok)
            passed &= ok
    files = {name: hashlib.sha256((out/f"{name}.png").read_bytes()).hexdigest() for name in reports}
    report = dict(seed=SEED, peak_alpha=peak_alpha, python=platform.python_version(), numpy=np.__version__,
                  pillow=pillow_version, t0="12 positive vectors and 1 blank passed", samples=reports, hashes=files)
    (out/"results.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    # Conceal the variant names during visual review, show all images at natural size.
    rng = np.random.default_rng(SEED + 1)
    orders = {theme: list(rng.permutation(["clean", "dot", "fft"])) for theme in IDS}
    preview = """<!doctype html><html lang="zh-CN"><meta charset=utf-8><title>阅读对照</title>
    <style>body{margin:0;font:16px system-ui}nav{padding:12px;background:#efefef;position:sticky;top:0}
    button,select{padding:4px 16px;margin-left:8px}button[aria-pressed=true]{font-weight:bold}
    img{display:block}</style><nav><select aria-label="主题" id="theme"><option value="light">浅色</option>
    <option value="dark">深色</option></select><span id="choices"></span></nav><img id="shot" alt="库存明细截图">
    <script>const orders=ORDERS;let index=0;const buttons=['A','B','C'].map((label,i)=>{
    const b=document.createElement('button');b.textContent=label;b.onclick=()=>{index=i;show()};
    choices.append(b);return b});function show(){shot.src=theme.value+'-'+orders[theme.value][index]+'.png';
    buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)))}theme.onchange=show;show()</script></html>"""
    (out/"review.html").write_text(preview.replace("ORDERS", json.dumps(orders)), encoding="utf-8")
    print(json.dumps(reports))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
