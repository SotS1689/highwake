// Builds island meshes (in workers), forests, hanging vines and waterfalls.

import * as THREE from "three";
import { entitySDF, bedAt, poolRadius } from "./world.js";
import { shared, glowMaterial, foliageMaterial, barkMaterial, addWind, buildParts, M4, SHADER_END, textures, UV_BARK as BARK, UV_LEAVES as LEAVES, ATLAS_HANGING } from "./gfx.js";
import { mulberry32 } from "./noise.js";
import { addBlossoms, blossomMaterial } from "./blossoms.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// The Blender tree kit (tools/blender/build_trees.py): for each species and variant a
// near version (bark + leaf cards) and a far version (a few big cards on the atlas).
// ?trees=classic keeps the old code-built trees.
// Drop the triangles drawn from the filament-curtain cell of the alien atlas (the left
// half of its lower row) from a far tree, as leafCards does for the near ones.
function dropCurtains(geo) {
    const U = geo.attributes.uv;
    if (!U) return geo;
    const I = geo.index ? geo.index.array : Array.from({ length: geo.attributes.position.count }, (_, i) => i);
    const keep = [];
    for (let t = 0; t < I.length; t += 3) {
        const u = (U.getX(I[t]) + U.getX(I[t + 1]) + U.getX(I[t + 2])) / 3, v = (U.getY(I[t]) + U.getY(I[t + 1]) + U.getY(I[t + 2])) / 3;
        if (!(u < 0.5 && v > 0.5)) keep.push(I[t], I[t + 1], I[t + 2]);
    }
    geo.setIndex(keep);
    geo.computeBoundingSphere();
    return geo;
}

async function loadTreeModels() {
    if (new URLSearchParams(location.search).get("trees") === "classic") return null;
    try {
        const gltf = await new GLTFLoader().loadAsync(new URL("../models/trees.glb", import.meta.url).href);
        const out = { canopy: [], spire: [] };
        gltf.scene.traverse((o) => {
            if (!o.isMesh) return;
            const g = o.geometry;
            for (const [from, to] of [["_GLOW", "glow"], ["_glow", "glow"], ["_NRM", "normal"], ["_nrm", "normal"]]) {
                if (g.attributes[from]) { g.setAttribute(to, g.attributes[from]); g.deleteAttribute(from); }
            }
            if (!g.attributes.glow) g.setAttribute("glow", new THREE.BufferAttribute(new Float32Array(g.attributes.position.count), 1));
            const m = o.name.match(/^(canopy|spire)(\d)_(bark|leaves|lo)$/);
            if (!m) return;
            g.computeBoundingSphere();
            const list = out[m[1]], v = +m[2] - 1;
            (list[v] ??= {})[m[3]] = g;
        });
        if (!out.canopy.length || !out.spire.length) throw new Error("tree kit incomplete");
        return out;
    } catch (e) {
        console.warn("tree models failed, using the classic trees", e);
        return null;
    }
}

// The near trees' leaves. The Blender kit marks where each leafy branch end is with one flat
// card; here each becomes a real little branch: a bare twig with sprigs set around it, each a
// golden-angle turn on from the last and facing its own way, so leaves point in all directions.
// Every sprig knows its stem (aStem) and has a rhythm of its own (aPhase) for the wind shader.
// The hanging filament curtains (atlas cell 2) are left out: their fine strands shimmered.
const SPRIGS = 6;
const _camPos = new THREE.Vector3();
// Levels of detail kept in one shape: the lists of triangles lie one after another, and
// Vegetation._instanced picks the stretch to draw by distance.
function setLods(g, lists) {
    g.setIndex(lists.flat());
    let at = 0;
    g.userData.lods = lists.map((l) => { const r = [at, l.length]; at += l.length; return r; });
    g.setDrawRange(0, lists[0].length);
}
function smoothNoise(x, y, z) {
    const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z), e = (t) => t * t * (3 - 2 * t), u = e(x - X), v = e(y - Y), w = e(z - Z);
    const h = (i, j, k) => { const s = Math.sin((X + i) * 127.1 + (Y + j) * 311.7 + (Z + k) * 74.7) * 43758.5453; return s - Math.floor(s); };
    const m = (a, b, t) => a + (b - a) * t;
    return m(m(m(h(0, 0, 0), h(1, 0, 0), u), m(h(0, 1, 0), h(1, 1, 0), u), v), m(m(h(0, 0, 1), h(1, 0, 1), u), m(h(0, 1, 1), h(1, 1, 1), u), v), w);
}
// the wood seen from further off: without its hair-thin twigs, then without thin ones too
// (the leaves hide them, and each sprig group carries a twig of its own)
function barkLods(g) {
    const P = g.attributes.position, I = Array.from(g.index.array), thick = [], thicker = [], a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let i = 0; i < I.length; i += 3) {
        a.fromBufferAttribute(P, I[i]); b.fromBufferAttribute(P, I[i + 1]); c.fromBufferAttribute(P, I[i + 2]);
        const w = Math.min(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a));
        if (w > 0.7) thick.push(I[i], I[i + 1], I[i + 2]);
        if (w > 1.1) thicker.push(I[i], I[i + 1], I[i + 2]);
    }
    setLods(g, [I, thick, thicker]);
    g.userData.wood = true;
    // slow changes of colour and bark pattern along the wood (barkMaterial)
    const slow = new Float32Array(P.count * 2);
    for (let i = 0; i < P.count; i++) {
        a.fromBufferAttribute(P, i);
        slow[i * 2] = smoothNoise(a.x * 0.16, a.y * 0.16, a.z * 0.16);
        slow[i * 2 + 1] = smoothNoise(a.x * 0.035 + 3, a.y * 0.035 + 3, a.z * 0.035 + 3);
    }
    g.setAttribute("aSlow", new THREE.BufferAttribute(slow, 2));
}
function leafCards(geo, seed) {
    const rand = mulberry32(seed);
    const P = geo.attributes.position, U = geo.attributes.uv, N = geo.attributes.normal, n = P.count;
    if (!geo.index || !U) return geo;
    const I = geo.index.array;
    const par = new Int32Array(n);
    for (let i = 0; i < n; i++) par[i] = i;
    const find = (i) => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
    for (let t = 0; t < I.length; t += 3) { const a = find(I[t]); par[find(I[t + 1])] = a; par[find(I[t + 2])] = a; }
    const cards = new Map();
    for (let i = 0; i < n; i++) { const r = find(i); if (!cards.has(r)) cards.set(r, { v: [], t: [] }); cards.get(r).v.push(i); }
    for (let t = 0; t < I.length; t += 3) cards.get(find(I[t])).t.push(I[t], I[t + 1], I[t + 2]);
    const names = Object.keys(geo.attributes);
    const out = Object.fromEntries(names.map((k) => [k, []]));
    const stem = [], phase = [], idx = [];
    const V3 = () => new THREE.Vector3();
    const p = V3(), s = V3(), d = V3(), c = V3(), n0 = V3(), a = V3(), b = V3(), h = V3(), f = V3(), x = V3(), at = V3(), nn = V3(), p0 = V3();
    const col = [0, 0, 0], C = geo.attributes.color, G = geo.attributes.glow;
    // one picture: stem at o, reaching along up, facing face; cell (cx, row) of tex/sprigs.png,
    // the part between u0 and u1 of it
    const far = [], dist = [];
    const put = (o, up, face, size, cx, row, u0, u1, tint, glow, soft, to = idx) => {
        x.crossVectors(up, face).normalize();
        nn.copy(face).multiplyScalar(1 - soft).addScaledVector(n0, soft).normalize();
        const base = out.position.length / 3, ph = rand();
        for (const [u, v] of [[u0, 0], [u1, 0], [u1, 1], [u0, 1]]) {
            p.copy(o).addScaledVector(x, (u - 0.5) * size).addScaledVector(up, v * size);
            out.position.push(p.x, p.y, p.z);
            out.normal.push(nn.x, nn.y, nn.z);
            out.uv.push((cx + u) / 4, (row + 0.996 - v * 0.99) / 2);
            for (let e = 0; e < C.itemSize; e++) out.color.push(e < 3 ? tint[e] : 1);
            out.glow.push(glow);
            stem.push(o.x, o.y, o.z);
            phase.push(to === idx ? ph : ph + 1);   // (+1 marks the far sprigs, see blossoms.js)
        }
        to.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    for (const card of cards.values()) {
        // the stem: the edge of the card nearest the middle of the atlas (the bottom of a twig cell)
        let best = 1, vs = 0, us = 0, glow = 0, ns = 0;
        for (const i of card.v) { best = Math.min(best, Math.abs(U.getY(i) - 0.5)); vs += U.getY(i); us += U.getX(i); glow += G.getX(i); }
        const k = card.v.length;
        if (vs / k > 0.5) continue;   // a filament curtain
        s.set(0, 0, 0); c.set(0, 0, 0); n0.set(0, 0, 0); col.fill(0);
        for (const i of card.v) {
            c.add(p.fromBufferAttribute(P, i));
            if (Math.abs(U.getY(i) - 0.5) < best + 0.004) { s.add(p); ns++; }
            n0.add(p.fromBufferAttribute(N, i));
            for (let e = 0; e < 3; e++) col[e] += C.getComponent(i, e) / k;
        }
        s.multiplyScalar(1 / ns); c.multiplyScalar(1 / k); n0.normalize();
        d.copy(c).sub(s);
        const L = d.length() * 2, narrow = us / k > 0.5;
        d.normalize();
        a.set(rand() - 0.5, rand() - 0.5, rand() - 0.5).cross(d).normalize(); b.crossVectors(d, a);
        put(s, d, f.copy(a), L * 0.92, 3, 1, 0.37, 0.63, [0.95, 0.72, 0.52], 0, 0.3);
        const turn0 = rand() * 6.28;
        for (let i = 0; i < SPRIGS; i++) {
            const t = 0.2 + 0.72 * (i / (SPRIGS - 1)), last = i === SPRIGS - 1, ang = turn0 + i * 2.4 + (rand() - 0.5) * 0.7;
            at.copy(s).addScaledVector(d, L * t);
            h.copy(a).multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang));   // out from the twig
            h.multiplyScalar(last ? 0.25 : 1.05 - 0.5 * t).addScaledVector(d, 0.35 + 0.5 * t);
            h.y += narrow ? -0.4 : 0.22;
            h.normalize();
            // broadly facing out of the crown, but each its own way
            f.set(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(1.9).add(n0);
            f.addScaledVector(h, -f.dot(h));
            if (f.lengthSq() < 0.02) f.crossVectors(h, a);
            f.normalize();
            // older leaves near the wood are darker, fresh tips lighter and a little yellower
            const br = (0.78 + 0.3 * t) * (0.86 + rand() * 0.28), w = (rand() - 0.4) * 0.14 + 0.05 * t;
            const size = L * (narrow ? 0.5 : 0.47) * (0.85 + rand() * 0.35), cell = Math.floor(rand() * (narrow ? 3 : 4)), tint = [col[0] * br * (1 + w), col[1] * br, col[2] * br * (1 - w)];
            put(at, h, f, size, cell, narrow ? 1 : 0, 0.12, 0.88, tint, glow / k, 0.55);
            // seen from far off: every other sprig, in the same place but larger
            if (i % 2) put(at, h, f, size * 1.36, cell, narrow ? 1 : 0, 0.12, 0.88, tint, glow / k, 0.55, far);
            // and from very far: one big sprig for the whole branch
            if (i === 2) put(p0.copy(s).addScaledVector(d, L * 0.08), d, f.copy(n0).addScaledVector(d, -n0.dot(d)).normalize(), L * 0.98, cell, narrow ? 1 : 0, 0.08, 0.92, tint, glow / k, 0.55, dist);
        }
    }
    const g = new THREE.BufferGeometry();
    for (const k of names) {
        const A = geo.attributes[k];
        g.setAttribute(k, new THREE.Float32BufferAttribute(out[k], A.itemSize));
    }
    g.setAttribute("aStem", new THREE.Float32BufferAttribute(stem, 3));
    g.setAttribute("aPhase", new THREE.Float32BufferAttribute(phase, 1));
    setLods(g, [idx, far, dist]);
    g.computeBoundingSphere();
    return g;
}

