# Makes the near trees' bark, tex/bark2.jpg (seamless, 1024 px): red/green = slope, blue = height
# (0 deep crack .. 1 top of a plate). The game colours it (barkDetail in gfx.js).
# Run: python tools/make_bark.py
import os, numpy as np
from PIL import Image
N = 1024
rng = np.random.default_rng(5)
y, x = np.mgrid[0:N, 0:N] / N

def noise(fx, fy, seed):
    """Smooth seamless noise, fx by fy cells."""
    g = np.random.default_rng(seed).random((fy, fx)); u, v = x * fx, y * fy
    i, j = u.astype(int), v.astype(int); a, b = u - i, v - j
    a, b = a * a * (3 - 2 * a), b * b * (3 - 2 * b); i1, j1 = (i + 1) % fx, (j + 1) % fy
    return (g[j, i] * (1 - a) + g[j, i1] * a) * (1 - b) + (g[j1, i] * (1 - a) + g[j1, i1] * a) * b

ss = lambda a, b, t: (lambda k: k * k * (3 - 2 * k))(np.clip((t - a) / (b - a), 0, 1))
def at(img, u, v):
    """Read a seamless picture at shifted places."""
    X, Y = (u % 1) * N, (v % 1) * N; i, j = X.astype(int), Y.astype(int); a, b = X - i, Y - j
    i %= N; j %= N; i1, j1 = (i + 1) % N, (j + 1) % N
    return (img[j, i] * (1 - a) + img[j, i1] * a) * (1 - b) + (img[j1, i] * (1 - a) + img[j1, i1] * a) * b

# Long rough ridges that split and join up the trunk: cracks run where a stretched noise
# crosses its middle, their edges torn by finer noise
rough = 0.5 * noise(40, 24, 1) + 0.3 * noise(90, 50, 2) + 0.2 * noise(200, 110, 3) - 0.5
u = x + 0.05 * (noise(4, 3, 4) - 0.5) + 0.022 * rough
v = y + 0.03 * (noise(12, 6, 5) - 0.5) + 0.04 * rough
def ridges(n, amp, seed, torn):
    """n ridges up the trunk, wandering sideways by amp ridges, so neighbours lean together and apart."""
    w = 0.65 * noise(4, 3, seed) + 0.35 * noise(9, 7, seed + 1) - 0.5
    return np.abs(np.sin(np.pi * (n * x + amp * w * 2 + torn * rough)))
one, two = ridges(11, 1.5, 21, 0.75), ridges(11, 1.7, 31, 0.75)
deep = ss(0.02, 0.62, one) * (0.35 + 0.65 * ss(0.0, 0.42, two))
step = noise(22, 26, 41) + 0.5 * rough                         # ridges broken into plates
split = 1 - ss(0.0, 0.05, np.abs(step - 0.5)) * 1.0
grain = 0.5 * noise(150, 22, 8) + 0.3 * noise(256, 60, 9) + 0.2 * noise(256, 230, 10)
h = 0.72 * deep - 0.16 * split * deep + 0.20 * (grain - 0.4) + 0.16 * rough
h = np.clip((h - np.percentile(h, 0.5)) / (np.percentile(h, 99.5) - np.percentile(h, 0.5)), 0, 1)
gx = (np.roll(h, -1, 1) - np.roll(h, 1, 1)) * 5.5; gy = (np.roll(h, -1, 0) - np.roll(h, 1, 0)) * 5.5
l = np.sqrt(gx ** 2 + gy ** 2 + 1)
out = np.stack([-gx / l * 0.5 + 0.5, gy / l * 0.5 + 0.5, h], -1)
p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tex", "bark2.jpg")
Image.fromarray((np.clip(out, 0, 1) * 255).astype(np.uint8)).save(p, quality=90, subsampling=0)
print(os.path.getsize(p), "height mean %.2f" % h.mean())
