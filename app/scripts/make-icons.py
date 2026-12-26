"""드로버 앱 아이콘·스플래시 생성기
원본: app/assets/logo-1024.png (1024x1024, 흰 배경, 크롬 crook 심볼 — 2026-12-19 확정안 3번)
만드는 것:
  iOS     — AppIcon 1024 (투명 없음), 스플래시 2732 정사각
  Android — 적응형 아이콘 전경(108dp), 일반/원형 아이콘(48dp), 스플래시(세로·가로)
사용: python3 app/scripts/make-icons.py   (Pillow 필요)
"""
import os, math
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
SRC = os.path.join(APP, "assets", "logo-1024.png")
RES = os.path.join(APP, "android", "app", "src", "main", "res")
IOS = os.path.join(APP, "ios", "App", "App", "Assets.xcassets")
WHITE = (255, 255, 255)

logo = Image.open(SRC).convert("RGB")
assert logo.size == (1024, 1024)

# 심볼(흰 배경이 아닌 부분)의 가장 먼 점까지 거리 → 원형 안전 영역에 맞출 때 사용
gray = logo.convert("L")
px = gray.load()
dmax = 0
for y in range(0, 1024, 2):
    for x in range(0, 1024, 2):
        if px[x, y] < 235:
            dmax = max(dmax, math.hypot(x - 511.5, y - 511.5))
print("심볼 최대 반경(px, 원본 기준):", round(dmax))

def scaled(size):
    return logo.resize((size, size), Image.LANCZOS)

def on_white(canvas_w, canvas_h, logo_px):
    c = Image.new("RGB", (canvas_w, canvas_h), WHITE)
    l = scaled(logo_px)
    c.paste(l, ((canvas_w - logo_px) // 2, (canvas_h - logo_px) // 2))
    return c

def fit_circle(canvas, radius_ratio):
    """심볼이 canvas 중심 기준 반지름(radius_ratio*canvas) 안에 들어가도록 로고 크기 계산"""
    k = (radius_ratio * canvas) / dmax          # 원본 → 캔버스 배율
    return min(canvas, int(round(1024 * k)))

# ---------- iOS ----------
logo.save(os.path.join(IOS, "AppIcon.appiconset", "AppIcon-512@2x.png"))  # RGB, 투명 없음
splash = on_white(2732, 2732, 640)
for n in ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]:
    splash.save(os.path.join(IOS, "Splash.imageset", n))

# ---------- Android: 적응형 아이콘 전경 (108dp, 안전 원 지름 66dp) ----------
for d, s in {"mdpi": 108, "hdpi": 162, "xhdpi": 216, "xxhdpi": 324, "xxxhdpi": 432}.items():
    canvas = Image.new("RGBA", (s, s), (255, 255, 255, 0))
    lp = fit_circle(s, (33 / 108) * 0.92)
    canvas.paste(scaled(lp).convert("RGBA"), ((s - lp) // 2, (s - lp) // 2))
    canvas.save(os.path.join(RES, f"mipmap-{d}", "ic_launcher_foreground.png"))

# ---------- Android: 일반(둥근 사각) · 원형 아이콘 (48dp, 안드로이드 7 이하용) ----------
for d, s in {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
    big = s * 4
    lp = fit_circle(big, 0.40)
    base = on_white(big, big, lp)
    # 둥근 사각
    m = Image.new("L", (big, big), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, big - 1, big - 1], radius=int(big * 0.18), fill=255)
    sq = base.convert("RGBA"); sq.putalpha(m)
    sq.resize((s, s), Image.LANCZOS).save(os.path.join(RES, f"mipmap-{d}", "ic_launcher.png"))
    # 원형
    m2 = Image.new("L", (big, big), 0)
    ImageDraw.Draw(m2).ellipse([0, 0, big - 1, big - 1], fill=255)
    rd = base.convert("RGBA"); rd.putalpha(m2)
    rd.resize((s, s), Image.LANCZOS).save(os.path.join(RES, f"mipmap-{d}", "ic_launcher_round.png"))

# ---------- Android: 스플래시 ----------
for folder in os.listdir(RES):
    p = os.path.join(RES, folder, "splash.png")
    if os.path.exists(p):
        w, h = Image.open(p).size
        on_white(w, h, int(min(w, h) * 0.45)).save(p)

# ---------- 스토어용 ----------
out = os.path.join(APP, "assets", "store")
os.makedirs(out, exist_ok=True)
logo.resize((512, 512), Image.LANCZOS).save(os.path.join(out, "play-icon-512.png"))   # 구글 플레이 등록정보용
print("완료")