let ENTITIES = [];   // every island, for islandPalette

export async function buildIslands(scene, entities, onProgress) {
    ENTITIES = entities;
    const mat = glowMaterial({ roughness: 0.95 }, null, true, true);
    const meshes = new Array(entities.length);
    const results = new Array(entities.length);
    const coarse = new Array(entities.length);
    // each island is meshed twice: full detail, and a coarse copy (cells LOD_SCALE times
    // bigger, about 1/9 the triangles) drawn when it's far away and for the horizon giants
    const LOD_SCALE = 3;
    const workers = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
    // biggest first so the slow ones start early
    const order = entities.map((e, i) => i).sort((a, b) => (entities[b].r || 0) - (entities[a].r || 0));
    const queue = order.map((i) => ({ index: i, scale: 1 })).concat(order.map((i) => ({ index: i, scale: LOD_SCALE })));
    const total = queue.length;
    let done = 0;

    await new Promise((resolve, reject) => {
        let active = 0;
        const pool = [];
        const next = (w) => {
            if (!queue.length) {
                w.terminate();
                if (--active === 0) resolve();
                return;
            }
            w.postMessage(queue.shift());
        };
        for (let k = 0; k < workers; k++) {
            const w = new Worker(new URL("./mesher.worker.js", import.meta.url), { type: "module" });
            active++;
            pool.push(w);
            w.onmessage = (ev) => {
                (ev.data.scale === 1 ? results : coarse)[ev.data.entity] = ev.data;
                done++;
                onProgress?.(done / total);
                next(w);
            };
            w.onerror = (err) => reject(err);
            next(w);
        }
    });

    // Painted shade under the trees. Nothing casts real shadows on the islands (far too
    // dear for this many trees), so the ground under each crown is darkened once, here,
    // in the island's own colours: it costs nothing while flying, and it is what roots a
    // tree to the ground instead of leaving it standing on an evenly lit lawn.
    const shadeUnderTrees = (r, trees, small) => {
        if (!trees || !trees.length) return;
        const G = 48, grid = new Map();
        for (let i = 0; i < trees.length; i += 5) {
            const k = Math.floor(trees[i] / G) + "," + Math.floor(trees[i + 2] / G);
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push(i);
        }
        const P = r.position, N = r.normal, C = r.color;
        for (let v = 0; v < P.length / 3; v++) {
            if (N[v * 3 + 1] < 0.35) continue;
            const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
            const gx = Math.floor(x / G), gz = Math.floor(z / G);
            let dark = 0;
            for (let a = gx - 1; a <= gx + 1; a++) for (let b = gz - 1; b <= gz + 1; b++) {
                const list = grid.get(a + "," + b);
                if (!list) continue;
                for (const i of list) {
                    if (Math.abs(trees[i + 1] - y) > 45) continue;
                    const R = 34 * trees[i + 3] * (small ? 0.7 : 1), d = Math.hypot(trees[i] - x, trees[i + 2] - z);
                    if (d < R) { const f = 1 - d / R; dark += f * f * (3 - 2 * f) * 0.6; }
                }
            }
            if (!dark) continue;
            const k = 1 - Math.min(0.62, dark);
            // a touch cooler as well as darker, like shade under an open sky
            C[v * 3] *= k * 0.94; C[v * 3 + 1] *= k * 0.98; C[v * 3 + 2] *= k * 1.04;
        }
    };
    const toGeo = (r) => {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(r.position, 3));
        geo.setAttribute("normal", new THREE.BufferAttribute(r.normal, 3));
        geo.setAttribute("color", new THREE.BufferAttribute(r.color, 3));
        geo.setAttribute("glow", new THREE.BufferAttribute(r.glow, 1));
        geo.setIndex(new THREE.BufferAttribute(r.index, 1));
        geo.computeBoundingSphere();
        return geo;
    };
    const [treeKit, rockKit] = await Promise.all([loadTreeModels(), loadRockModels()]);
    const veg = new Vegetation(scene, treeKit);
    veg.rocks = rockKit ? new Rocks(scene, rockKit, mat) : null;
    const falls = new Waterfalls(scene, entities);
    if (veg.rocks) veg.rocks.falls = falls;
    const farGeos = new Array(entities.length);
    for (let i = 0; i < entities.length; i++) {
        const e = entities[i], r = results[i];
        shadeUnderTrees(r, r.trees, e.small);
        if (coarse[i] && coarse[i].index.length > 0) shadeUnderTrees(coarse[i], r.trees, e.small);
        const m = new THREE.Mesh(toGeo(r), mat);
        const lo = coarse[i] && coarse[i].index.length > 0 ? new THREE.Mesh(toGeo(coarse[i]), mat) : null;
        // switch to the coarse copy once the island is small on screen
        const lod = new THREE.LOD();
        lod.position.set(...e.pos);
        lod.addLevel(m, 0);
        if (lo) lod.addLevel(lo, Math.max(2200, (e.r || 300) * 6));
        lod.matrixAutoUpdate = false;
        lod.updateMatrix();
        scene.add(lod);
        meshes[i] = m;
        farGeos[i] = lo ? lo.geometry : m.geometry;
        e.mesh = m;
        veg.add(e, r.trees, r.vines);
        if (veg.ground) veg.ground.add(e, r);
        if (veg.rocks) veg.rocks.add(e, r);
    }
    veg.finish();
    veg.ground?.finish();
    return { meshes, farGeos, veg, falls };
}

// ---------------------------------------------------------------------------------
// Detailed copies only where the camera is. An island's vines (or rocks) are all drawn
// as light far copies in a few instanced meshes; the island is also cut into cells, and
// a cell near the camera gets detailed copies of just its own things, while their far
// copies are shrunk to nothing. (Before, coming near an island switched every vine and
// rock on it to full detail at once: millions of triangles, most of them out of sight.)
class NearSwap {
    constructor(scene, size) {
        this.scene = scene;
        this.size = size;
        this.cells = [];
    }

    // items: [{ m: Matrix4, c: Color or null }] in the same order as the instances of the
    // far meshes lo; hi: [[geometry, material], ...] to build for a cell near the camera
    add(items, lo, hi) {
        const S = this.size, map = new Map(), p = new THREE.Vector3();
        items.forEach((it, i) => {
            p.setFromMatrixPosition(it.m);
            const k = Math.floor(p.x / S) + "," + Math.floor(p.y / S) + "," + Math.floor(p.z / S);
            let c = map.get(k);
            if (!c) map.set(k, (c = { items: [], idx: [], center: new THREE.Vector3(), r: 0, on: false, meshes: null, lo, hi }));
            c.items.push(it); c.idx.push(i); c.center.add(p);
        });
        for (const c of map.values()) {
            c.center.multiplyScalar(1 / c.items.length);
            for (const it of c.items) c.r = Math.max(c.r, c.center.distanceTo(p.setFromMatrixPosition(it.m)));
            this.cells.push(c);
        }
    }

    update(cam, range) {
        let built = 0;
        for (const c of this.cells) {
            const want = c.lo[0].visible && c.center.distanceTo(cam) - c.r < range * (c.on ? 1.15 : 1);
            if (want === c.on) continue;
            if (want && !c.meshes) {
                if (built++ >= 4) continue;      // a few new cells a frame, so nothing stalls
                c.meshes = c.hi.map(([geo, mat]) => {
                    const im = new THREE.InstancedMesh(geo, mat, c.items.length);
                    c.items.forEach((it, j) => { im.setMatrixAt(j, it.m); if (it.c) im.setColorAt(j, it.c); });
                    im.computeBoundingSphere();
                    this.scene.add(im);
                    return im;
                });
            }
            c.on = want;
            for (const m of c.meshes) m.visible = want;
            for (const im of c.lo) {
                c.idx.forEach((i, j) => im.setMatrixAt(i, want ? ZERO : c.items[j].m));
                im.instanceMatrix.needsUpdate = true;
            }
        }
    }
}

// ---------------------------------------------------------------------------------
// Trees and vines, instanced per island so off-screen islands are culled.

function treeGeometries() {
    const rand = mulberry32(8);
    // 0: umbrella tree, the classic tall Pandoran shape: a bark trunk under a
    // broad canopy of leaf-clump cards
    const umbrella = [
        { geo: new THREE.CylinderGeometry(0.9, 2.2, 40, 7, 1, true), matrix: M4([0, 20, 0]), color: "#e8e0d8", uvRect: BARK },
        { geo: new THREE.PlaneGeometry(30, 30), matrix: M4([0, 45, 0], [-Math.PI / 2, 0, 0.4]), color: "#d6ffe4", uvRect: LEAVES, normalFrom: [0, 30, 0] },
        { geo: new THREE.PlaneGeometry(22, 22), matrix: M4([0, 48.5, 0], [-Math.PI / 2, 0, 1.3]), color: "#e8ffd0", uvRect: LEAVES, normalFrom: [0, 30, 0],
            glow: (x, y, z) => (Math.sin(x * 2.1 + z * 1.7) > 0.93 ? 0.35 : 0) },
    ];
    for (let k = 0; k < 7; k++) {
        const a = (k / 7) * Math.PI * 2 + rand() * 0.4;
        umbrella.push({
            geo: new THREE.PlaneGeometry(17, 13), color: k % 2 ? "#c6f5cf" : "#b5e8c0", uvRect: LEAVES, normalFrom: [0, 30, 0],
            matrix: M4([Math.cos(a) * 9, 43, Math.sin(a) * 9], [0, -a + Math.PI / 2, 0]).multiply(M4([0, 0, 0], [-0.9, 0, 0])),
        });
    }
    // 1: spire tree, drooping tiers like a giant fir
    const spireParts = [{ geo: new THREE.CylinderGeometry(0.6, 1.6, 52, 6, 1, true), matrix: M4([0, 26, 0]), color: "#e0d8d0", uvRect: BARK }];
    for (let k = 0; k < 5; k++) {
        const w = 24 - k * 4.2, y = 14 + k * 8.5;
        for (let q = 0; q < 3; q++) {
            const a = (q / 3) * Math.PI + k * 0.7;
            spireParts.push({
                geo: new THREE.PlaneGeometry(w, w * 0.55), color: k % 2 ? "#a9e0c8" : "#c0ecc8", uvRect: LEAVES, normalFrom: [0, y - 8, 0],
                matrix: M4([0, y, 0], [0, a, 0]).multiply(M4([0, 0, 0], [-Math.PI / 2 + 0.55, 0, 0])),
            });
        }
    }
    spireParts.push({ geo: new THREE.PlaneGeometry(14, 30), matrix: M4([0, 42, 0], [0, 0.3, 0]), color: "#b8e6c8", uvRect: LEAVES, normalFrom: [0, 30, 0] });
    spireParts.push({ geo: new THREE.PlaneGeometry(14, 30), matrix: M4([0, 42, 0], [0, 1.87, 0]), color: "#b8e6c8", uvRect: LEAVES, normalFrom: [0, 30, 0] });
    const spire = buildParts(spireParts);
    // 2: glowing spiral plant (lights the islands at night)
    const glowPlant = buildParts([
        { geo: new THREE.ConeGeometry(1.6, 18, 7, 6), matrix: M4([0, 9, 0]), color: "#c75a2e", glow: (x, y) => 0.3 + y / 18 },
        { geo: new THREE.ConeGeometry(1.1, 12, 6, 4), matrix: M4([3, 6, 1.5], [0.15, 0, -0.2]), color: "#d0743a", glow: (x, y) => 0.3 + y / 12 },
        { geo: new THREE.ConeGeometry(0.9, 10, 6, 4), matrix: M4([-2.5, 5, -2], [-0.2, 0, 0.18]), color: "#b54a3a", glow: (x, y) => 0.3 + y / 10 },
    ]);
    return { umbrella: buildParts(umbrella), spire, glowPlant, vines: [vineGeometry(30, 11), vineGeometry(50, 23)], vinesLo: [vineGeometry(30, 11, true), vineGeometry(50, 23, true)] };
}

