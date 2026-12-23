# Builds tex/sprigs.png: a 4x2 sheet of small leafy sprigs for the near trees.
# Cells 0-3 broad leaves, 4-6 narrow drooping leaves, 7 a bare twig.
# Every leaf is a real curved surface tilted its own way, and the picture stores what the
# game needs to light it: red = light and shade (square root), green/blue = which way the
# leaf faces (x, y; 0.5 = straight out), alpha = shape. Colour comes from the tree itself.
# Run: powershell -NoProfile -File tools/blender/run.ps1 tools/blender/build_sprigs.py
import bpy, math, sys, os, random, traceback
import numpy as np
from mathutils import Vector, Matrix

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ROOT = argv[0] if argv else os.getcwd()
LOG = open(argv[1] if len(argv) > 1 else os.path.join(ROOT, "tools", "blender", "last.log"), "w", encoding="utf-8")
def log(*a): print(*a, file=LOG, flush=True)
CELL = 512

V, F, C = [], [], []

def leaf(base, d, L, wide, roll, pitch, curl, shade, rnd, veins=6):
    """A blade from base along d (in the picture plane), rolled about its length, pitched
    toward or away from the viewer, folded along the midrib and curling at the tip."""
    d = Vector((d[0], d[1], 0)).normalized()
    side = Vector((-d.y, d.x, 0)); up = Vector((0, 0, 1))
    R = Matrix.Rotation(roll, 3, d) @ Matrix.Rotation(pitch, 3, side)
    nt, nw = 18, 8
    v0 = len(V)
    bend = rnd.uniform(-0.25, 0.25)
    for i in range(nt + 1):
        t = i / nt
        w = wide * L * (math.sin(math.pi * t ** 0.78) ** 0.85) * (1 - 0.25 * t) if 0 < t < 1 else 0.0
        for j in range(nw + 1):
            s = j / nw * 2 - 1
            # folded at the midrib, edges lifting, the tip curling down, veins raised between
            vein = math.sin((t - abs(s) * 0.16) * veins * math.pi * 2) * 0.006 * (1 - abs(s) ** 3) * abs(s)
            z = L * (0.34 * wide * abs(s) ** 1.3 * (1 if t < 1 else 0) - curl * t * t + vein * 1.6 + 0.012 * math.sin(t * 9 + s * 2))
            p = d * (L * t) + side * (w * s + bend * L * t * t * 0.4) + up * z
            V.append(tuple(base + R @ p))
            rib = 1.18 if abs(s) < 0.01 else 1.0
            C.append(shade * rib * (0.8 + 0.28 * t) * (1.0 - 0.1 * abs(s)))
    for i in range(nt):
        for j in range(nw):
            a = v0 + i * (nw + 1) + j
            F.append((a, a + 1, a + nw + 2, a + nw + 1))

def stem(pts, r0, r1, shade=0.3):
    n = len(pts); v0 = len(V); k = 6
    for i, p in enumerate(pts):
        d = (pts[min(i + 1, n - 1)] - pts[max(i - 1, 0)]).normalized()
        s = Vector((-d.y, d.x, 0)); r = r0 + (r1 - r0) * i / (n - 1)
        for j in range(k):
            a = j / k * math.tau
            V.append(tuple(p + s * (r * math.cos(a)) + Vector((0, 0, r * math.sin(a))))); C.append(shade)
    for i in range(n - 1):
        for j in range(k):
            F.append((v0 + i * k + j, v0 + i * k + (j + 1) % k, v0 + (i + 1) * k + (j + 1) % k, v0 + (i + 1) * k + j))

def path(o, a, L, bend, n=9, z=0.0):
    pts, p = [], Vector(o)
    for i in range(n):
        pts.append(p.copy())
        b = a + bend * i / n
        p = p + Vector((math.cos(b), math.sin(b), z)) * (L / (n - 1))
    return pts

