# Builds Highwake's rock kit in Blender: models/rocks.glb
#   boulder1, boulder2  rounded, chiselled boulders for the island tops (moss on top)
#   slab                a flat, layered ledge that juts out of cliff faces
#   shard               a tall splintered spike for cliff faces and undersides
#   crag1..crag4        panels of broken cliff face (cracked columns, ledges, blocks, a
#                       buttress), modelled as relief on a plane facing +z with the
#                       edges sunk back so they set into the islands' sides
# and tex/broken.jpg: the same broken stone as a seamless relief for whole cliff faces
# (red, green: slope across and up; blue: how open the spot is, dark in the cracks).
# Each shape comes as <name>_hi (~1.3k triangles) and <name>_lo (~80), displaced by the
# same function so the two match. Unit size (about 1 m radius); the game scales them.
# Colour is linear rock with moss (green, which the island shader turns into its grass
# texture) on upward faces; _glow is zero. The island material shades them with the
# same triplanar cliff detail as the islands, so they sit in the rock.
#
# Run: powershell -NoProfile -File tools/blender/run.ps1 tools/blender/build_rocks.py [--render]
# Game space is +y up; Blender gets (x, -z, y), which the glTF exporter turns back.

import bpy, bmesh, math, sys, os, random, traceback
from mathutils import Vector, noise

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ROOT = argv[0] if argv else os.getcwd()
LOG = open(argv[1] if len(argv) > 1 else os.path.join(ROOT, "tools", "blender", "last.log"), "w", encoding="utf-8")
RENDER = "--render" in argv


def log(*a):
    print(*a, file=LOG, flush=True)


def lin(c):
    return tuple(x ** 2.2 for x in c)


# per shape: stretch (x, y, z in game space), number of chisel planes, terrace strength, moss
SHAPES = {
    "boulder1": dict(seed=3, scale=(1.0, 0.72, 0.9), planes=7, terrace=0.05, moss=1.0, flat_bottom=-0.35),
    "boulder2": dict(seed=8, scale=(1.0, 0.85, 0.8), planes=9, terrace=0.03, moss=1.0, flat_bottom=-0.3),
    "slab": dict(seed=5, scale=(1.0, 0.32, 0.75), planes=6, terrace=0.12, moss=0.6, flat_bottom=None),
    "shard": dict(seed=11, scale=(0.38, 1.0, 0.34), planes=8, terrace=0.04, moss=0.0, flat_bottom=None, taper=True),
}


def shape_fn(cfg):
    rnd = random.Random(cfg["seed"])
    planes = []
    for _ in range(cfg["planes"]):
        n = Vector((rnd.gauss(0, 1), rnd.gauss(0, 1), rnd.gauss(0, 1))).normalized()
        planes.append((n, rnd.uniform(0.55, 0.85)))
    off = Vector((rnd.uniform(0, 100), rnd.uniform(0, 100), rnd.uniform(0, 100)))
    sx, sy, sz = cfg["scale"]

    def f(p):
        # p: point on the unit sphere, game space (y up)
        q = p.copy()
        # chisel: cut the sphere with planes, leaving flat facets and sharp edges
        for n, d in planes:
            k = q.dot(n) - d
            if k > 0:
                q -= n * k * 0.9
        # lumpy fBm, then terraces (bedding) along y
        r = 1.0 + 0.16 * noise.fractal(q * 1.7 + off, 0.55, 2.0, 4) + 0.05 * noise.noise(q * 6.0 + off)
        q *= r
        q.y += cfg["terrace"] * math.sin(q.y * 11.0 + noise.noise(q * 2 + off) * 2.0)
        if cfg.get("taper"):
            t = (q.y + 1) * 0.5
            q.x *= 1.15 - 0.85 * t
            q.z *= 1.15 - 0.85 * t
        fb = cfg.get("flat_bottom")
        if fb is not None and q.y < fb:
            q.y = fb + (q.y - fb) * 0.15
        return Vector((q.x * sx, q.y * sy, q.z * sz))
    return f