// A hanging vine of length L: two bark strands twisting round a gently swaying
// line, leaf clumps along it and glowing seed-bulbs at the nodes and the tip.
// Returns the strand geometry (bark-mapped) and the leaf-card geometry.
// lo: the distant version, one thin strand and a few leaf cards (about 1/20 the triangles).
function vineGeometry(L, seed, lo = false) {
    const rand = mulberry32(seed);
    const p1 = rand() * 6.28, p2 = rand() * 6.28;
    const centre = (t) => new THREE.Vector3(Math.sin(t * 4.1 + p1) * L * 0.035 * t, -t * L, Math.sin(t * 3.3 + p2) * L * 0.03 * t);
    const strands = [];
    for (let s = 0; s < (lo ? 1 : 2); s++) {
        const pts = [];
        for (let i = 0; i <= 48; i++) {
            const t = i / 48, a = t * L * 0.9 + s * Math.PI, r = 0.75 * (1 - t * 0.6);
            pts.push(centre(t).add(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r)));
        }
        const tube = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), lo ? 8 : 28, lo ? 0.8 : 0.5, lo ? 3 : 5, false);
        // taper toward the tip, and run the bark texture along the strand every few metres
        const P = tube.attributes.position, U = tube.attributes.uv;
        for (let i = 0; i < P.count; i++) {
            const t = U.getX(i), k = lo ? 1 - t * 0.5 : 1 - t * 0.7, q = pts[Math.round(t * 48)];
            P.setX(i, q.x + (P.getX(i) - q.x) * k);
            P.setZ(i, q.z + (P.getZ(i) - q.z) * k);
            U.setXY(i, (t * L) / 3.0, U.getY(i));
        }
        strands.push({ geo: tube, color: s ? "#7d9a78" : "#6f8c6c", glow: 0 });
    }
    // seed-bulbs: a few along the vine, a bigger one at the tip
    const nodes = lo ? 0 : Math.round(L / 9);
    for (let n = 1; n <= nodes; n++) {
        const t = n / (nodes + 1) + (rand() - 0.5) * 0.05, c = centre(t);
        strands.push({ geo: new THREE.SphereGeometry(0.55, 6, 4), matrix: M4([c.x + 0.6, c.y, c.z], [0, 0, 0], [1, 1.3, 1]), color: "#8a7bd0", glow: 0.55 });
    }
    const tip = centre(1);
    strands.push({ geo: lo ? new THREE.OctahedronGeometry(1.0) : new THREE.SphereGeometry(1.0, 8, 6), matrix: M4([tip.x, tip.y - 0.4, tip.z], [0, 0, 0], [1, 1.5, 1]), color: "#9a88e8", glow: 0.95 });
    // leaf clumps hanging off the strands, thinning out toward the tip
    const leaves = [];
    const nl = Math.round(L * (lo ? 0.25 : 0.8));
    for (let i = 0; i < nl; i++) {
        const t = Math.pow(i / nl, 1.3) * 0.95 + 0.02, c = centre(t), a = rand() * 6.28, sz = (2.6 + rand() * 1.6) * (1 - t * 0.5);
        const off = new THREE.Vector3(Math.cos(a) * 0.9, 0, Math.sin(a) * 0.9);
        leaves.push({
            geo: new THREE.PlaneGeometry(sz * (lo ? 1.6 : 1), sz * 1.2 * (lo ? 1.6 : 1)), color: rand() < 0.5 ? "#e4f2e6" : "#d2e6d6", uvRect: ATLAS_HANGING, normalFrom: [c.x, c.y + 2, c.z],
            matrix: M4([c.x + off.x * 1.6, c.y - sz * 0.3, c.z + off.z * 1.6], [0, -a + Math.PI / 2, 0]).multiply(M4([0, 0, 0], [-0.35, 0, 0])),
        });
    }
    return { L, strand: buildParts(strands), leaves: buildParts(leaves) };
}

// Leaf colour per tree, multiplied over the atlas: a painter's range of greens with the
// odd tree turning gold or russet. Neighbouring trees lean toward the same swatch, so a
// forest reads as soft patches of colour rather than confetti.
const BROADLEAF_TINTS = [
    [[0.4, 0.58, 0.42], 3], [[0.78, 0.7, 0.36], 2], [[0.66, 0.74, 0.62], 2], [[0.34, 0.54, 0.52], 2],
    [[0.55, 0.66, 0.32], 1.5], [[1.4, 0.88, 0.26], 0.6], [[1.35, 0.5, 0.26], 0.4], [[0.95, 0.92, 0.88], 0.45],
];
const CONIFER_TINTS = [[[0.38, 0.56, 0.52], 3], [[0.3, 0.44, 0.38], 2], [[0.55, 0.66, 0.5], 1], [[0.46, 0.56, 0.66], 0.8]];
// The Blender kit's leaves (tex/alien.png) are nearly neutral, so these set their colour.
// Each island has three of its own: a main colour, a companion and an accent, so islands
// can be told apart from the air. Islets take the palette of the nearest big island.
const ISLAND_PALETTES = {
    heartspire: [[0.62, 0.98, 0.84], [0.72, 0.86, 1.22], [1.02, 0.82, 1.24]],     // jade, silver blue, lavender
    hollowspine: [[0.34, 0.82, 0.86], [0.46, 0.56, 1.12], [0.86, 1.05, 0.95]],    // teal, dusk blue, pale mint
    bellstone: [[1.3, 0.92, 0.34], [0.78, 0.84, 0.4], [1.32, 0.58, 0.28]],        // bell gold, olive, copper
    verdance: [[0.62, 0.86, 0.26], [0.38, 0.62, 0.26], [1.06, 1.04, 0.36]],         // leaf green, deep green, lime
    ascension: [[1.3, 0.72, 0.92], [1.28, 1.08, 0.94], [0.86, 0.62, 1.16]],       // rose, cream, violet
    "twinreach-e": [[1.34, 0.72, 0.52], [1.3, 1.0, 0.62], [0.96, 0.46, 0.5]],     // coral, peach, wine
    "twinreach-w": [[0.42, 0.72, 1.2], [0.52, 1.05, 1.1], [1.04, 1.08, 1.12]],    // clear blue, aqua, white
    ironroot: [[1.06, 0.38, 0.24], [0.98, 0.66, 0.3], [0.52, 0.3, 0.42]],         // rust, ochre, plum
    gullwing: [[0.72, 1.1, 1.16], [1.04, 1.1, 1.06], [0.5, 0.82, 0.76]],          // sea foam, white, sea green
    lantern: [[0.5, 0.4, 1.08], [0.84, 0.46, 1.1], [0.36, 0.86, 0.98]],           // indigo, violet, lagoon
    highperch: [[1.02, 1.08, 1.2], [1.24, 0.86, 1.0], [0.66, 0.84, 1.1]],         // frost, blossom, ice blue
};
function islandPalette(e) {
    if (ISLAND_PALETTES[e.id]) return ISLAND_PALETTES[e.id];
    let best = "heartspire", bd = Infinity;
    for (const o of ENTITIES) {
        if (!ISLAND_PALETTES[o.id]) continue;
        const d = Math.hypot(o.pos[0] - e.pos[0], o.pos[1] - e.pos[1], o.pos[2] - e.pos[2]) - o.r;
        if (d < bd) { bd = d; best = o.id; }
    }
    return ISLAND_PALETTES[best];
}
function leafTint(ty, x, z, seed, rand, palette = null) {
    // a patch value that changes slowly across the island
    const patch = 0.5 + 0.5 * Math.sin(x * 0.006 + seed * 1.7) * Math.sin(z * 0.0071 - seed * 0.9);
    // (mostly the patch's colour: from afar, single odd-coloured trees read as noise)
    const u = rand() < 0.85 ? patch : rand();
    const b = 0.9 + rand() * 0.2;
    if (palette) {
        // the main colour covers most of the island, the companion fills the glades at one
        // end of the patch pattern and the accent the few at the other
        const c = palette[u < 0.62 ? (u < 0.24 ? 2 : 0) : 1];
        const k = b * (ty ? 0.9 : 1);      // spires a shade deeper than the broad trees
        return new THREE.Color(c[0] * k, c[1] * k, c[2] * k);
    }
    const list = ty ? CONIFER_TINTS : BROADLEAF_TINTS;
    let total = 0;
    for (const [, w] of list) total += w;
    let a = u * total, c = list[0][0];
    for (const [t, w] of list) if ((a -= w) <= 0) { c = t; break; }
    return new THREE.Color(c[0] * b, c[1] * b, c[2] * b);
}

class Vegetation {
    constructor(scene, kit) {
        this.scene = scene;
        this.geos = treeGeometries();
        this.kit = kit;
        this.mat = foliageMaterial();
        // vine leaves hang weeping fronds from the Blender leaves atlas
        this.vineLeafMat = foliageMaterial(null, textures().leaves);
        // vine strands sway with the same wind as their leaves (foliageMaterial)
        this.glowMat = addWind(glowMaterial({ roughness: 0.8 }, "#ff9a5a"), 0.5, false);
        this.vineMat = addWind(glowMaterial({ roughness: 0.85, map: textures().bark }, "#9b7cff"), 1, false);
        if (kit) {
            // the kit trees are about 100 m tall: their sway grows over their whole height
            this.leafMat = foliageMaterial(null, textures().alien, false, 1, true);
            this.leafMat.userData.windHeight = 100;
            // the near trees: smaller leaf cards that each move on their own stem
            let ls = 7;
            for (const sp of ["canopy", "spire"]) for (const v of kit[sp]) { v.leaves = leafCards(v.leaves, 131 * ls++); barkLods(v.bark); dropCurtains(v.lo); }
            this.leafHiMat = foliageMaterial(null, textures().sprigs, false, 1, true, true);
            this.leafHiMat.userData.windHeight = 100;
            this.leafHiMat.userData.cards = this.leafHiMat.userData.limbs = true;
            const bm = barkMaterial();
            bm.userData.windHeight = 100;
            bm.userData.limbs = true;
            this.barkMat = addWind(bm, 1, false);
            // flowers that burst open on the near trees as the dragon passes (blossoms.js)
            addBlossoms(kit);
            this.blossomMat = blossomMaterial();
        }
        this.groups = [];
        this.hiRange = 600;      // set from the quality level
        this.groundRange = 300;  // ground cover (0: none)
        this.vineHi = 500;       // detailed vines within this distance of the camera
        this.hiTrees = 340;      // at most this many detailed trees at once (the nearest)
        this.leafReach = 1;      // how far out trees keep their full leaves (1: all six sprigs to 160 m)
        this.barkReach = 1;      // the same for their thin twigs
        this.vineSwap = new NearSwap(scene, 200);
        this.ground = kit ? new Ground(scene) : null;
        this.CHUNK = 190;        // forest patch size for the near trees (small, so only close trees get full detail)
    }