def dress(pts, rnd, size, wide, count, t0, spread, droop):
    """Leaves up a stem, each a golden-angle turn on from the last, so some face us, some
    show their edge and some hang behind."""
    n = len(pts)
    for i in range(count):
        t = t0 + (1 - t0) * i / max(count - 1, 1)
        f = t * (n - 1); k = min(int(f), n - 2)
        p = pts[k].lerp(pts[k + 1], f - k); d = (pts[k + 1] - pts[k]).normalized()
        turn = i * 2.39996 + rnd.uniform(-0.4, 0.4)
        out, depth = math.cos(turn), math.sin(turn)          # sideways, and toward the viewer
        sgn = 1 if out >= 0 else -1
        a = math.atan2(d.y, d.x) + sgn * spread * (0.45 + 0.65 * abs(out)) * (1 - 0.45 * t) - droop * math.cos(math.atan2(d.y, d.x)) * 0.5
        L = size * rnd.uniform(0.78, 1.15) * (1 - 0.3 * t)
        sh = rnd.uniform(0.72, 1.05) * (0.78 + 0.22 * (depth * 0.5 + 0.5))
        q = p + Vector((math.cos(a), math.sin(a), 0)) * (L * 0.1)
        leaf(q + Vector((0, 0, 0.03 * depth)), (math.cos(a), math.sin(a)), L, wide * rnd.uniform(0.85, 1.12),
             rnd.gauss(0, 0.55) + sgn * 0.25, -depth * rnd.uniform(0.25, 0.75), rnd.uniform(0.02, 0.28), sh, rnd)
    a = math.atan2((pts[-1] - pts[-2]).y, (pts[-1] - pts[-2]).x)
    leaf(pts[-1], (math.cos(a), math.sin(a)), size * 0.85, wide, rnd.uniform(-0.5, 0.5), rnd.uniform(-0.4, 0.4), 0.15, 1.0, rnd)

def broad(o, rnd):
    main = path(o, math.pi / 2 + rnd.uniform(-0.1, 0.1), 0.72, rnd.uniform(-0.5, 0.5))
    stem(main, 0.011, 0.004)
    dress(main, rnd, 0.19, 0.30, 15, 0.16, 1.05, 0.0)
    for i, sgn in ((1, -1), (2, 1), (3, -1), (4, 1), (6, -1)):
        d = main[i + 1] - main[i]
        a = math.atan2(d.y, d.x) + sgn * rnd.uniform(0.6, 0.95)
        tw = path(main[i], a, rnd.uniform(0.36, 0.48) * (1 - i * 0.07), -sgn * 0.4, 6)
        stem(tw, 0.006, 0.003)
        dress(tw, rnd, 0.17, 0.31, 9, 0.25, 1.0, 0.0)

def narrow(o, rnd):
    main = path(o, math.pi / 2 + rnd.uniform(-0.15, 0.15), 0.8, rnd.uniform(-0.45, 0.45))
    stem(main, 0.010, 0.0035)
    dress(main, rnd, 0.24, 0.13, 17, 0.14, 0.85, 0.0)
    for i, sgn in ((1, -1), (2, 1), (4, -1), (5, 1)):
        d = main[i + 1] - main[i]
        a = math.atan2(d.y, d.x) + sgn * rnd.uniform(0.5, 0.8)
        tw = path(main[i], a, rnd.uniform(0.28, 0.4), -sgn * 0.5, 6)
        stem(tw, 0.005, 0.0025)
        dress(tw, rnd, 0.2, 0.13, 9, 0.2, 0.8, 0.0)

def bare(o, rnd):
    main = path(o, math.pi / 2, 0.93, 0.2, 12)
    stem(main, 0.03, 0.012, 0.32)
    for i in range(2, 10):
        sgn = 1 if i % 2 else -1
        a = math.pi / 2 + sgn * rnd.uniform(0.5, 0.9)
        stem(path(main[i], a, rnd.uniform(0.15, 0.32) * (1.1 - i * 0.05), -sgn * 0.4, 5), 0.013, 0.005, 0.3)

def fit(start, cx, cy):
    """Scale a sprig about its stem so it stays inside its cell."""
    ox = cx + 0.5; k = 1.0; m = 0.02
    for v in V[start:]:
        dx, dy = v[0] - ox, v[1] - cy
        if abs(dx) > 1e-6: k = min(k, (0.5 - m) / abs(dx))
        if dy > 1e-6: k = min(k, (1 - m) / dy)
    for i in range(start, len(V)):
        v = V[i]; V[i] = (ox + (v[0] - ox) * k, max(cy + (v[1] - cy) * k, cy + 0.003), v[2] * k)
    log("cell", cx, cy, "scale %.2f" % k)

def render(mat, path, samples, ob, sc, raw):
    ob.data.materials.clear(); ob.data.materials.append(mat)
    sc.cycles.samples = samples
    sc.view_settings.view_transform = "Raw" if raw else "Standard"
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True)
    im = bpy.data.images.load(path); im.colorspace_settings.name = "Non-Color"
    w, h = im.size
    return np.array(im.pixels[:], dtype=np.float32).reshape(h, w, 4)