def build(name, cfg, subdiv):
    f = shape_fn(cfg)
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=subdiv, radius=1.0)
    # bmesh is Blender space; move each vert through the game-space shape function
    for v in bm.verts:
        g = Vector((v.co.x, v.co.z, -v.co.y))
        q = f(g)
        v.co = Vector((q.x, -q.z, q.y))
    bm.normal_update()
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for poly in me.polygons:
        poly.use_smooth = subdiv >= 4
    rnd = random.Random(cfg["seed"] * 7 + subdiv)
    # vertex colours (linear): warm grey-brown rock with mottling, darker underneath,
    # moss on the faces that look up
    nrm = [Vector() for _ in me.vertices]
    for poly in me.polygons:
        for vi in poly.vertices:
            nrm[vi] += poly.normal * poly.area
    cols = []
    for v, n in zip(me.vertices, nrm):
        n = n.normalized() if n.length > 0 else Vector((0, 0, 1))
        up = n.z                      # Blender z = game y
        mott = noise.noise(v.co * 2.3 + Vector((cfg["seed"], 0, 0)))
        base = Vector(lin((0.6 + 0.05 * mott, 0.55 + 0.045 * mott, 0.49 + 0.04 * mott)))
        shade = 0.55 + 0.45 * max(0.0, min(1.0, (v.co.z + 1.0) * 0.6))
        c = base * shade
        moss = cfg["moss"] * max(0.0, min(1.0, (up - 0.55) / 0.3)) * max(0.0, min(1.0, 0.6 + noise.noise(v.co * 1.4) * 1.2))
        mc = Vector(lin((0.16, 0.36, 0.14)))
        c = c.lerp(mc, moss)
        cols.append((c.x, c.y, c.z, 1.0))
    ca = me.color_attributes.new("Col", "FLOAT_COLOR", "POINT")
    ca.data.foreach_set("color", [x for c in cols for x in c])
    me.color_attributes.active_color = ca
    me.attributes.new("_glow", "FLOAT", "POINT").data.foreach_set("value", [0.0] * len(me.vertices))
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    cen = sum((v.co for v in me.vertices), Vector()) / len(me.vertices)
    out = sum(1 for p in me.polygons if p.normal.dot(p.center - cen) > 0)
    log("%-14s %5d verts %5d tris  %d%% facing out" % (name, len(me.vertices), len(me.polygons), 100 * out // len(me.polygons)))
    return ob


# Cliff panels. cells: how many cracked blocks across and up; relief: how far blocks stand
# out from each other; strata: number of beds and how far they step; moss on the ledges
CRAGS = {
    "crag1": dict(seed=21, cells=(3.4, 1.25), relief=0.20, strata=(3.2, 0.10), moss=0.5, outline=(0.86, 0.95)),
    "crag2": dict(seed=34, cells=(1.7, 2.6), relief=0.10, strata=(5.5, 0.22), moss=1.0, outline=(0.98, 0.72)),
    "crag3": dict(seed=47, cells=(2.7, 2.7), relief=0.24, strata=(4.0, 0.08), moss=0.7, outline=(0.9, 0.86)),
    "crag4": dict(seed=62, cells=(2.4, 0.9), relief=0.16, strata=(2.6, 0.08), moss=0.4, outline=(0.6, 1.0), bulge=0.22),
}


def sstep(a, b, x):
    t = max(0.0, min(1.0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)


def crag_height(cfg):
    sd = cfg["seed"]
    off = Vector((sd * 3.1, sd * 1.7, sd * 0.9))
    ax, ay = cfg["cells"]

    def blocks(x, y, kx, ky, k):
        """Split stone: every block stands out by its own amount and leans its own way.
        Returns (height -1..1, crack 0 in a joint .. 1 on a face)."""
        p = Vector((x * kx, y * ky, k * 7.7)) + off
        p += Vector((noise.noise(p * 0.9), noise.noise(p * 0.9 + Vector((9, 0, 0))), 0)) * 0.35
        d, pts = noise.voronoi(p)
        c = pts[0]
        h = noise.cell(c * 31.7)
        t = p - c
        lean = t.x * noise.cell(c * 17.3 + Vector((5, 5, 5))) + t.y * noise.cell(c * 23.9 + Vector((2, 8, 1)))
        return h + lean * 0.9, sstep(0.0, 0.09, d[1] - d[0])

    def f(x, y):
        h1, c1 = blocks(x, y, ax, ay, 0)
        h2, c2 = blocks(x, y, ax * 2.6, ay * 2.6, 1)
        # beds: each stratum is set back by its own amount and slopes out toward its foot
        n, amp = cfg["strata"]
        v = (y + 1) * 0.5 * n + noise.noise(Vector((x * 0.9, y * 0.3, sd))) * 0.55
        i = math.floor(v)
        fr = v - i
        bed = noise.cell(Vector((i * 3.7 + 0.5, sd + 0.5, 0.5))) + (0.5 - fr) * 0.7
        seam = sstep(0.0, 0.07, fr) * sstep(1.0, 0.95, fr)
        z = 0.10 + cfg["relief"] * h1 * 0.55 + cfg["relief"] * 0.24 * h2 + amp * bed * 0.6
        z -= (1 - c1) * 0.09 + (1 - c2) * 0.03 + (1 - seam) * amp * 0.2
        z += 0.03 * noise.fractal(Vector((x * 5, y * 5, sd)), 0.6, 2.0, 3)
        ox, oy = cfg["outline"]
        r = (abs(x / ox) ** 2.6 + abs(y / oy) ** 2.6) ** (1 / 2.6)
        r += 0.16 * noise.noise(Vector((x * 2.2, y * 2.2, sd + 4))) + 0.09 * h1
        z += cfg.get("bulge", 0) * max(0.0, 1 - (x / ox) ** 2)
        m = (1 - sstep(0.3, 1.0, r)) ** 0.8
        crack = min(c1, 0.55 + 0.45 * c2, 0.5 + 0.5 * seam)
        return -0.42 + (z + 0.42) * m, crack
    return f


def build_crag(name, cfg, tris):
    f = crag_height(cfg)
    N = 110
    hs, cr, verts, faces = [], [], [], []
    for j in range(N + 1):
        for i in range(N + 1):
            x, y = i / N * 2 - 1, j / N * 2 - 1
            h, c = f(x, y)
            hs.append(h); cr.append(c)
            verts.append((x, -h, y))              # game (x, y, h) -> Blender (x, -z, y)
    W = N + 1
    for j in range(N):
        for i in range(N):
            q = (j * W + i, j * W + i + 1, (j + 1) * W + i + 1, (j + 1) * W + i)
            if max(hs[k] for k in q) < -0.24:
                continue                          # buried in the island anyway
            faces.append(q)
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.update()
    # colour: rock, darker in the cracks and hollows, moss on what faces up
    cols = []
    for k, v in enumerate(me.vertices):
        i, j = k % W, k // W
        around = [hs[max(0, min(N, j + dj)) * W + max(0, min(N, i + di))] for dj in (-5, 0, 5) for di in (-5, 0, 5)]
        hollow = sum(around) / 9 - hs[k]
        ao = max(0.35, min(1.15, 1.0 - hollow * 5.0)) * (0.7 + 0.3 * cr[k])
        mott = noise.noise(v.co * 2.3 + Vector((cfg["seed"], 0, 0)))
        base = Vector(lin((0.6 + 0.06 * mott, 0.55 + 0.05 * mott, 0.49 + 0.04 * mott)))
        c = base * ao
        up = v.normal.z
        moss = cfg["moss"] * sstep(0.45, 0.75, up) * sstep(-0.25, 0.25, noise.noise(v.co * 1.7 + Vector((0, cfg["seed"], 0))) + 0.1)
        c = c.lerp(Vector(lin((0.16, 0.36, 0.14))), moss)
        cols.append((c.x, c.y, c.z, 1.0))
    ca = me.color_attributes.new("Col", "FLOAT_COLOR", "POINT")
    ca.data.foreach_set("color", [x for c in cols for x in c])
    me.color_attributes.active_color = ca
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    # keep the triangles where the edges are
    bpy.context.view_layer.objects.active = ob
    ob.select_set(True)
    bm = bmesh.new(); bm.from_mesh(ob.data)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    bm.to_mesh(ob.data); bm.free()
    m = ob.modifiers.new("d", "DECIMATE"); m.ratio = tris / (len(faces) * 2)
    bpy.ops.object.modifier_apply(modifier="d")
    me = ob.data
    if tris > 500:
        bpy.ops.object.shade_smooth_by_angle(angle=math.radians(28))
    else:
        bpy.ops.object.shade_smooth()
    ob.select_set(False)
    me.attributes.new("_glow", "FLOAT", "POINT").data.foreach_set("value", [0.0] * len(me.vertices))
    zs = [-v.co.y for v in me.vertices]
    log("%-14s %5d verts %5d faces  relief %.2f..%.2f" % (name, len(me.vertices), len(me.polygons), min(zs), max(zs)))
    return ob


def build_relief(size=1024, metres=96.0, seed=9):
    """A seamless field of split blocks in three sizes over stepped beds, saved as slopes."""
    import numpy as np
    rng = np.random.default_rng(seed)
    v, u = np.meshgrid((np.arange(size) + 0.5) / size, (np.arange(size) + 0.5) / size, indexing="ij")

    def pnoise(n, m=None):
        m = m or n
        g = rng.uniform(-1, 1, (m, n))
        x, y = u * n, v * m
        i, j = np.floor(x).astype(int), np.floor(y).astype(int)
        fx, fy = x - i, y - j
        fx, fy = fx * fx * (3 - 2 * fx), fy * fy * (3 - 2 * fy)
        a, b = g[j % m, i % n], g[j % m, (i + 1) % n]
        c, d = g[(j + 1) % m, i % n], g[(j + 1) % m, (i + 1) % n]
        return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy

    def blocks(nx, ny, warp, tilt):
        jx, jy, h = rng.uniform(0.08, 0.92, (ny, nx)), rng.uniform(0.08, 0.92, (ny, nx)), rng.uniform(-1, 1, (ny, nx))
        tx, ty = rng.uniform(-1, 1, (ny, nx)), rng.uniform(-1, 1, (ny, nx))
        x = u * nx + warp * pnoise(nx * 2, ny * 2)
        y = v * ny + warp * pnoise(nx * 2, ny * 2)
        i, j = np.floor(x).astype(int), np.floor(y).astype(int)
        f1, f2, best = np.full(x.shape, 9.0), np.full(x.shape, 9.0), np.zeros(x.shape)
        for dj in (-1, 0, 1):
            for di in (-1, 0, 1):
                ci, cj = (i + di) % nx, (j + dj) % ny
                dx, dy = x - (i + di + jx[cj, ci]), y - (j + dj + jy[cj, ci])
                d = np.abs(dx) * 0.55 + np.hypot(dx, dy) * 0.6      # squarish cells: split stone, not cobbles
                hh = h[cj, ci] + tilt * (dx * tx[cj, ci] + dy * ty[cj, ci])
                near = d < f1
                f2 = np.where(near, f1, np.minimum(f2, d))
                best = np.where(near, hh, best)
                f1 = np.where(near, d, f1)
        e = np.clip((f2 - f1) / 0.1, 0, 1)
        return best, e * e * (3 - 2 * e)

    h1, c1 = blocks(5, 5, 0.05, 2.6)
    h2, c2 = blocks(13, 11, 0.05, 2.8)
    h3, c3 = blocks(34, 30, 0.06, 2.6)
    beds = 7
    b = v * beds + 0.4 * pnoise(3, 3) + 0.25 * pnoise(9, 5)
    k = np.floor(b).astype(int); fr = b - k
    step = rng.uniform(-1, 1, beds)[k % beds] + (0.5 - fr) * 1.4
    patchy = np.clip(0.5 + 0.9 * pnoise(3, 3), 0.1, 1)          # small rubble gathers in places
    z = 2.3 * h1 + 1.0 * h2 + 0.36 * h3 * patchy + 1.3 * step   # metres
    # joints open here and there, most are just where one block's face meets the next
    gape = np.clip(pnoise(6) * 1.6, 0, 1)
    z -= 1.0 * (1 - c1) * gape + 0.35 * (1 - c2) * gape * patchy

    def blur(a, r):
        F = np.fft.rfft2(a)
        ky, kx = np.fft.fftfreq(size)[:, None], np.fft.rfftfreq(size)[None, :]
        return np.fft.irfft2(F * np.exp(-2 * (np.pi * r) ** 2 * (kx * kx + ky * ky)), s=a.shape)

    z = blur(z, 0.9)
    m = size / metres
    gx = (np.roll(z, -1, 1) - np.roll(z, 1, 1)) * 0.5 * m
    gy = (np.roll(z, -1, 0) - np.roll(z, 1, 0)) * 0.5 * m
    n = np.sqrt(gx * gx + gy * gy + 1)
    open_ = np.clip(0.72 + 0.13 * (z - blur(z, 7)) + 0.07 * (z - blur(z, 26)), 0, 1) * (1 - 0.45 * (1 - c1) * gape) * (1 - 0.15 * (1 - c2) * gape)
    px = np.ones((size, size, 4), np.float32)
    px[..., 0], px[..., 1], px[..., 2] = -gx / n * 0.5 + 0.5, -gy / n * 0.5 + 0.5, open_
    im = bpy.data.images.new("broken", size, size, alpha=False)
    im.colorspace_settings.name = "Non-Color"
    im.pixels.foreach_set(px.ravel())
    path = os.path.join(ROOT, "tex", "broken.jpg")
    im.filepath_raw = path; im.file_format = "JPEG"
    im.save(quality=90)
    log("wrote", path, os.path.getsize(path) // 1024, "KB; mean openness %.3f" % open_.mean())


def render_previews(objs):
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"; sc.cycles.device = "CPU"; sc.cycles.samples = 24; sc.cycles.use_denoising = True
    sc.render.resolution_x, sc.render.resolution_y = 1400, 1000
    sc.view_settings.view_transform = "AgX"
    world = bpy.data.worlds.new("Sky"); world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.55, 0.68, 0.9, 1)
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.6
    sc.world = world
    mat = bpy.data.materials.new("rock"); mat.use_nodes = True
    nt = mat.node_tree; vc = nt.nodes.new("ShaderNodeVertexColor"); vc.layer_name = "Col"
    nt.links.new(vc.outputs["Color"], nt.nodes["Principled BSDF"].inputs["Base Color"])
    sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN")); sun.data.energy = 4
    sun.rotation_euler = (math.radians(45), 0, math.radians(40)); sc.collection.objects.link(sun)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam")); sc.collection.objects.link(cam); sc.camera = cam
    for kind, y in (("_hi", 0), ("_lo", 3.5)):
        for i, ob in enumerate(o for o in objs if o.name.endswith(kind)):
            ob.data.materials.append(mat)
            ob.location = ((i % 4 - 1.5) * 2.3, y, 0 if i < 4 else (2.4 if y == 0 else 4.8))
    cam.location = (0, -14, 4.2); cam.rotation_euler = (math.radians(80), 0, 0); cam.data.lens = 42
    sc.render.filepath = os.path.join(ROOT, "tools", "blender", "renders", "rocks.png")
    bpy.ops.render.render(write_still=True)
    log("rendered", sc.render.filepath)


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    objs = []
    for name, cfg in SHAPES.items():
        objs.append(build(name + "_hi", cfg, 4))
        objs.append(build(name + "_lo", cfg, 2))
    for name, cfg in CRAGS.items():
        objs.append(build_crag(name + "_hi", cfg, 2200))
        objs.append(build_crag(name + "_lo", cfg, 170))
    build_relief()
    out = os.path.join(ROOT, "models", "rocks.glb")
    for o in objs:
        o.select_set(True)
    bpy.ops.export_scene.gltf(
        filepath=out, export_format="GLB", export_yup=True, export_attributes=True, use_selection=True,
        export_vertex_color="ACTIVE", export_materials="NONE", export_animations=False,
        export_lights=False, export_cameras=False, export_texcoords=False,
    )
    log("exported", out, os.path.getsize(out) // 1024, "KB")
    if RENDER:
        render_previews(objs)


try:
    main()
    log("== DONE")
except Exception:
    log(traceback.format_exc())
    log("== FAILED")
finally:
    LOG.close()