    _instanced(geo, mat, list, colors = null) {
        const im = new THREE.InstancedMesh(geo, mat, list.length);
        list.forEach((m, k) => im.setMatrixAt(k, m));
        if (colors) colors.forEach((c, k) => im.setColorAt(k, c));
        im.computeBoundingSphere();
        const lods = geo.userData.lods;
        // patches further off are drawn with fewer, larger sprigs and plainer wood
        if (lods) im.onBeforeRender = (r, s, cam) => {
            const b = im.boundingSphere, away = _camPos.setFromMatrixPosition(cam.matrixWorld).distanceTo(b.center) - b.radius * 0.5;
            const k = geo.userData.wood ? this.barkReach : this.leafReach;
            geo.setDrawRange(...lods[away > 480 * k ? 2 : away > 160 * k ? 1 : 0]);
        };
        this.scene.add(im);
        return im;
    }

    add(e, trees, vines) {
        const group = { e, meshes: [], chunks: [], lo: new Map() };
        const scaleFor = e.small ? 0.7 : 1;
        const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
        const rand = mulberry32((e.seed || 3) * 17);
        const palette = this.kit ? islandPalette(e) : null;
        const tintRand = mulberry32((e.seed || 3) * 29);   // separate, so the forest layout doesn't change
        // sort trees by kind (0 canopy, 1 spire, 2 glow plant) and, with the kit, variant;
        // with the kit, canopy and spire trees are also gathered into forest patches
        const sets = new Map(), chunks = new Map();
        for (let i = 0; i < trees.length; i += 5) {
            const t = trees[i + 4];
            const ty = e.glowy ? (t < 0.45 ? 2 : t < 0.8 ? 0 : 1) : t < 0.66 ? 0 : t < 0.9 ? 1 : 2;
            const sc = trees[i + 3] * scaleFor;
            p.set(trees[i] + e.pos[0], trees[i + 1] + e.pos[1] - 2, trees[i + 2] + e.pos[2]);
            q.setFromEuler(new THREE.Euler((rand() - 0.5) * 0.12, rand() * 6.28, (rand() - 0.5) * 0.12));
            s.set(sc, sc * (0.8 + rand() * 0.5), sc);
            const variants = this.kit && ty < 2 ? this.kit[ty ? "spire" : "canopy"].length : 1;
            const key = ty * 10 + Math.min(variants - 1, Math.floor(rand() * variants));
            if (!sets.has(key)) sets.set(key, []);
            const list = sets.get(key);
            const tree = { m: m4.compose(p, q, s).clone(), key, index: list.length, c: ty < 2 ? leafTint(ty, trees[i], trees[i + 2], e.seed || 3, tintRand, palette) : null };
            list.push(tree);
            if (this.kit && ty < 2) {
                const ck = Math.floor(trees[i] / this.CHUNK) + "," + Math.floor(trees[i + 1] / this.CHUNK) + "," + Math.floor(trees[i + 2] / this.CHUNK);
                if (!chunks.has(ck)) chunks.set(ck, { trees: [], center: new THREE.Vector3(), hi: false, meshes: null, r: 0 });
                const c = chunks.get(ck);
                c.trees.push(tree);
                c.center.add(p);
            }
        }
        // far versions: one instanced mesh per kind and variant for the whole island
        for (const [key, list] of sets) {
            const ty = Math.floor(key / 10), v = key % 10;
            const kitTree = this.kit && ty < 2;
            const geo = kitTree ? this.kit[ty ? "spire" : "canopy"][v].lo : [this.geos.umbrella, this.geos.spire, this.geos.glowPlant][ty];
            const mat = ty === 2 ? this.glowMat : kitTree ? this.leafMat : this.mat;
            const im = this._instanced(geo, mat, list.map((t) => t.m), kitTree ? list.map((t) => t.c) : null);
            group.lo.set(key, im);
            group.meshes.push(im);
        }
        // near versions are built per forest patch the first time you come close
        const tp = new THREE.Vector3();
        for (const c of chunks.values()) {
            c.center.multiplyScalar(1 / c.trees.length);
            for (const t of c.trees) c.r = Math.max(c.r, c.center.distanceTo(tp.setFromMatrixPosition(t.m)));
            c.r += 30;
            group.chunks.push(c);
        }
        // vines: each uses the nearer of two built lengths, scaled to fit
        const byVariant = [[], []];
        for (let k = 0; k < vines.length / 4; k++) {
            const len = vines[k * 4 + 3] * 55 * (e.small ? 0.6 : 1);
            const vi = len < 40 ? 0 : 1;
            p.set(vines[k * 4] + e.pos[0], vines[k * 4 + 1] + e.pos[1] + 2, vines[k * 4 + 2] + e.pos[2]);
            q.setFromEuler(new THREE.Euler(0, rand() * 6.28, 0));
            s.setScalar(Math.max(0.35, len / this.geos.vines[vi].L));
            byVariant[vi].push(m4.compose(p, q, s).clone());
        }
        group.vinesLo = [];
        byVariant.forEach((list, vi) => {
            if (!list.length) return;
            const V = this.geos.vines[vi], L = this.geos.vinesLo[vi];
            const lo = [this._instanced(L.strand, this.vineMat, list), this._instanced(L.leaves, this.vineLeafMat, list)];
            group.vinesLo.push(...lo);
            this.vineSwap.add(list.map((m) => ({ m })), lo, [[V.strand, this.vineMat], [V.leaves, this.vineLeafMat]]);
        });
        this.groups.push(group);
    }

    // Shader warm-up: one hidden near tree of each kind (the loading screen's warm-up
    // draws hidden things once), so the first forest you fly up to doesn't stall.
    finish() {
        if (!this.kit) return;
        const m = new THREE.Matrix4().makeTranslation(0, -1e5, 0);
        for (const sp of ["canopy", "spire"]) for (const v of this.kit[sp]) {
            for (const [geo, mat] of [[v.bark, this.barkMat], [v.leaves, this.leafHiMat], [v.blossom, this.blossomMat]]) this._instanced(geo, mat, [m]).visible = false;
        }
    }

    _setHi(g, c, hi) {
        c.hi = hi;
        if (hi && !c.meshes) {
            const byKey = new Map();
            for (const t of c.trees) { if (!byKey.has(t.key)) byKey.set(t.key, []); byKey.get(t.key).push(t); }
            c.meshes = [];
            for (const [key, list] of byKey) {
                const v = this.kit[Math.floor(key / 10) ? "spire" : "canopy"][key % 10];
                c.meshes.push(this._instanced(v.bark, this.barkMat, list.map((t) => t.m)), this._instanced(v.leaves, this.leafHiMat, list.map((t) => t.m), list.map((t) => t.c)),
                    this._instanced(v.blossom, this.blossomMat, list.map((t) => t.m)));
            }
        }
        if (c.meshes) for (const m of c.meshes) m.visible = hi;
        // hide the far versions of these trees while the near ones show
        const touched = new Set();
        for (const t of c.trees) {
            const im = g.lo.get(t.key);
            im.setMatrixAt(t.index, hi ? ZERO : t.m);
            touched.add(im);
        }
        for (const im of touched) im.instanceMatrix.needsUpdate = true;
    }

    // Hide forests on far islands (they're sub-pixel there anyway); trees near the camera
    // use the detailed Blender models (the nearest patches first, up to hiTrees trees);
    // vines get a detailed version up close, a light one at middle distance, and none
    // beyond that.
    // Near-tree reach depends on where the patch is in view: well over twice as far straight
    // ahead (plus how far the dragon flies in a second and a half), the plain range off to
    // the side, and less behind the camera, where nothing is seen. So the swap to the detailed
    // trees happens far out in front instead of just as the dragon arrives, for about the
    // same number of detailed trees in all.
    update(cam, range, camera = null) {
        const VINE_HI = this.vineHi, VINE_LO = Math.min(range, 4500);
        const HI = this.hiRange;
        const fwd = _fwd.set(0, 0, 0);
        if (camera) camera.getWorldDirection(fwd);
        const ahead = Math.min(shared.uDragonVel.value.length(), 400) * 1.5;
        const wanted = [];
        this.ground?.update(cam, this.groundRange);
        this.rocks?.update(cam, range);
        for (const g of this.groups) {
            const d = Math.hypot(g.e.pos[0] - cam.x, g.e.pos[1] - cam.y, g.e.pos[2] - cam.z) - (g.e.r || 500);
            const vis = d < range;
            for (const m of g.meshes) m.visible = vis;
            for (const m of g.vinesLo) m.visible = d < VINE_LO;
            for (const c of g.chunks) {
                const dist = c.center.distanceTo(cam), dc = dist - c.r;
                let lim = HI;
                if (camera && dc > 0) {
                    // angle off the view axis to the nearest edge of the patch
                    const cosA = _to.subVectors(c.center, cam).dot(fwd) / dist;
                    const a = Math.max(0, Math.acos(Math.min(1, Math.max(-1, cosA))) - Math.atan(c.r / dist));
                    const ca = Math.cos(a);
                    const front = THREE.MathUtils.smoothstep(ca, 0.35, 0.92);
                    lim = ca >= 0.35 ? HI * (1 + 1.3 * front) + ahead * front : HI * Math.max(0.6, 1 + (ca - 0.35) * 0.5);
                }
                // a little hysteresis so a patch on the boundary doesn't flip every frame
                // (patches already detailed also sort a little nearer than they are)
                if (vis && dc < lim * (c.hi ? 1.2 : 1)) wanted.push([c.hi ? dc * 0.85 - 20 : dc, g, c]);
                else if (c.hi) this._setHi(g, c, false);
            }
        }
        // nearest patches first, until the limit on detailed trees is reached; patches
        // never built yet are built a couple per frame
        wanted.sort((a, b) => a[0] - b[0]);
        let trees = 0, built = 0;
        for (const [, g, c] of wanted) {
            const ok = trees === 0 || trees + c.trees.length <= this.hiTrees;
            if (ok) trees += c.trees.length;
            if (ok === c.hi) continue;
            if (ok && !c.meshes && built++ >= 2) continue;
            this._setHi(g, c, ok);
        }
        this.vineSwap.update(cam, VINE_HI);
    }
}
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _fwd = new THREE.Vector3(), _to = new THREE.Vector3();

// ---------------------------------------------------------------------------------
// Ground cover: clumps of grass, ferns, flowers and low bushes on the grassy tops,
// from the Blender undergrowth atlas. Only patches near the camera exist; each clump
// shrinks into the ground toward the edge of the range, so they never pop in.

const GROUND_CELLS = [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]];     // grass, fern, flowers, bush
const GROUND_SIZE = [[7, 4.5], [9, 6.5], [6.5, 5], [10, 6]];         // width, height (m)

function groundMaterial(range) {
    const m = foliageMaterial(null, textures().undergrowth);
    const base = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => {
        base.call(m, sh, r);
        sh.uniforms.uGroundRange = range;
        // calmer greens, to match the grass they stand in (DETAIL_COLOR in gfx.js); petals keep their colour
        sh.fragmentShader = sh.fragmentShader.replace("#include <color_fragment>", `#include <color_fragment>
            {
                float lum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
                float green = smoothstep(0.0, 0.06, diffuseColor.g - max(diffuseColor.r, diffuseColor.b));
                diffuseColor.rgb = mix(diffuseColor.rgb, lum * vec3(0.72, 0.86, 0.5), green * 0.75);
            }`);
        sh.vertexShader = sh.vertexShader
            .replace("#include <common>", "#include <common>\nattribute vec2 aCell;\nuniform float uGroundRange;")
            .replace("#include <uv_vertex>", "#include <uv_vertex>\n#ifdef USE_MAP\nvMapUv += aCell;\n#endif")
            .replace("#include <project_vertex>", `{
                vec3 gp = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
                float f = smoothstep(uGroundRange, uGroundRange * 0.7, distance(gp, cameraPosition));
                // a gentle sway, more at the tips, then sink into the ground with distance
                transformed.x += sin(uTime * 1.7 + gp.x * 0.05 + gp.z * 0.04) * position.y * 0.07;
                // flattened and flicked about by the dragon's air (skim low for a trail)
                {
                    float ag;
                    float since;
                    vec3 pw = dragonAir(gp + vec3(0.0, 2.0, 0.0), since, ag);
                    pw = pw * springy(since, 5.0, 1.6) * 5.0 + vec3(sin(uTime * 11.0 + gp.x), -1.0, cos(uTime * 9.0 + gp.z)) * ag * 0.8;
                    mat3 gm = mat3(modelMatrix * instanceMatrix);
                    transformed += transpose(gm) * pw / max(dot(gm[0], gm[0]), 1e-4) * clamp(position.y, 0.0, 1.0) * 0.55;
                }
                transformed *= f;
            }
            #include <project_vertex>`);
    };
    const key = m.customProgramCacheKey;
    m.customProgramCacheKey = () => key() + "ground4";
    return m;
}