def fill(rgb, a):
    """Spread colours into the empty parts so shrunken copies don't pick up dark edges."""
    levels = [(rgb * a[..., None], a)]
    while levels[-1][1].shape[0] > 4:
        c, w = levels[-1]; h, k = w.shape
        levels.append((c.reshape(h // 2, 2, k // 2, 2, 3).mean((1, 3)), w.reshape(h // 2, 2, k // 2, 2).mean((1, 3))))
    c, w = levels[-1]; cur = c / np.maximum(w, 1e-4)[..., None]
    for c, w in reversed(levels[:-1]):
        up = cur.repeat(2, 0).repeat(2, 1); k = np.clip(w * 4, 0, 1)[..., None]
        cur = c / np.maximum(w, 1e-4)[..., None] * k + up * (1 - k)
    return cur

def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rnd = random.Random(11)
    for c in range(8):
        cx, cy = c % 4, 1 - c // 4
        n0 = len(V); o = Vector((cx + 0.5, cy + 0.003, 0))
        (broad if c < 4 else narrow if c < 7 else bare)(o, rnd)
        fit(n0, cx, cy)
    me = bpy.data.meshes.new("sprigs"); me.from_pydata(V, [], F)
    at = me.color_attributes.new("Col", "FLOAT_COLOR", "POINT")
    at.data.foreach_set("color", [x for c in C for x in (c, c, c, 1.0)])
    for p in me.polygons: p.use_smooth = True
    ob = bpy.data.objects.new("sprigs", me); sc = bpy.context.scene; sc.collection.objects.link(ob)
    log("%d faces" % len(F))
    sc.render.engine = "CYCLES"; sc.cycles.device = "CPU"; sc.cycles.use_denoising = False
    sc.render.film_transparent = True
    sc.render.resolution_x, sc.render.resolution_y = CELL * 4, CELL * 2
    sc.render.image_settings.file_format = "PNG"; sc.render.image_settings.color_mode = "RGBA"; sc.render.image_settings.color_depth = "16"
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam")); cam.data.type = "ORTHO"; cam.data.ortho_scale = 4.0
    cam.location = (2, 1, 5); sc.collection.objects.link(cam); sc.camera = cam
    w = bpy.data.worlds.new("W"); w.use_nodes = True; sc.world = w
    w.node_tree.nodes["Background"].inputs["Color"].default_value = (1, 1, 1, 1)
    # shade: open sky only (the game adds the sun), so leaves darken each other where they overlap
    a = bpy.data.materials.new("shade"); a.use_nodes = True; nt = a.node_tree; nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial"); df = nt.nodes.new("ShaderNodeBsdfDiffuse"); vc = nt.nodes.new("ShaderNodeVertexColor"); vc.layer_name = "Col"
    nt.links.new(vc.outputs["Color"], df.inputs["Color"]); nt.links.new(df.outputs[0], out.inputs["Surface"])
    b = bpy.data.materials.new("facing"); b.use_nodes = True; nt = b.node_tree; nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial"); em = nt.nodes.new("ShaderNodeEmission"); g = nt.nodes.new("ShaderNodeNewGeometry")
    ma = nt.nodes.new("ShaderNodeVectorMath"); ma.operation = "MULTIPLY_ADD"; ma.inputs[1].default_value = (0.5, 0.5, 0.5); ma.inputs[2].default_value = (0.5, 0.5, 0.5)
    nt.links.new(g.outputs["Normal"], ma.inputs[0]); nt.links.new(ma.outputs[0], em.inputs["Color"]); nt.links.new(em.outputs[0], out.inputs["Surface"])
    R = os.path.join(ROOT, "tools", "blender", "renders"); os.makedirs(R, exist_ok=True)
    s = render(a, os.path.join(R, "sprigs_shade.png"), 48, ob, sc, True)
    n = render(b, os.path.join(R, "sprigs_facing.png"), 16, ob, sc, True)
    al = np.clip(n[..., 3] * 1.25, 0, 1)
    lum = np.sqrt(np.clip(s[..., 0], 0, 1))
    rgb = np.stack([lum, n[..., 0], n[..., 1]], -1)
    H, W = al.shape
    for r in range(2):
        for k in range(4):
            sl = (slice(r * CELL, (r + 1) * CELL), slice(k * CELL, (k + 1) * CELL))
            rgb[sl] = fill(rgb[sl], (al[sl] > 0.6).astype(np.float32))
            log("cell", k, 1 - r, "cover %.2f shade %.2f" % (al[sl].mean(), (lum[sl] ** 2)[al[sl] > 0.6].mean()))
    img = bpy.data.images.new("sprigs", W, H, alpha=True, is_data=True)
    img.pixels.foreach_set(np.concatenate([np.clip(rgb, 0, 1), al[..., None]], -1).astype(np.float32).ravel())
    img.filepath_raw = os.path.join(ROOT, "tex", "sprigs.png"); img.file_format = "PNG"; img.save()
    log("wrote sprigs.png")

try:
    main()
except Exception:
    log(traceback.format_exc())
log("== DONE")