function groundGeometry() {
    // three crossed upright cards; normals lean up so a clump shades like the ground it's on
    const parts = [];
    for (let k = 0; k < 3; k++) {
        parts.push({ geo: new THREE.PlaneGeometry(1, 1), matrix: M4([0, 0.5, 0], [0, (k * Math.PI) / 3, 0]), color: "#c9d4b4", uvRect: [0.004, 0.496, 0.496, 0.004], normalFrom: [0, -1.2, 0] });
    }
    return buildParts(parts);
}

class Ground {
    constructor(scene) {
        this.scene = scene;
        this.range = { value: 300 };
        this.mat = groundMaterial(this.range);
        this.geo = groundGeometry();
        this.CHUNK = 160;
        this.chunks = [];
    }

    // Scatter clumps over the grassy, level parts of an island's surface mesh (local
    // coordinates). Each surface vertex stands for about cell x cell square metres.
    add(e, r) {
        const P = r.position, N = r.normal, C = r.color;
        const c = e.cell || 8, per = (c * c) / 45;
        const rand = mulberry32((e.seed || 5) * 131 + 9);
        const map = new Map(), near = { edge: Infinity, level: 0 };
        const t = new THREE.Vector3(), b = new THREE.Vector3(), n = new THREE.Vector3();
        for (let v = 0; v < P.length / 3; v++) {
            const ny = N[v * 3 + 1];
            if (ny < 0.8 || C[v * 3 + 1] - C[v * 3] < 0.03) continue;
            let k = Math.floor(per) + (rand() < per % 1 ? 1 : 0);
            if (!k) continue;
            n.set(N[v * 3], ny, N[v * 3 + 2]);
            t.set(1, 0, 0).addScaledVector(n, -n.x).normalize();
            b.crossVectors(n, t);
            // meadows: flowers gather in patches, ferns in the damper hollows
            const meadow = Math.sin(P[v * 3] * 0.013 + e.pos[0]) * Math.sin(P[v * 3 + 2] * 0.011 - e.pos[2]);
            while (k--) {
                const du = (rand() - 0.5) * c, dv = (rand() - 0.5) * c;
                const x = P[v * 3] + t.x * du + b.x * dv, y = P[v * 3 + 1] + t.y * du + b.y * dv - 0.4, z = P[v * 3 + 2] + t.z * du + b.z * dv;
                bedAt(e, x, z, near);
                if (near.edge < 0.5) continue;
                const q = rand(), bank = near.edge < 9;
                const ty = bank ? (q < 0.6 ? 1 : 0) : meadow > 0.35 ? (q < 0.55 ? 2 : 0) : q < 0.55 ? 0 : q < 0.75 ? 1 : q < 0.9 ? 3 : 2;
                const key = Math.floor(x / this.CHUNK) + "," + Math.floor(z / this.CHUNK);
                if (!map.has(key)) map.set(key, []);
                map.get(key).push(x + e.pos[0], y + e.pos[1], z + e.pos[2], ty, (0.7 + rand() * 0.6) * (bank ? 1.25 : 1), rand() * 6.283);
            }
        }
        for (const list of map.values()) {
            const data = new Float32Array(list);
            const center = new THREE.Vector3();
            for (let i = 0; i < data.length; i += 6) center.x += data[i], center.y += data[i + 1], center.z += data[i + 2];
            center.multiplyScalar(6 / data.length);
            let rad = 0;
            for (let i = 0; i < data.length; i += 6) rad = Math.max(rad, Math.hypot(data[i] - center.x, data[i + 1] - center.y, data[i + 2] - center.z));
            this.chunks.push({ data, center, r: rad + 10, mesh: null });
        }
    }

    _build(ch) {
        const d = ch.data, n = d.length / 6;
        const im = new THREE.InstancedMesh(this.geo, this.mat, n);
        const cell = new Float32Array(n * 2);
        const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
        for (let i = 0; i < n; i++) {
            const ty = d[i * 6 + 3], sc = d[i * 6 + 4], [w, h] = GROUND_SIZE[ty];
            p.set(d[i * 6], d[i * 6 + 1], d[i * 6 + 2]);
            q.setFromAxisAngle(Y, d[i * 6 + 5]);
            s.set(w * sc, h * sc, w * sc);
            im.setMatrixAt(i, m4.compose(p, q, s));
            cell[i * 2] = GROUND_CELLS[ty][0]; cell[i * 2 + 1] = GROUND_CELLS[ty][1];
        }
        im.geometry = this.geo.clone();     // own instance attribute per patch
        im.geometry.setAttribute("aCell", new THREE.InstancedBufferAttribute(cell, 2));
        im.computeBoundingSphere();
        this.scene.add(im);
        ch.mesh = im;
    }

    finish() {
        // warm-up copy (drawn once while loading, then hidden)
        const ch = { data: new Float32Array([0, -1e5, 0, 0, 1, 0]), center: new THREE.Vector3(0, -1e5, 0), r: 1, mesh: null };
        this._build(ch);
        ch.mesh.visible = false;
    }

    update(cam, range) {
        this.range.value = range;
        for (const ch of this.chunks) {
            const d = ch.center.distanceTo(cam) - ch.r;
            if (d < range) {
                if (!ch.mesh) this._build(ch);
                ch.mesh.visible = true;
            } else if (ch.mesh) {
                ch.mesh.visible = false;
                // free patches left far behind
                if (d > range * 3) { this.scene.remove(ch.mesh); ch.mesh.geometry.dispose(); ch.mesh.dispose(); ch.mesh = null; }
            }
        }
    }
}

// ---------------------------------------------------------------------------------
// Rocks from the Blender rock kit (tools/blender/build_rocks.py): mossy boulders half
// sunk into the island tops, shards hanging from the undersides, and panels of broken
// stone set into the cliff faces. They share the island material, so the cliff detail,
// strata and moss carry straight across. Detailed copies near the camera, light ones further out.

async function loadRockModels() {
    if (new URLSearchParams(location.search).get("trees") === "classic") return null;
    try {
        const gltf = await new GLTFLoader().loadAsync(new URL("../models/rocks.glb", import.meta.url).href);
        const out = {};
        gltf.scene.traverse((o) => {
            if (!o.isMesh) return;
            const g = o.geometry;
            for (const k of ["_GLOW", "_glow"]) if (g.attributes[k]) { g.setAttribute("glow", g.attributes[k]); g.deleteAttribute(k); }
            if (!g.attributes.glow) g.setAttribute("glow", new THREE.BufferAttribute(new Float32Array(g.attributes.position.count), 1));
            const m = o.name.match(/^(\w+?)_(hi|lo)$/);
            if (m) (out[m[1]] ??= {})[m[2]] = g;
        });
        if (!out.boulder1 || !out.shard) throw new Error("rock kit incomplete");
        return out;
    } catch (e) {
        console.warn("rock models failed, islands go without", e);
        return null;
    }
}

class Rocks {
    constructor(scene, kit, mat) {
        this.scene = scene;
        this.kit = kit;
        this.mat = mat;
        // shards hang in the shadow of the island above, which the renderer doesn't cast:
        // same rock material, with most of the direct sunlight taken away
        this.shadeMat = glowMaterial({ roughness: 0.95 }, null, false, true);
        const base = this.shadeMat.onBeforeCompile;
        this.shadeMat.onBeforeCompile = (sh, r) => {
            base.call(this.shadeMat, sh, r);
            sh.fragmentShader = sh.fragmentShader.replace("#include <lights_fragment_end>",
                "#include <lights_fragment_end>\nreflectedLight.directDiffuse *= 0.12;\nreflectedLight.directSpecular *= 0.12;");
        };
        const key = this.shadeMat.customProgramCacheKey;
        this.shadeMat.customProgramCacheKey = () => key() + "shaded";
        this.groups = [];
        this.cragRange = 2500;    // cliff panels within this distance of the island
        this.hiRange = 500;       // detailed rocks within this distance of the camera
        this.swap = new NearSwap(scene, 250);
    }

    add(e, r) {
        if (e.kind === "bridge") return;
        const P = r.position, N = r.normal, C = r.color;
        const c = e.cell || 8;
        const rand = mulberry32((e.seed || 7) * 977 + 3);
        const lists = { boulder1: [], boulder2: [], shard: [] };
        const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), q2 = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), n = new THREE.Vector3();
        const Y = new THREE.Vector3(0, 1, 0), DOWN = new THREE.Vector3(0, -1, 0), O = new THREE.Vector3(...e.pos);
        const k = e.small ? 0.6 : 1;
        // each rock takes the colour of the island where it sits (relative to the kit's
        // own rock colour), so it belongs to that cliff; boulders on grass keep their moss
        const BASE = [0.32, 0.27, 0.21];
        const tint = (v, grey) => {
            const cr = C[v * 3], cg = C[v * 3 + 1], cb = C[v * 3 + 2];
            if (grey) return new THREE.Color(0.8, 0.8, 0.8);    // the ground there is grass, not rock
            return new THREE.Color(Math.min(1.6, cr / BASE[0]), Math.min(1.6, cg / BASE[1]), Math.min(1.6, cb / BASE[2]));
        };
        const near = { edge: Infinity, level: 0 };
        for (let v = 0; v < P.length / 3; v++) {
            n.set(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]);
            const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
            // rocks gather in outcrops rather than spreading evenly
            const clump = Math.max(0, Math.sin(x * 0.013 + z * 0.011 + (e.seed || 0)) * Math.sin(z * 0.015 - y * 0.009));
            const area = c * c;
            if (n.y > 0.75) {
                if (rand() > (area / 2500) * clump * 2.5) continue;
                bedAt(e, x, z, near);
                if (near.edge < 6) continue;        // the water has stones of its own (_banks)
                const sc = (4 + rand() * rand() * 14) * k;
                // half sunk, leaning with the slope
                p.set(x, y - sc * 0.3, z).add(O);
                q.setFromUnitVectors(Y, n.clone().lerp(Y, 0.5).normalize()).multiply(q2.setFromAxisAngle(Y, rand() * 6.28));
                s.set(sc * (0.8 + rand() * 0.4), sc * (0.7 + rand() * 0.5), sc * (0.8 + rand() * 0.4));
                lists[rand() < 0.5 ? "boulder1" : "boulder2"].push([m4.compose(p, q, s).clone(), tint(v, true)]);
            } else if (n.y < -0.45) {
                if (rand() > (area / 2600) * (0.3 + clump) * 1.5) continue;
                // a shard hanging point-down from the underside, its root buried in the rock
                const sc = (16 + rand() * rand() * 44) * k;
                p.set(x, y, z).addScaledVector(n, -sc * 0.5).add(O);
                q.setFromUnitVectors(Y, DOWN.clone().lerp(n, 0.3).normalize()).multiply(q2.setFromAxisAngle(Y, rand() * 6.28));
                s.set(sc * 1.3, sc * (1 + rand() * 0.6), sc * 1.3);
                if (entitySDF(e, x - n.x * sc, y + sc * 0.8, z - n.z * sc) > 0) continue;      // a thin ledge: its root would stick out on top
                lists.shard.push([m4.compose(p, q, s).clone(), tint(v, false)]);
            }
        }
        this._banks(e, lists, k);
        this._crags(e, r, lists, tint);
        const g = { e, lo: [] };
        for (const [name, list] of Object.entries(lists)) {
            if (!list.length || !this.kit[name]) continue;
            const mat = name === "shard" ? this.shadeMat : this.mat;
            const im = new THREE.InstancedMesh(this.kit[name].lo, mat, list.length);
            list.forEach(([m, col], j) => { im.setMatrixAt(j, m); im.setColorAt(j, col); });
            im.computeBoundingSphere();
            im.visible = false;
            im.userData.crag = name.startsWith("crag");
            this.scene.add(im);
            g.lo.push(im);
            this.swap.add(list.map(([m, c]) => ({ m, c })), [im], [[this.kit[name].hi, mat]]);
        }
        this.groups.push(g);
    }

    // Stones along the water: a tumbled ring round each spring (heaped on one side, where
    // the water wells out from under them), and a scatter down both banks of the stream,
    // with a few standing in it.
    _banks(e, lists, k) {
        const W = e.water;
        if (!W) return;
        const rand = mulberry32((e.seed || 7) * 419 + 11);
        const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), E = new THREE.Euler();
        const grey = new THREE.Color(0.78, 0.78, 0.8), near = { edge: 0, level: 0 };
        const put = (x, z, sc, sink) => {
            const bed = bedAt(e, x, z, near);
            if (bed === Infinity) return;
            let y = bed + 4;
            while (y > bed - 30 && entitySDF(e, x, y, z) > 0) y -= 1;      // the ground may lie below its limit
            p.set(x + e.pos[0], y - sc * sink + e.pos[1], z + e.pos[2]);
            q.setFromEuler(E.set((rand() - 0.5) * 0.5, rand() * 6.28, (rand() - 0.5) * 0.5));
            s.set(sc * (0.8 + rand() * 0.5), sc * (0.6 + rand() * 0.5), sc * (0.8 + rand() * 0.5));
            lists[rand() < 0.5 ? "boulder1" : "boulder2"].push([m4.compose(p, q, s).clone(), grey]);
        };
        for (const o of W.pools) {
            const heap = rand() * 6.28, n = Math.round(10 + o.r * 0.45);
            for (let i = 0; i < n; i++) {
                const a = (i / n) * 6.28 + (rand() - 0.5) * 0.5, h = Math.max(0, Math.cos(a - heap)), R = poolRadius(o, a);
                if (rand() > 0.55 + h) continue;
                put(o.x + Math.cos(a) * (R + rand() * 4 * k), o.z + Math.sin(a) * (R + rand() * 4 * k), (2.5 + rand() * 4 + h * h * 9 * rand()) * k, 0.3);
            }
        }
        for (const pts of W.streams) for (let i = 1; i < pts.length - 1; i++) {
            const a = pts[i - 1], b = pts[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / L, nz = (b[0] - a[0]) / L;
            const steep = Math.min(1, (a[2] - b[2]) / L / 0.25);
            for (const sd of [-1, 1]) if (rand() < 0.3 + 0.4 * steep) { const o = (b[3] + (rand() - 0.25) * 5 * k) * sd; put(b[0] + nx * o, b[1] + nz * o, (1.8 + rand() * rand() * 7) * k, 0.3); }
            if (rand() < 0.12 + 0.3 * steep && b[3] > 4) { const o = (rand() - 0.5) * b[3] * 1.2; put(b[0] + nx * o, b[1] + nz * o, (W.depth * 0.9 + rand() * 2.5) * (e.small ? 0.8 : 1), 0.1); }
        }
    }

    // Broken cliff faces: panels of cracked columns, ledges and blocks (crag1..4) laid over
    // the steep sides, close enough to run together but with bare rock left in places.
    // Their edges sink into the island, and they stand out only a few metres, because
    // the dragon collides with the island underneath and not with them.
    _crags(e, r, lists, tint) {
        const kinds = ["crag1", "crag2", "crag3", "crag4"].filter((k) => this.kit[k]);
        if (!kinds.length) return;
        for (const k of kinds) lists[k] = [];
        const P = r.position, N = r.normal, nv = P.length / 3;
        const rand = mulberry32((e.seed || 7) * 613 + 5);
        const steep = [];
        for (let v = 0; v < nv; v++) if (Math.abs(N[v * 3 + 1]) < 0.5) steep.push(v);
        for (let i = steep.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [steep[i], steep[j]] = [steep[j], steep[i]]; }
        const S = 60, grid = new Map(), key = (a, b, c) => a + "," + b + "," + c;
        const O = new THREE.Vector3(...e.pos), n = new THREE.Vector3(), up = new THREE.Vector3(), right = new THREE.Vector3(), p = new THREE.Vector3(), m4 = new THREE.Matrix4();
        const [s0, s1] = e.small ? [11, 11] : [24, 26];
        const ab = new THREE.Vector3(), ap = new THREE.Vector3();
        next: for (const v of steep) {
            const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
            if (r.color[v * 3 + 1] > r.color[v * 3] + 0.01) continue;      // mossy: the tint would turn the whole panel green
            // bare stretches
            if (Math.sin(x * 0.011 + (e.seed || 0)) * Math.sin(z * 0.012 + y * 0.01) > 0.62) continue;
            const sc = s0 + rand() * s1;
            const gx = Math.floor(x / S), gy = Math.floor(y / S), gz = Math.floor(z / S);
            for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
                for (const o of grid.get(key(gx + a, gy + b, gz + c)) || []) if (Math.hypot(o[0] - x, o[1] - y, o[2] - z) < (o[3] + sc) * 0.95) continue next;
            }
            // nothing that would narrow a tunnel
            for (const h of e.holes || []) {
                ab.set(h.b[0] - h.a[0], h.b[1] - h.a[1], h.b[2] - h.a[2]); ap.set(x - h.a[0], y - h.a[1], z - h.a[2]);
                const t = Math.min(1, Math.max(0, ap.dot(ab) / ab.lengthSq()));
                if (ap.addScaledVector(ab, -t).length() < h.r * 1.12 + 6) continue next;
            }
            // nor stand in a waterfall
            for (const f of this.falls?.list || []) {
                if (f.rising) continue;
                const d = f.lip.y - (y + O.y), fx = x + O.x - f.lip.x, fz = z + O.z - f.lip.z;
                if (d > -60 && d < 260 && Math.abs(fx * f.tangent.x + fz * f.tangent.z) < f.w * 0.8 + sc && Math.abs(fx * f.normal.x + fz * f.normal.z) < 70) continue next;
            }
            n.set(N[v * 3], N[v * 3 + 1] * 0.7, N[v * 3 + 2]).normalize();
            right.set(0, 1, 0).cross(n).normalize().addScaledVector(up.set(0, 1, 0), (rand() - 0.5) * 0.3);
            up.copy(n).cross(right).normalize(); right.copy(up).cross(n);
            const deep = Math.min(sc * 0.62, 24);
            // the face must be flat enough here for the panel to lie on: no edge in mid-air
            for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                ap.set(x, y, z).addScaledVector(right, a * sc * 0.75).addScaledVector(up, b * sc * 0.75);
                if (entitySDF(e, ap.x, ap.y, ap.z) > deep * 0.3) continue next;
            }
            const k = key(gx, gy, gz);
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push([x, y, z, sc]);
            p.set(x, y, z).add(O);
            m4.makeBasis(right.clone().multiplyScalar(sc * (0.95 + rand() * 0.4)), up.clone().multiplyScalar(sc * (0.95 + rand() * 0.3)), n.clone().multiplyScalar(deep)).setPosition(p);
            lists[kinds[Math.floor(rand() * kinds.length)]].push([m4.clone(), tint(v, false)]);
        }
    }

    update(cam, range) {
        for (const g of this.groups) {
            const d = Math.hypot(g.e.pos[0] - cam.x, g.e.pos[1] - cam.y, g.e.pos[2] - cam.z) - (g.e.r || 500);
            const vis = d < Math.min(range, 7000);
            for (const m of g.lo) m.visible = vis && (!m.userData.crag || d < this.cragRange);
        }
        this.swap.update(cam, this.hiRange);
    }
}

// ---------------------------------------------------------------------------------
// Waterfalls: a brook runs to the rim, follows the rock over the edge, leaps clear, arcs
// and spreads as it falls, and dissolves into drifting mist far below. Each fall is a
// broad curtain (curved across, so it has body from the side) with thinner strands of
// its own beside it.

export class Waterfalls {
    constructor(scene, entities) {
        this.list = [];
        this.u = { uTime: shared.uTime, uSunColor: shared.uSunColor, uHaze: shared.uHaze, uGlow: shared.uGlow, uSunDir: shared.uSunDir };
        this.mat = new THREE.ShaderMaterial({
            uniforms: this.u, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
            vertexShader: `
                // aDrop: metres along the water, 0 at the lip, negative on the brook above it
                attribute float aLen, aDrop, aDir, aSeed; attribute vec3 aTan; uniform float uTime;
                varying vec2 vUv; varying float vLen, vDist, vDir, vDrop, vSeed;
                void main(){
                    vUv = uv; vLen = aLen; vDir = aDir; vDrop = aDrop; vSeed = aSeed;
                    // the lower fall swings slowly on the wind
                    float k = smoothstep(60.0, 1100.0, aDrop) * step(0.0, aDir);
                    vec3 p = position + aTan * k * (sin(uTime * 0.31 + aSeed * 6.0 - aDrop * 0.005) * 16.0 + sin(uTime * 0.83 + aSeed * 11.0 - aDrop * 0.016) * 5.0);
                    vec4 mv = modelViewMatrix * vec4(p, 1.); vDist = length(mv.xyz); gl_Position = projectionMatrix * mv; }`,
            fragmentShader: `
                uniform float uTime, uGlow; uniform vec3 uSunColor, uHaze, uSunDir;
                varying vec2 vUv; varying float vLen, vDist, vDir, vDrop, vSeed;
                float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233)))*43758.5453); }
                float n(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f); return mix(mix(h(i),h(i+vec2(1,0)),f.x), mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x), f.y); }
                void main(){
                    float drop = max(vDrop, 0.0), t = vUv.y;
                    // water accelerates as it falls, so the streaks stretch: distance grows with
                    // the square of time, so time-from-the-lip goes with its square root
                    float ft = vDir > 0.0 ? (vDrop < 0.0 ? vDrop * 0.09 : sqrt(drop + 25.0) * 0.9 - 4.5) : t * vLen * 0.035;
                    float flow = ft - uTime * 1.6 * vDir + vSeed * 40.0;
                    // threads of water wander across the sheet and cross each other
                    float x = vUv.x + (n(vec2(vUv.x * 4.0 + vSeed * 9.0, flow * 0.35)) - 0.5) * 0.16 * smoothstep(0.0, 200.0, drop);
                    float s = n(vec2(x * 14., flow)) * 0.45 + n(vec2(x * 37., flow * 1.7 + 3.)) * 0.33 + n(vec2(x * 90., flow * 3.1 + 7.)) * 0.22;
                    // solid at the lip, then torn into plumes, then only mist
                    float tear = vDir > 0.0 ? smoothstep(20.0, 420.0, drop) : smoothstep(0.02, 0.55, t);
                    float mist = vDir > 0.0 ? smoothstep(0.25, 0.7, t) : smoothstep(0.5, 1.0, t);
                    // plumes: heavier bursts that travel down the fall
                    float plume = n(vec2(x * 3.0 + vSeed * 5.0, flow * 0.55));
                    float ragL = n(vec2(vSeed * 7.0, flow * 0.5)), ragR = n(vec2(vSeed * 7.0 + 31.0, flow * 0.5));
                    float soft = 0.1 + 0.2 * tear + 0.2 * mist + 0.25 * smoothstep(5.0, -15.0, vDrop) * step(0.0, vDir);
                    float edge = smoothstep(0.0, soft, vUv.x - 0.14 * tear * ragL) * smoothstep(0.0, soft, 1.0 - vUv.x - 0.14 * tear * ragR);
                    float a = smoothstep(0.3 + 0.14 * tear - 0.18 * (plume - 0.4), 0.78, s);
                    a = max(a, 0.4 - 0.26 * tear);
                    if (vDir > 0.0) a = max(a, (1.0 - smoothstep(0.0, 45.0, drop)) * 0.85);       // glassy lip
                    // the streaks melt into soft billows, and the billows thin away
                    float billow = n(vec2(vUv.x * 3.0 + vSeed * 3.0, flow * 0.4)) * 0.6 + n(vec2(vUv.x * 7.0, flow * 0.9 + 5.0)) * 0.4;
                    a = mix(a, (0.15 + smoothstep(0.15, 0.7, billow) * 0.7), mist);
                    a *= edge * (1.0 - smoothstep(0.62, 1.0, t)) * smoothstep(0.0, 0.03, t);
                    // deep green-blue where it's thick, white foam on the fast streaks
                    float foam = smoothstep(0.5, 0.85, s) + tear * 0.25 + mist * 0.6;
                    if (vDir > 0.0) foam += smoothstep(0.0, 12.0, vDrop) * (1.0 - smoothstep(12.0, 60.0, drop)) * 0.5;
                    vec3 col = mix(vec3(0.3, 0.5, 0.57), vec3(1.0), clamp(foam, 0.0, 1.0));
                    float sunUp = clamp(uSunDir.y * 3.0 + 0.3, 0.0, 1.0);
                    col *= 0.5 + 0.5 * uSunColor;
                    // sun glints sparkling down the sheet
                    vec2 gc = vec2(x * 160., flow * 26.);
                    float glint = step(0.992, h(floor(gc))) * smoothstep(0.5, 0.0, length(fract(gc) - 0.5)) * sunUp * (1.0 - mist);
                    col += uSunColor * glint * 3.0;
                    col += vec3(0.3, 0.9, 1.0) * uGlow * 0.3 * s;
                    col = mix(col, uHaze, clamp(1.0 - exp(-vDist * 0.00008), 0., 1.));
                    gl_FragColor = vec4(col, a * 0.9);
                    ${SHADER_END}
                }`,
        });
        for (const e of entities) {
            if (e.kind !== "island") continue;
            this._place(e);
            if (e.risingFall) this._rising(e);
        }
        this.mesh = this._build(scene);
        this.streams = this._buildStreams(scene, entities);
        this.spray = this._buildSpray(scene);
    }

    // the falls proper: one per place where water leaves an island (not their strands)
    get mains() { return this.list.filter((f) => !f.rising && !f.strand); }

    // Spray: droplets peel off each falling sheet and drift outward as they fall,
    // growing into mist. Animated entirely in the vertex shader.
    _buildSpray(scene) {
        // the first PUFFS of each fall are big soft billows of mist around its lower half,
        // the rest are droplets
        const PER = 260, PUFFS = 46;
        const falls = this.mains;
        const n = falls.length * PER;
        const lip = new Float32Array(n * 3), frame = new Float32Array(n * 4), seed = new Float32Array(n * 4);
        const rand = mulberry32(77);
        falls.forEach((f, fi) => {
            const L = f.lip;
            for (let k = 0; k < PER; k++) {
                const i = fi * PER + k;
                lip.set([L.x, L.y, L.z], i * 3);
                frame.set([f.normal.x, f.normal.z, f.w, f.drop], i * 4);
                seed.set([rand(), rand(), rand(), rand() + (k < PUFFS ? 2 : 0)], i * 4);
            }
        });
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(lip, 3));
        g.setAttribute("aFrame", new THREE.BufferAttribute(frame, 4));
        g.setAttribute("aSeed", new THREE.BufferAttribute(seed, 4));
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
        this.sprayU = { uTime: shared.uTime, uSunColor: shared.uSunColor, uHaze: shared.uHaze, uGlow: shared.uGlow, uPx: { value: 1 } };
        const m = new THREE.Points(g, new THREE.ShaderMaterial({
            uniforms: this.sprayU, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
            vertexShader: `
                attribute vec4 aFrame, aSeed; uniform float uTime, uPx; varying float vA; varying float vDist;
                void main(){
                    float puff = step(1.5, aSeed.w), sw = aSeed.w - puff * 2.0;
                    float life = fract(aSeed.x + uTime * mix(0.05 + 0.04 * aSeed.y, 0.018 + 0.012 * aSeed.y, puff));
                    float fall = mix(life * life * 0.55, 0.3 + life * 0.55, puff) * aFrame.w;           // accelerating
                    vec3 out_ = vec3(aFrame.x, 0.0, aFrame.y);
                    vec3 side = vec3(-aFrame.y, 0.0, aFrame.x);
                    // the same arc and spread as the water (Waterfalls._path)
                    float arc = 5.0 * sqrt(2.0 * fall / 9.8), spread = 1.0 + 4.2 * pow(fall / aFrame.w, 0.6);
                    float drift = puff * life * 60.0;
                    vec3 p = position + vec3(0.0, -fall, 0.0)
                        + out_ * (arc + 6.0 * (1.0 - puff) + fall * 0.05 * (aSeed.z - 0.3) + drift * (aSeed.z - 0.5))
                        + side * ((sw - 0.5) * aFrame.z * spread * mix(1.1, 1.5, puff) + drift * (aSeed.y - 0.5));
                    vec4 mv = modelViewMatrix * vec4(p, 1.0);
                    vDist = -mv.z;
                    gl_Position = projectionMatrix * mv;
                    vA = smoothstep(0.0, 0.08 + 0.2 * puff, life) * (1.0 - smoothstep(0.55, 1.0, life)) * smoothstep(9000.0, 1500.0, vDist);
                    // billows fade out right at the camera, where one would fill the screen
                    vA *= mix(1.0, 0.75 * smoothstep(40.0, 260.0, vDist), puff);
                    float size = mix((6.0 + fall * 0.08) * 260.0, (60.0 + 90.0 * life) * 900.0, puff);
                    gl_PointSize = clamp(size * uPx / max(vDist, 1.0), 1.0, mix(48.0, 300.0, puff));
                }`,
            fragmentShader: `
                uniform vec3 uSunColor, uHaze; uniform float uGlow; varying float vA; varying float vDist;
                void main(){
                    float d = length(gl_PointCoord - 0.5);
                    float a = smoothstep(0.5, 0.0, d) * vA * 0.35;
                    vec3 c = mix(vec3(0.9, 0.95, 1.0) * (0.5 + 0.6 * uSunColor), uHaze, clamp(vDist / 12000.0, 0.0, 1.0)) + vec3(0.2, 0.7, 0.9) * uGlow * 0.2;
                    gl_FragColor = vec4(c * a, a);
                    ${SHADER_END}
                }`,
        }));
        m.frustumCulled = false;
        m.renderOrder = 6;
        scene.add(m);
        return m;
    }

    setPixelScale(px) { if (this.sprayU) this.sprayU.uPx.value = px; }

    // The falls of one island, where its streams reach the rim (js/streams.js)
    _place(e) {
        for (const o of e.water?.falls || []) {
            const f = this._path(e, o, e.water.streams[o.stream]);
            if (!o.main) f.strand = true;
            else {
                const i = f.drops.findIndex((v) => v >= o.drop * 0.6);
                f.mist = f.pts[i < 0 ? f.pts.length - 1 : i].clone();
            }
            this.list.push(f);
        }
    }

    // The water's centre line: the last of the stream, then a falling arc from the lip.
    _path(e, o, stream) {
        const dx = Math.cos(o.ang), dz = Math.sin(o.ang), r0 = o.r, y0 = o.y, drop = o.drop;
        const P = (r, y) => new THREE.Vector3(e.pos[0] + dx * r, e.pos[1] + y, e.pos[2] + dz * r);
        const pts = [], drops = [];
        let i = stream.length - 1;
        while (i > 1 && Math.hypot(stream[i][0] - dx * r0, stream[i][1] - dz * r0) < (e.small ? 14 : 28)) i--;
        for (; i < stream.length - 1; i++) {
            const [x, z, y] = stream[i];
            pts.push(new THREE.Vector3(e.pos[0] + x, e.pos[1] + y + 0.2, e.pos[2] + z)); drops.push(-Math.hypot(x - dx * r0, z - dz * r0));
        }
        pts.push(P(r0, y0 + 0.2)); drops.push(0);
        const M = 34, arc = [[0, 0]];
        for (let k = 1; k <= M; k++) {
            const d = drop * Math.pow(k / M, 1.7);
            // thrown clear at about 5 m/s, but never through the rock below the lip
            let a = 5 * Math.sqrt((2 * d) / 9.8);
            if (d < 220) for (let r = r0 + a + 40; r > r0 + a; r -= 3) if (entitySDF(e, dx * r, y0 - d, dz * r) < 3) { a = r - r0 + 2; break; }
            // where rock pushes it out it leaves early and sails over, with no jog in the sheet
            while (arc.length > 1) {
                const [d1, a1] = arc[arc.length - 1], [d2, a2] = arc[arc.length - 2];
                if ((a1 - a2) * (d - d2) > (a - a2) * (d1 - d2)) break;
                arc.pop();
            }
            arc.push([d, a]);
        }
        for (let k = 1, j = 1; k <= M; k++) {
            const d = drop * Math.pow(k / M, 1.7);
            while (arc[j][0] < d - 1e-6) j++;
            const [d1, a1] = arc[j - 1], [d2, a2] = arc[j];
            pts.push(P(r0 + a1 + ((a2 - a1) * (d - d1)) / (d2 - d1), y0 + 0.2 - d)); drops.push(d);
        }
        return { pts, drops, w: o.w, drop, seed: o.seed, len: drop - drops[0], dir: 1, lip: P(r0, y0), tangent: new THREE.Vector3(-dz, 0, dx), normal: new THREE.Vector3(dx, 0, dz) };
    }

    // half its width d metres below the lip
    _half(f, d) { return (f.w / 2) * (d < 0 ? Math.max(0.35, 0.8 + d * 0.008) : 0.8 + 4.2 * Math.pow(d / f.drop, 0.6) * Math.min(1, d / 60)); }

    _rising(e) {
        // water that climbs from the pool on the summit into the sky
        const topY = e.water.pools.find((p) => p.rising).y;
        for (let k = 0; k < 3; k++) {
            const a = (k / 3) * Math.PI * 2;
            const base = new THREE.Vector3(e.pos[0] + Math.cos(a) * 40, e.pos[1] + topY, e.pos[2] + Math.sin(a) * 40);
            const pts = [];
            for (let i = 0; i <= 24; i++) {
                const t = i / 24;
                const tw = a + t * 2.2;
                pts.push(new THREE.Vector3(e.pos[0] + Math.cos(tw) * (40 + t * 120), base.y + t * 1500, e.pos[2] + Math.sin(tw) * (40 + t * 120)));
            }
            this.list.push({ pts, w: 34, len: 1600, tangent: new THREE.Vector3(-Math.sin(a), 0, Math.cos(a)), dir: -1, rising: true, seed: k * 0.37, normal: new THREE.Vector3(Math.cos(a), 0, Math.sin(a)) });
        }
    }

    _build(scene) {
        const pos = [], uv = [], lenA = [], dirA = [], dropA = [], seedA = [], tanA = [], idx = [];
        const COLS = 6;
        const up = new THREE.Vector3(0, 1, 0), side = new THREE.Vector3(), front = new THREE.Vector3();
        for (const f of this.list) {
            const base = pos.length / 3;
            let acc = 0;
            for (let i = 0; i < f.pts.length; i++) {
                if (i) acc += f.pts[i].distanceTo(f.pts[i - 1]);
                const d = f.rising ? acc : f.drops[i];
                const t = f.rising ? acc / f.len : (d - f.drops[0]) / f.len;
                const half = f.rising ? (f.w / 2) * (1 + t * 0.5) : this._half(f, d);
                side.copy(f.tangent);
                if (f.rising) {
                    side.set(f.pts[i].x - f.pts[0].x, 0, f.pts[i].z - f.pts[0].z).cross(up).normalize();
                    if (!isFinite(side.x) || side.lengthSq() < 0.5) side.copy(f.tangent);
                }
                front.copy(side).cross(up);
                if (front.dot(f.normal) < 0) front.negate();
                // the middle of the sheet stands out in front of its edges (flat on the brook)
                const belly = f.rising ? half * 0.4 : half * 0.7 * Math.min(1, Math.max(0, d) / 60);
                for (let c = 0; c <= COLS; c++) {
                    const x = c / COLS, q = x * 2 - 1;
                    const p = f.pts[i].clone().addScaledVector(side, q * half).addScaledVector(front, (1 - q * q) * belly);
                    pos.push(p.x, p.y, p.z);
                    uv.push(x, Math.min(1, t));
                    lenA.push(f.len); dirA.push(f.dir); dropA.push(d); seedA.push(f.seed);
                    tanA.push(side.x, side.y, side.z);
                }
                if (i) for (let c = 0; c < COLS; c++) {
                    const a = base + (i - 1) * (COLS + 1) + c, b = a + COLS + 1;
                    idx.push(a, a + 1, b, a + 1, b + 1, b);
                }
            }
        }
        const geo = new THREE.BufferGeometry();
        for (const [k, a, n] of [["position", pos, 3], ["uv", uv, 2], ["aLen", lenA, 1], ["aDir", dirA, 1], ["aDrop", dropA, 1], ["aSeed", seedA, 1], ["aTan", tanA, 3]]) geo.setAttribute(k, new THREE.Float32BufferAttribute(a, n));
        geo.setIndex(idx);
        geo.computeBoundingSphere();
        const m = new THREE.Mesh(geo, this.mat);
        m.renderOrder = 4;
        m.frustumCulled = false;
        scene.add(m);
        return m;
    }

    // The springs and streams on the islands' tops: flat water lying in the beds that
    // js/world.js shapes for it. One mesh for the whole sky.
    _buildStreams(scene, entities) {
        const pos = [], flow = [], edge = [], slope = [], idx = [];
        // flow: metres along and across the stream; edge: metres in from the waterline,
        // and how far the water is faded in where one piece takes over from another
        const add = (e, x, y, z, u, v, ed, a, sl) => { pos.push(x + e.pos[0], y + e.pos[1], z + e.pos[2]); flow.push(u, v); edge.push(ed, a); slope.push(sl); };
        const COLS = 8;
        for (const e of entities) {
            const W = e.water;
            if (!W) continue;
            for (const p of W.pools) {
                const base = pos.length / 3, SEG = 48, rings = [0, 0.3, 0.6, 0.85, 1, 1.07];
                for (const k of rings) for (let i = 0; i <= SEG; i++) {
                    const a = (i / SEG) * Math.PI * 2, R = poolRadius(p, a), r = R * k;
                    add(e, p.x + Math.cos(a) * r, p.y, p.z + Math.sin(a) * r, r, p.r, R - r, 1, -1);
                }
                for (let j = 0; j < rings.length - 1; j++) for (let i = 0; i < SEG; i++) {
                    const a = base + j * (SEG + 1) + i, b = a + SEG + 1;
                    idx.push(a, a + 1, b, a + 1, b + 1, b);
                }
            }
            for (const pts of W.streams) {
                // how far out of the pool each point is, so the stream takes over at its edge
                const inPool = pts.map(([x, z]) => Math.min(...W.pools.map((p) => Math.hypot(x - p.x, z - p.z) - poolRadius(p, Math.atan2(z - p.z, x - p.x)))));
                const first = Math.max(0, inPool.findIndex((d) => d > -8));
                let along = 0, base = -1;
                for (let i = first; i < pts.length; i++) {
                    const [x, z, y, h] = pts[i], A = pts[Math.max(0, i - 1)], B = pts[Math.min(pts.length - 1, i + 1)];
                    const L = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1, nx = -(B[1] - A[1]) / L, nz = (B[0] - A[0]) / L;
                    if (i > first) along += Math.hypot(x - A[0], z - A[1]);
                    const fade = Math.min(1, (i - first) / 2), sl = Math.max(0, (A[2] - B[2]) / L), row = pos.length / 3;
                    for (let c = 0; c <= COLS; c++) {
                        const v = ((c / COLS) * 2 - 1) * (h + 2.5);
                        add(e, x + nx * v, y + 0.06, z + nz * v, along, v, h - Math.abs(v), fade, sl);
                    }
                    if (base >= 0) for (let c = 0; c < COLS; c++) idx.push(base + c, row + c, base + c + 1, base + c + 1, row + c, row + c + 1);
                    base = row;
                }
            }
        }
        const geo = new THREE.BufferGeometry();
        for (const [k, a, n] of [["position", pos, 3], ["aFlow", flow, 2], ["aEdge", edge, 2], ["aSlope", slope, 1]]) geo.setAttribute(k, new THREE.Float32BufferAttribute(a, n));
        geo.setIndex(idx);
        const m = new THREE.Mesh(geo, new THREE.ShaderMaterial({
            uniforms: this.u, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
            vertexShader: `
                attribute vec2 aFlow, aEdge; attribute float aSlope;
                varying vec2 vFlow, vEdge; varying float vSlope, vDist; varying vec3 vW;
                void main(){
                    vFlow = aFlow; vEdge = aEdge; vSlope = aSlope; vW = position;
                    vec3 to = position - cameraPosition; vDist = length(to);
                    // drawn a little nearer than it is, along the line of sight, so that the
                    // coarser ground of a distant island doesn't cover it
                    float near = 0.0012 + 0.011 * smoothstep(1500.0, 2300.0, vDist);
                    gl_Position = projectionMatrix * viewMatrix * vec4(cameraPosition + to * (1.0 - near), 1.0);
                }`,
            fragmentShader: `
                uniform float uTime, uGlow; uniform vec3 uSunColor, uHaze, uSunDir;
                varying vec2 vFlow, vEdge; varying float vSlope, vDist; varying vec3 vW;
                float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233)))*43758.5453); }
                float n(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f); return mix(mix(h(i),h(i+vec2(1,0)),f.x), mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x), f.y); }
                void main(){
                    float pool = step(vSlope, -0.5), s = max(vSlope, 0.0);
                    float rapid = smoothstep(0.05, 0.3, s);
                    // ripples: carried down the stream, or spreading from where the spring wells up
                    float t = uTime * (3.5 + 6.0 * rapid);
                    vec2 q = pool > 0.5 ? vW.xz : vec2(vFlow.x - t, vFlow.y * 1.7);
                    vec2 drift = pool > 0.5 ? vec2(uTime * 0.7, -uTime * 0.5) : vec2(0.0);
                    float far = smoothstep(900.0, 200.0, vDist);
                    float a1 = n(q * 0.16 + drift * 0.2), a2 = n(q * 0.16 + vec2(0.6, 0.0) + drift * 0.2), a3 = n(q * 0.16 + vec2(0.0, 0.6) + drift * 0.2);
                    float b1 = n(q * 0.55 - drift), b2 = n(q * 0.55 + vec2(0.5, 0.0) - drift), b3 = n(q * 0.55 + vec2(0.0, 0.5) - drift);
                    vec2 slopeN = (vec2(a2 - a1, a3 - a1) * 0.35 + vec2(b2 - b1, b3 - b1) * 0.22 * far) * (0.35 + 0.65 * rapid + 0.25 * (1.0 - pool));
                    float well = pool * exp(-pow(vFlow.x / (vFlow.y * 0.42), 2.0));       // the spring itself
                    slopeN += well * vec2(cos(vFlow.x * 0.9 - uTime * 2.6)) * 0.07 * far;
                    vec3 N = normalize(vec3(slopeN.x, 1.0, slopeN.y)), V = normalize(cameraPosition - vW);
                    float light = clamp(dot(uHaze, vec3(0.33)) * 1.15, 0.06, 1.0);
                    float deep = smoothstep(0.0, 11.0, vEdge.x);
                    vec3 body = mix(vec3(0.13, 0.33, 0.29), vec3(0.02, 0.15, 0.17), deep) * light;
                    body += vec3(0.05, 0.2, 0.2) * well * light;
                    float fres = 0.03 + 0.97 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
                    vec3 R = reflect(-V, N);
                    vec3 sky = mix(uHaze, uHaze * vec3(0.5, 0.68, 0.92), smoothstep(0.05, 0.7, R.y));
                    vec3 col = mix(body, sky, clamp(fres + 0.06, 0.0, 1.0));
                    col += uSunColor * pow(max(dot(R, uSunDir), 0.0), 320.0) * 2.2 * step(0.0, uSunDir.y);
                    // broken water: white where it runs steep, in torn threads along the flow
                    float th = n(vec2(q.x * 0.12, vFlow.y * 0.9)) * 0.55 + n(vec2(q.x * 0.3 + 9.0, vFlow.y * 2.1)) * 0.45;
                    float foam = (1.0 - pool) * smoothstep(0.84 - 0.36 * rapid, 1.08 - 0.3 * rapid, th + 0.1 * rapid) * (0.6 + 0.3 * rapid);
                    // a thin, broken line of froth where the water laps its bank
                    foam = max(foam, smoothstep(1.9, 0.5, vEdge.x) * smoothstep(0.42, 0.72, n(q * 0.4 + 3.0)) * 0.55);
                    col = mix(col, vec3(0.86, 0.93, 0.96) * (0.25 + 0.75 * light) * (0.5 + 0.5 * uSunColor), foam);
                    col += vec3(0.1, 0.75, 0.9) * uGlow * (0.05 + 0.3 * well + 0.22 * foam);
                    col = mix(col, uHaze, clamp(1.0 - exp(-vDist * 0.00008), 0., 1.));
                    float a = mix(0.3, 0.88, deep);
                    a = max(max(a, fres), foam) * smoothstep(-1.6, 0.7, vEdge.x) * vEdge.y;
                    gl_FragColor = vec4(col, a);
                    ${SHADER_END}
                }`,
        }));
        m.renderOrder = 3;
        m.frustumCulled = false;
        scene.add(m);
        return m;
    }

    // Is p inside a falling sheet of water?
    inside(p) {
        for (const f of this.list) {
            if (f.rising) {
                const b = f.pts[0];
                if (p.y < b.y || p.y > b.y + 1500) continue;
                const t = (p.y - b.y) / 1500;
                const i = Math.min(f.pts.length - 1, Math.round(t * 24));
                if (Math.hypot(p.x - f.pts[i].x, p.z - f.pts[i].z) < 22) return true;
                continue;
            }
            const d = f.lip.y - p.y;
            if (d < 5 || d > f.drop * 0.6) continue;
            const c = f.pts[f.drops.findIndex((v) => v >= d)];
            const dx = p.x - c.x, dz = p.z - c.z;
            const along = dx * f.tangent.x + dz * f.tangent.z;
            const across = dx * f.normal.x + dz * f.normal.z;
            const half = this._half(f, d);
            if (across > -9 && across < 9 + half * 0.7 && Math.abs(along) < half) return true;
        }
        return false;
    }
}
