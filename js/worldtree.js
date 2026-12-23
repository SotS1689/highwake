// The Worldtree: how the one great tree is grown. A braided giant: six stems twist round each
// other into one column, then part into sweeping limbs that carry wide shelves of silver leaves
// far past the island's rim, violet in their own shade. Weeping fronds and thin glowing threads
// fall from the shelves into the open sky, and the roots crawl over the edge and hang down after
// them. Seed-hearts crown the leader. By night the threads, fruit, seed-hearts, the undersides
// of the leaves and the cracks in the bark glow.
//
// It is built the way the forest trees are (islands.js leafCards, tools/blender/build_trees.py):
// ridged, uneven wood; branches that fork into twigs; sprigs set round each twig a golden angle
// apart; and wood and leaves that move by one rule (aFlex, how freely a spot swings: gfx.js
// addWind), so they stay together in the wind and in the dragon's air.

import * as THREE from "three";
import { entitySDF } from "./world.js";
import { glowMaterial, foliageMaterial, giantBarkMaterial, addWind, textures } from "./gfx.js";
import { mulberry32, makeNoise } from "./noise.js";

const V3 = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const lerp = THREE.MathUtils.lerp, clamp = THREE.MathUtils.clamp, sstep = THREE.MathUtils.smoothstep;
const UP = V3(0, 1, 0);

// A mesh under construction: plain lists of numbers, one per attribute.
class Soup {
    constructor(sizes) { this.sizes = sizes; this.a = Object.fromEntries(Object.keys(sizes).map((k) => [k, []])); this.idx = []; this.n = 0; }
    geometry(...lists) {
        const g = new THREE.BufferGeometry();
        for (const k in this.sizes) g.setAttribute(k, new THREE.BufferAttribute(new Float32Array(this.a[k]), this.sizes[k]));
        // several lists of triangles in one shape lie one after another (levels of detail)
        const all = lists.length ? lists : [this.idx], idx = new Uint32Array(all.reduce((s, l) => s + l.length, 0));
        let at = 0;
        g.userData.lods = all.map((l) => { idx.set(l, at); const r = [at, l.length]; at += l.length; return r; });
        g.setIndex(new THREE.BufferAttribute(idx, 1));
        g.setDrawRange(...g.userData.lods[0]);
        g.computeBoundingSphere();
        this.a = this.idx = null;
        return g;
    }
}
// aBark: distance round the wood here, two slow noises for colour, and flex
const woodSoup = () => new Soup({ position: 3, normal: 3, color: 3, glow: 1, uv: 2, aBark: 4 });
const leafSoup = () => new Soup({ position: 3, normal: 3, color: 3, glow: 1, uv: 2, aStem: 3, aPhase: 1, aFlex: 1 });
const hangSoup = () => new Soup({ position: 3, normal: 3, color: 3, glow: 1, aFlex: 1 });

// A curved limb from p0 to p3 that sets off along t0 (a branch leaving its parent almost along
// the parent's own grain) and bends smoothly round to its end: one cubic Bezier, so there is no
// kink anywhere. arch lifts the middle; wob nudges it sideways. Evenly spaced samples.
function bend(p0, t0, p3, n, arch = 0.1, wob = null, tanK = 0.38) {
    const len = p0.distanceTo(p3), dir = p3.clone().sub(p0).normalize();
    const p1 = p0.clone().addScaledVector(t0, len * tanK);
    const p2 = p3.clone().addScaledVector(dir, -len * 0.32).add(V3(0, len * arch, 0));
    if (wob) p2.addScaledVector(wob, len * 0.08);
    return new THREE.CubicBezierCurve3(p0, p1, p2, p3).getSpacedPoints(n - 1);
}
// a smooth path through control points (centripetal Catmull-Rom), n samples
const smoothPath = (ctrl, n) => new THREE.CatmullRomCurve3(ctrl.map((p) => (p.isVector3 ? p : V3(...p))), false, "centripetal").getPoints(n - 1);
const dirAt = (pts, i) => pts[Math.min(pts.length - 1, i + 1)].clone().sub(pts[Math.max(0, i - 1)]).normalize();
// the heading a branch sets off on: mostly along its parent's grain, turning toward where it is
// going, so it slips out of the parent in a long smooth curve
const setOff = (d, dir, k = 0.75) => d.clone().multiplyScalar(k).add(dir).add(V3(0, 0.15, 0)).normalize();

function surfaceY(e, x, z) {
    for (let y = e.h * 1.2; y > -e.h * 2; y -= 2) if (entitySDF(e, x, y, z) < 0) return e.pos[1] + y;
    return e.pos[1];
}

export function growWorldtree(e) {
    const base = V3(e.pos[0], surfaceY(e, 0, 0) - 25, e.pos[2]);
    const rand = mulberry32(77);    // the big shape (stems, limbs, roots: make_streams.mjs keeps clear of these roots)
    const rnd = mulberry32(4177);   // everything finer
    const noise = makeNoise(77);
    const H = 1150;                 // where the braid parts into limbs
    const S = 6;                    // stems in the braid
    const TWIST = Math.PI * 2 * 0.85;
    const colliders = [];
    const toWorld = (p) => [base.x + p.x, base.y + p.y, base.z + p.z];
    const capsule = (a, b, r) => colliders.push({ t: "c", a: toWorld(a), b: toWorld(b), r });

    // ---- wood -------------------------------------------------------------------------
    const trunkHi = woodSoup(), trunkLo = woodSoup();
    // cyan light in the cracks winds up the braid; root tips glow too
    const crackGlow = (x, y, z) => {
        if (y < -60) return Math.max(0, (-y - 300) / 900) * 0.9;
        return 0.8 * sstep(Math.sin(Math.atan2(z, x) * 5 + y * 0.009 + noise.noise3(x * 0.01, y * 0.004, z * 0.01) * 2.5), 0.72, 0.98);
    };
    // One tube of wood along pts. o: r(i) radius; ridge: how deep the ridges run along the
    // grain (0: plain round twig); burls: swellings { s, a, h, w }; collar { a, d, r }: the
    // parent it grows from (axis point, direction, radius), into which its surface melts;
    // flex(i); tint: brightness; dark(p, r): how open the spot is to the light (0..1)
    const _T = V3(), _N = V3(), _B = V3(), _d = V3();
    let seed = 0;
    const tube = (soup, pts, o, sides, keep = null) => {
        const ids = keep || pts.map((_, i) => i), n = ids.length, W = sides + 1;
        const acc = o.acc || (o.acc = pts.reduce((s, p, i) => (s.push(i ? s[i - 1] + p.distanceTo(pts[i - 1]) : 0), s), []));
        const sd = o.seed ?? (o.seed = (seed += 7.31)), R0 = o.R0 || (o.R0 = Math.max(o.r(Math.floor(pts.length * 0.25)), 1));
        const P = new Float32Array(n * W * 3), A = soup.a, v0 = soup.n;
        for (let k = 0; k < n; k++) {
            const i = ids[k], p = pts[i];
            _T.copy(pts[ids[Math.min(n - 1, k + 1)]]).sub(pts[ids[Math.max(0, k - 1)]]).normalize();
            if (!k) { if (Math.abs(_T.y) < 0.9) _N.set(0, 1, 0); else _N.set(1, 0, 0); }
            _N.addScaledVector(_T, -_N.dot(_T)).normalize(); _B.crossVectors(_T, _N);
            const r0 = o.r(i), s = acc[i], big = noise.noise3(p.x * 0.012 + 3, p.y * 0.012, p.z * 0.012), circ = 6.2832 * r0;
            const fl = o.flex ? o.flex(i) : 0;
            for (let j = 0; j <= sides; j++) {
                const a = (j / sides) * 6.2832, g = a + s / (R0 * 26);
                let r = r0;
                if (o.ridge) {
                    // rounded strands of wood with narrow furrows between them, wandering slowly
                    // round the stem as they climb, over broad uneven swellings
                    const c = Math.cos(g), q = Math.sin(g);
                    const f1 = noise.noise3(c * 1.9 + sd, s / (R0 * 7), q * 1.9), f2 = noise.noise3(c * 4.3 + sd, s / (R0 * 5) + 40, q * 4.3);
                    r *= 1 + o.ridge * (0.2 * (Math.min(1, Math.abs(f1) * 3.2) - 0.6) + 0.085 * (Math.min(1, Math.abs(f2) * 3) - 0.6)
                        + 0.2 * noise.noise3(Math.cos(a) * 0.8 + sd, s / (R0 * 3.4) + 9, Math.sin(a) * 0.8));
                    if (o.burls) for (const b of o.burls) {
                        const da = Math.atan2(Math.sin(a - b.a), Math.cos(a - b.a)) * r0, ds = s - b.s, d2 = (da * da + ds * ds * 0.6) / (b.w * b.w);
                        if (d2 < 6) r += b.h * Math.exp(-d2 * 1.4);
                    }
                }
                _d.copy(_N).multiplyScalar(Math.cos(a)).addScaledVector(_B, Math.sin(a));
                const x = p.x + _d.x * r, y = p.y + _d.y * r, z = p.z + _d.z * r, q3 = (k * W + j) * 3;
                P[q3] = x; P[q3 + 1] = y; P[q3 + 2] = z;
                let sh = (o.tint || 1) * (o.ridge ? 0.72 + 0.28 * sstep(r / r0, 0.86, 1.02) : 1);
                if (o.dark) sh *= o.dark(x, y, z);
                A.position.push(x, y, z); A.color.push(sh, sh, sh);
                A.glow.push(o.glow === false ? 0 : crackGlow(x, y, z));
                A.uv.push(j / sides, s + sd * 31);
                A.aBark.push(circ, 0.5 + 0.5 * noise.noise3(x * 0.03, y * 0.03, z * 0.03), 0.5 + 0.5 * big, fl);
            }
        }
        // smooth normals from the rings and the grain, with the seam welded
        const N = new Float32Array(P.length), at = (k, j) => (k * W + j) * 3;
        for (let k = 0; k < n; k++) for (let j = 0; j < sides; j++) {
            const l = at(k, (j + sides - 1) % sides), m = at(k, j + 1), u = at(Math.max(0, k - 1), j), w = at(Math.min(n - 1, k + 1), j);
            const ax = P[m] - P[l], ay = P[m + 1] - P[l + 1], az = P[m + 2] - P[l + 2], bx = P[w] - P[u], by = P[w + 1] - P[u + 1], bz = P[w + 2] - P[u + 2];
            let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx, h = Math.hypot(nx, ny, nz) || 1;
            nx /= h; ny /= h; nz /= h;
            const c = o.collar, q = at(k, j);
            if (c) {
                // near the parent the surface turns into the parent's own, and sits in its shade
                const qx = P[q] - c.a.x, qy = P[q + 1] - c.a.y, qz = P[q + 2] - c.a.z, al = qx * c.d.x + qy * c.d.y + qz * c.d.z;
                if (Math.abs(al) < c.r * 3) {
                    const rx = qx - c.d.x * al, ry = qy - c.d.y * al, rz = qz - c.d.z * al, hh = Math.hypot(rx, ry, rz) || 1;
                    const t = clamp((hh - c.r * 0.45) / (c.r * 1.5), 0, 1), w2 = (1 - t * t * (3 - 2 * t)) * 0.85;
                    nx = nx * (1 - w2) + (rx / hh) * w2; ny = ny * (1 - w2) + (ry / hh) * w2; nz = nz * (1 - w2) + (rz / hh) * w2;
                    h = Math.hypot(nx, ny, nz) || 1; nx /= h; ny /= h; nz /= h;
                }
            }
            N[q] = nx; N[q + 1] = ny; N[q + 2] = nz;
            if (!j) { const z = at(k, sides); N[z] = nx; N[z + 1] = ny; N[z + 2] = nz; }
        }
        for (let i = 0; i < N.length; i++) A.normal.push(N[i]);
        for (let k = 1; k < n; k++) for (let j = 0; j < sides; j++) {
            const a = v0 + (k - 1) * W + j, b = a + W;
            soup.idx.push(a, a + 1, b, a + 1, b + 1, b);
        }
        soup.n += n * W;
    };
    const thin = (pts, step) => { const k = []; for (let i = 0; i < pts.length - 1; i += step) k.push(i); k.push(pts.length - 1); return k; };
    const wood = (pts, o, sides) => { tube(trunkHi, pts, o, sides); tube(trunkLo, pts, o, Math.max(6, Math.round(sides * 0.5)), thin(pts, 3)); };
    // a radius that swells into a collar at its start (hidden in the parent)
    const collared = (n, r0, r1, rp) => {
        const extra = Math.max(0, Math.min(rp * 0.9, r0 * 1.9) - r0);
        return (i) => lerp(r0, r1, Math.pow(i / (n - 1), 0.8)) + extra * Math.pow(Math.max(0, 1 - i / Math.max(2, (n - 1) * 0.3)), 2);
    };

    // ---- the braid, the leader and the limbs -------------------------------------------
    const stemTops = [];
    for (let s = 0; s < S; s++) {
        const ph = (s / S) * Math.PI * 2, pts = [];
        for (let k = 0; k <= 56; k++) {
            const t = k / 56, rax = 66 + 200 * Math.pow(1 - t, 3) + 150 * sstep(t, 0.72, 1.0), a = ph + t * TWIST;
            pts.push(V3(Math.cos(a) * rax, t * H, Math.sin(a) * rax));
        }
        stemTops.push({ pts, p: pts[pts.length - 1], a: ph + TWIST });
    }
    capsule(V3(0, 0, 0), V3(0, H, 0), 185);
    const leader = smoothPath([[0, H * 0.6, 0], [25, H + 150, -12], [-35, H + 420, 30], [0, H + 600, 0], [8, H + 690, -4]], 56);
    const leaderR = (i) => lerp(72, 2, Math.pow(i / (leader.length - 1), 0.8));
    capsule(leader[0], leader[leader.length - 1], 50);

    const pads = [], skel = [];     // foliage masses { c, R, tier }; limb points branches can grow from { p, r, d }
    const padAt = (c, R, tier) => pads.push({ c, R, tier });
    leader.forEach((q, i) => { if (q.y > H + 200 && leaderR(i) > 9) skel.push({ p: q, r: leaderR(i), d: dirAt(leader, i) }); });
    const trunks = [];              // the six stems: { pts, r(i) }, for the shade where they press together
    const forks = [];
    for (const st of stemTops) {
        const out = V3(Math.cos(st.a), 0, Math.sin(st.a)), side = V3(-out.z, 0, out.x);
        const reach = 820 + rand() * 320, lift = 180 + rand() * 200, p0 = st.p;
        // the stem and its limb are one piece of wood: a single smooth path from the root
        // flare, up through the braid, bending out along the limb to its tip
        const ctrl = st.pts.filter((_, k) => k % 4 === 0 && k <= 48);
        ctrl.push(p0, p0.clone().addScaledVector(out, reach * 0.3).add(V3(0, lift * 0.9, 0)),
            p0.clone().addScaledVector(out, reach * 0.65).add(V3(0, lift * 1.15, 0)).addScaledVector(side, (rand() - 0.5) * 120),
            p0.clone().addScaledVector(out, reach).add(V3(0, lift * 0.85, 0)).addScaledVector(side, (rand() - 0.5) * 160));
        const full = smoothPath(ctrl, 190), acc = [0];
        for (let i = 1; i < full.length; i++) acc.push(acc[i - 1] + full[i].distanceTo(full[i - 1]));
        let iStart = full.findIndex((q) => q.y >= p0.y - 1);
        if (iStart < 0) iStart = Math.round(full.length * 0.55);
        const total = acc[acc.length - 1], s0 = acc[iStart] / total;
        const r = (i) => { const s = acc[i] / total; return s < s0 ? lerp(95, 58, Math.pow(s / s0, 0.8)) + 50 * Math.pow(1 - s / s0, 5) : lerp(58, 2.5, Math.pow((s - s0) / (1 - s0), 0.85)); };
        const burls = Array.from({ length: 5 }, () => ({ s: total * (0.06 + rnd() * 0.6), a: rnd() * 6.2832, h: 9 + rnd() * 13, w: 22 + rnd() * 22 }));
        trunks.push({ pts: full, acc, r, burls });
        const lp = full.slice(iStart), limb = Array.from({ length: 26 }, (_, k) => lp[Math.round((k * (lp.length - 1)) / 25)]);
        capsule(limb[0], limb[13], 48);
        capsule(limb[13], limb[25], 22);
        limb.forEach((q, k) => { const lr = lerp(58, 2.5, Math.pow(k / 25, 0.85)); if (k >= 7 && lr > 7) skel.push({ p: q, r: lr, d: dirAt(limb, k) }); });
        padAt(limb[25].clone().add(V3(0, 50, 0)), 330 + rand() * 80, 0);
        padAt(limb[15].clone().add(V3(0, 110, 0)), 310 + rand() * 70, 1);
        padAt(limb[9].clone().add(V3(0, 150, 0)), 260 + rand() * 60, 2);
        // two forks sweeping off to either side, each peeling away at a shallow angle
        for (const sgn of [-1, 1]) {
            const i0 = sgn < 0 ? 9 : 16, q0 = limb[i0], fd = out.clone().multiplyScalar(0.55).addScaledVector(side, sgn * 0.85).normalize();
            const L = 380 + rand() * 220, along = limb[i0 + 1].clone().sub(limb[i0 - 1]).normalize();
            const f0 = limb[i0 - 1], fr = lerp(58, 2.5, Math.pow((i0 - 1) / 25, 0.85));
            const fork = bend(f0, setOff(along, fd, 1.1), q0.clone().addScaledVector(fd, L).add(V3(0, 60 + rand() * 80, 0)), 40, 0.16);
            forks.push([fork, { r: collared(fork.length, Math.min(26, fr * 0.62), 1.5, fr), ridge: 0.85, collar: { a: f0, d: along, r: fr } }]);
            capsule(fork[0], fork[fork.length - 1], 16);
            fork.forEach((q, k) => { const kr = lerp(26, 1.5, Math.pow(k / (fork.length - 1), 0.8)); if (k >= 8 && kr > 6) skel.push({ p: q, r: kr, d: dirAt(fork, k) }); });
            padAt(fork[fork.length - 1].clone().add(V3(0, 55, 0)), 280 + rand() * 70, 2);
        }
    }
    padAt(leader[leader.length - 1].clone().add(V3(0, 40, 0)), 300, 0);
    padAt(V3(0, H + 330, 0), 440, 1);

    // where stems press together little light gets in: shade by how near the next one is
    const inShade = (self) => (x, y, z) => {
        if (y > H + 260) return 1;
        let o = 1;
        for (const t of trunks) if (t !== self) {
            let b = 1e9, bi = 0;
            for (let i = 0; i < t.pts.length; i += 3) { const q = t.pts[i], d = (q.x - x) ** 2 + (q.y - y) ** 2 + (q.z - z) ** 2; if (d < b) { b = d; bi = i; } }
            for (let i = Math.max(0, bi - 2); i <= Math.min(t.pts.length - 1, bi + 2); i++) { const q = t.pts[i]; b = Math.min(b, (q.x - x) ** 2 + (q.y - y) ** 2 + (q.z - z) ** 2); }
            const R = t.r(bi); o *= 0.3 + 0.7 * sstep(Math.sqrt(b) / R, 0.98, 1.5);
        }
        return o;
    };
    for (const t of trunks) wood(t.pts, { r: t.r, acc: t.acc, R0: 75, ridge: 1, burls: t.burls, dark: inShade(t) }, 44);
    wood(leader, { r: leaderR, ridge: 0.9, dark: inShade(null) }, 26);
    for (const [pts, o] of forks) wood(pts, o, 18);

    // ---- roots: over the rim and down into the sky --------------------------------------
    const rimAt = (a) => {
        let last = 0;
        for (let d = 60; d < e.r * 1.6; d += 12) {
            const x = Math.cos(a) * d, z = Math.sin(a) * d;
            let solid = false;
            for (let y = e.h * 1.2; y > -e.h * 0.6; y -= 6) if (entitySDF(e, x, y, z) < 0) { solid = true; break; }
            if (!solid) break;
            last = d;
        }
        return last;
    };
    for (let s = 0; s < S * 3; s++) {
        const main = s % 3 === 0;
        const a = (Math.floor(s / 3) / S) * Math.PI * 2 + (main ? 0 : (s % 3 === 1 ? -0.38 : 0.38)) + (rand() - 0.5) * 0.15;
        const rim = rimAt(a);
        if (rim < 150) continue;
        const ctrl = [], d0 = main ? 150 : 210, ox = Math.cos(a), oz = Math.sin(a);
        for (let k = 0; k <= 15; k++) {
            const f = k / 15;
            const d = d0 + (rim - d0) * f, w = Math.sin(f * 11 + s * 1.7) * 9 * f, x = ox * d - oz * w, z = oz * d + ox * w;
            ctrl.push(V3(x, surfaceY(e, x, z) - base.y + (main ? 14 : 6) - f * 4 + (f === 0 ? 30 : 0), z));
        }
        const lip = ctrl[ctrl.length - 1], drop = (main ? 650 : 380) + rand() * 420, sway = (rand() - 0.5) * 2;
        ctrl.push(V3(lip.x + ox * 40, lip.y - 60, lip.z + oz * 40));
        ctrl.push(V3(lip.x + ox * 70 + sway * 30, lip.y - drop * 0.35, lip.z + oz * 70 - sway * 20));
        ctrl.push(V3(lip.x + ox * 60 + sway * 70, lip.y - drop * 0.7, lip.z + oz * 60 + sway * 40));
        ctrl.push(V3(lip.x + ox * 45 + sway * 50, lip.y - drop, lip.z + oz * 45 + sway * 70));
        const root = smoothPath(ctrl, main ? 96 : 72), rn = root.length - 1;
        const rr = (i) => lerp(main ? 48 : 26, 0.6, Math.pow(i / rn, 0.8)) + (main ? 30 : 16) * Math.pow(1 - i / rn, 5);
        const hangs = (i) => sstep(lip.y - root[i].y, 80, drop) * 2.2;     // the hanging end swings a little
        wood(root, { r: rr, ridge: 1, tint: 0.8, flex: hangs }, main ? 22 : 14);
        // thin rootlets trailing from the hanging part
        for (let k = 0; k < (main ? 3 : 1); k++) {
            const qi = Math.floor(root.length * (0.55 + rand() * 0.3)), q = root[qi], L = 120 + rand() * 260, rd = dirAt(root, qi);
            const rl = bend(q, setOff(rd, V3(0, -1, 0), 1.0), q.clone().add(V3((rand() - 0.5) * 90, -L, (rand() - 0.5) * 90)), 18, 0.0, V3(rand() - 0.5, 0, rand() - 0.5));
            const f0 = hangs(qi);
            wood(rl, { r: collared(rl.length, 6, 0.3, rr(qi)), tint: 0.8, flex: (i) => f0 + Math.pow(i / 17, 1.4) * 2.5, collar: { a: q, d: rd, r: rr(qi) } }, 7);
        }
    }

    // ---- the crown ----------------------------------------------------------------------
    // Every shelf is grown, not stamped: branches leave the nearest limbs and fan out through
    // it, each forks into twigs, and sprigs of leaves sit round the twigs a golden angle apart.
    const TOP = new THREE.Color("#eef3ea"), MID = new THREE.Color("#d3d6e4"), LOW = new THREE.Color("#c3b0de"), BLUSH = new THREE.Color("#f2bfd8");
    const tint = new THREE.Color(), x = V3(), nn = V3(), n0 = V3(), h = V3(), f = V3(), sa = V3(), sb = V3(), pc = V3();
    const rq = () => { const u = rnd() * 2 - 1, a = rnd() * 6.2832, r = Math.sqrt(1 - u * u); return V3(Math.cos(a) * r, u, Math.sin(a) * r); };
    const farLeaf = leafSoup(), farWood = woodSoup();
    const threads = hangSoup(), fruit = hangSoup();
    const padParts = [];

    // one sprig picture (tex/sprigs.png, 4 by 2): stem at o, reaching along up, facing face
    const card = (soup, list, o, up, face, size, cell, row, c, glow, ph, flex) => {
        x.crossVectors(up, face).normalize();
        nn.copy(face).multiplyScalar(0.28).addScaledVector(n0, 0.72).normalize();
        const A = soup.a, b = soup.n;
        for (const [u, v] of [[0.12, 0], [0.88, 0], [0.88, 1], [0.12, 1]]) {
            A.position.push(o.x + x.x * (u - 0.5) * size + up.x * v * size, o.y + x.y * (u - 0.5) * size + up.y * v * size, o.z + x.z * (u - 0.5) * size + up.z * v * size);
            A.normal.push(nn.x, nn.y, nn.z); A.color.push(c[0], c[1], c[2]); A.glow.push(glow);
            A.uv.push((cell + u) / 4, (row + 0.996 - v * 0.99) / 2);
            A.aStem.push(o.x, o.y, o.z); A.aPhase.push(ph); A.aFlex.push(flex);
        }
        list.push(b, b + 1, b + 2, b, b + 2, b + 3);
        soup.n += 4;
    };

    for (const { c, R, tier } of pads) {
        const thick = R * 0.16;     // shelves: wide and flat-topped, not round puffs
        colliders.push({ t: "s", c: toWorld(c), r: R * 0.3 });
        const hi = woodSoup(), lo = woodSoup(), leaf = leafSoup(), near = [], mid = [], farI = farLeaf.idx;
        const crownC = V3(c.x, c.y - thick * 1.6, c.z);
        let count = 0;
        // a sprig on the wood at o: h its heading, t how far out on its twig, size in metres
        const sprig = (o, t, size, narrow, flex, hang = 0) => {
            n0.copy(o).sub(crownC).normalize();
            f.copy(rq()).multiplyScalar(0.95).add(n0); f.addScaledVector(h, -f.dot(h));
            if (f.lengthSq() < 0.02) f.crossVectors(h, UP);
            f.normalize();
            // silver on top, violet in the shade below, with rosy drifts here and there
            const up = clamp((o.y - (c.y - thick)) / (2 * thick), 0, 1);
            if (up < 0.5) tint.copy(LOW).lerp(MID, sstep(up, 0, 0.5)); else tint.copy(MID).lerp(TOP, sstep(up, 0.5, 0.95));
            tint.lerp(BLUSH, 0.75 * sstep(noise.noise3(o.x * 0.0045 + 7, o.y * 0.003, o.z * 0.0045), 0.12, 0.5));
            if (hang) tint.lerp(LOW, 0.25).lerp(BLUSH, 0.3 * hang);
            const br = (0.7 + 0.36 * t) * (0.9 + rnd() * 0.2), w = (rnd() - 0.5) * 0.1;
            const col = [tint.r * br * 2.2 * (1 + w), tint.g * br * 1.87, tint.b * br * 2.25 * (1 - w)];
            const glow = hang ? 0.1 + 0.5 * hang : (1 - up) * 0.32 + (rnd() < 0.05 ? 0.4 : 0), cell = Math.floor(rnd() * (narrow ? 3 : 4)), row = narrow ? 1 : 0, ph = rnd();
            card(leaf, near, o, h, f, size, cell, row, col, glow, ph, flex);
            // further off: every other sprig, larger, in the same place; and from very far one in six
            if (count % 2 === 0) card(leaf, mid, o, h, f, size * 1.3, cell, row, col, glow, ph, flex);
            if (count % 6 === 0) card(farLeaf, farI, o, h, f, size * 2.1, cell, row, col, glow, ph, flex);
            count++;
        };
        // sprigs all along a bit of wood, from s0 to its tip
        const dress = (pts, s0, gap, size, flexAt) => {
            let turn = rnd() * 6.28;
            const len = pts.reduce((s, p, i) => s + (i ? p.distanceTo(pts[i - 1]) : 0), 0), n = Math.max(2, Math.round(len * (1 - s0) / gap));
            for (let k = 0; k < n; k++) {
                const t = s0 + (1 - s0) * (k + rnd() * 0.5) / n, q = t * (pts.length - 1), i = Math.min(pts.length - 2, Math.floor(q));
                pc.copy(pts[i]).lerp(pts[i + 1], q - i);
                const d = dirAt(pts, i); sa.crossVectors(d, UP); if (sa.lengthSq() < 0.05) sa.set(1, 0, 0); sa.normalize(); sb.crossVectors(sa, d);
                turn += 2.4 + (rnd() - 0.5) * 0.6;
                const last = k === n - 1;
                h.copy(sa).multiplyScalar(Math.cos(turn)).addScaledVector(sb, Math.sin(turn) * 0.8).multiplyScalar(last ? 0.2 : 1.05 - 0.45 * t).addScaledVector(d, 0.4 + 0.5 * t);
                h.y += 0.2; h.normalize();
                sprig(pc, t, size * (1.12 - 0.3 * t) * (0.85 + rnd() * 0.35), false, flexAt(t));
            }
        };

        let from = skel.filter((q) => q.p.distanceTo(c) < R * 1.2);
        if (!from.length) from = [skel.reduce((b, q) => (q.p.distanceTo(c) < b.p.distanceTo(c) ? q : b), skel[0])];
        // (spots between the marked ones too, so branches don't all sprout from a few points)
        from = from.flatMap((q) => { const m = skel[skel.indexOf(q) + 1]; return m && m.p.distanceTo(q.p) < 130 ? [0, 0.33, 0.67].map((t) => ({ p: q.p.clone().lerp(m.p, t), r: lerp(q.r, m.r, t), d: q.d.clone().lerp(m.d, t).normalize() })) : [q]; });
        const hold = [];            // spots on this shelf's wood that things can hang from: { p, r, fl }
        const nb = Math.round(R / 13);
        for (let k = 0; k < nb; k++) {
            // spread evenly over the shelf, not in chance bunches
            const a = k * 2.39996 + rnd() * 0.5, rr = Math.sqrt(0.12 + 0.88 * (k + rnd()) / nb) * R * 0.92;
            const end = V3(c.x + Math.cos(a) * rr, c.y + (rnd() - 0.25) * thick * 1.2, c.z + Math.sin(a) * rr);
            // it grows from wood that is fairly near where it is going
            let st = null;
            for (let q = 0; q < 5; q++) { const w = from[Math.floor(rnd() * from.length)]; if (!st || w.p.distanceTo(end) < st.p.distanceTo(end)) st = w; }
            const start = st.p, len = start.distanceTo(end), dir = end.clone().sub(start).normalize();
            const N = 18, br = bend(start, setOff(st.d, dir), end, N, 0.08 + rnd() * 0.06, rq());
            const r0 = Math.min(9, 2.2 + len * 0.022, st.r * 0.55), rad = collared(N, r0, 1.0, st.r);
            const flexB = (t) => Math.pow(t, 1.6) * 0.8;
            const o = { r: rad, ridge: 0.6, flex: (i) => flexB(i / (N - 1)), collar: { a: start, d: st.d, r: st.r }, glow: false };
            tube(hi, br, o, 9); tube(lo, br, o, 5, thin(br, 3)); tube(farWood, br, o, 3, thin(br, 6));
            br.forEach((q, i) => { if (i >= 6) hold.push({ p: q, r: rad(i), fl: flexB(i / (N - 1)) }); });
            dress(br, 0.6, 5, 13, flexB);
            // twigs to either side, mostly level, shorter toward the tip
            const nt = Math.max(3, Math.round((len * 0.7) / 19));
            let sgn = rnd() < 0.5 ? 1 : -1;
            for (let j = 0; j < nt; j++) {
                const t = 0.28 + 0.66 * (j + rnd() * 0.5) / nt, i = Math.min(N - 2, Math.round(t * (N - 1))), q = br[i], d = dirAt(br, i);
                sgn = -sgn;
                const lat = V3(-d.z, 0, d.x).normalize().multiplyScalar(sgn);
                const td = d.clone().multiplyScalar(0.7).addScaledVector(lat, 0.75 + rnd() * 0.3).add(V3(0, (rnd() - 0.35) * 0.6, 0)).normalize();
                const tl = clamp(len * 0.3, 42, 95) * (1.2 - 0.7 * t) * (0.75 + rnd() * 0.5), te = q.clone().addScaledVector(td, tl); te.y -= tl * 0.06;
                const tw = bend(q, setOff(d, td, 0.6), te, 6, 0.1, rq()), tr = Math.min(1.7, rad(i) * 0.6), f0 = flexB(t), flexT = (s) => f0 + s * 0.7;
                tube(hi, tw, { r: (m) => lerp(tr, 0.22, m / 5), flex: (m) => flexT(m / 5), glow: false, tint: 0.85 }, 4);
                hold.push({ p: tw[4], r: 0.4, fl: flexT(0.8) });
                dress(tw, 0.1, 3.9, 12.5, flexT);
            }
        }

        const rimWood = hold.filter((q) => Math.hypot(q.p.x - c.x, q.p.z - c.z) > R * 0.55), pool = rimWood.length ? rimWood : hold;
        // the wood nearest a wanted spot round the shelf, so what hangs stays spread out
        const woodNear = (px, pz) => pool.reduce((b, q) => (Math.hypot(q.p.x - px, q.p.z - pz) < Math.hypot(b.p.x - px, b.p.z - pz) ? q : b), pool[0]);
        const rimSpot = (a, rr) => woodNear(c.x + Math.cos(a) * rr, c.z + Math.sin(a) * rr);

        // weeping fronds: thin shoots that arch out from the rim and hang, narrow leaves all the way down
        const nFr = Math.round(R * 0.045);
        for (let k = 0; k < nFr; k++) {
            const a0 = (k / nFr) * 6.2832 + rnd() * 0.3;
            for (let m = 0; m < 2 + (rnd() < 0.5 ? 1 : 0); m++) {
                const w = rimSpot(a0 + (rnd() - 0.5) * 0.16, R * (0.72 + rnd() * 0.26)), a = Math.atan2(w.p.z - c.z, w.p.x - c.x) + (rnd() - 0.5) * 0.8;
                const L = (tier === 0 ? 90 : 55) + Math.pow(rnd(), 1.6) * (tier === 0 ? 210 : 110), ox = Math.cos(a), oz = Math.sin(a), bow = 7 + rnd() * 12;
                const M = 9, pts = Array.from({ length: M }, (_, i) => { const t = i / (M - 1), o = bow * (1 - Math.exp(-t * 5)); return V3(w.p.x + ox * o + Math.sin(t * 4 + k) * 2.5 * t, w.p.y - w.r * 0.4 + 5 * Math.sin(Math.min(1, t * 6) * 3.14) - L * Math.pow(t, 1.15), w.p.z + oz * o + Math.cos(t * 3.3 + k) * 2.5 * t); });
                const flexF = (t) => w.fl + (t * L) / 55;
                tube(hi, pts, { r: (i) => lerp(0.8, 0.15, i / (M - 1)), flex: (i) => flexF(i / (M - 1)), glow: false, tint: 0.8 }, 3);
                let turn = rnd() * 6.28;
                const n = Math.round(L / 5.2);
                for (let j = 0; j < n; j++) {
                    const t = (j + 0.6) / n, q = t * (M - 1), i = Math.min(M - 2, Math.floor(q));
                    pc.copy(pts[i]).lerp(pts[i + 1], q - i); turn += 2.4;
                    h.set(Math.cos(turn) * 0.62, -0.8, Math.sin(turn) * 0.62).normalize();
                    sprig(pc, 0.4 + 0.6 * t, 13 * (1.1 - 0.5 * t) * (0.85 + rnd() * 0.3), true, flexF(t), t);
                }
            }
        }
        // glowing threads (the reason to come back at night): thickest round the rim of each
        // shelf and longest under the outer ones; seeds of light are strung along them
        for (let k = 0; k < Math.round(R / 11); k++) {
            const a = rnd() * 6.2832, rr = Math.pow(rnd(), 0.35) * R * 0.95;
            const L = ((tier === 0 ? 240 : tier === 1 ? 160 : 100) + rnd() * (tier === 0 ? 620 : 380)) * (0.3 + 0.7 * rr / R);
            const w = rr > R * 0.55 ? rimSpot(a, rr) : hold[Math.floor(rnd() * hold.length)];
            thread(threads, w, L, rnd);
        }
        for (let k = 0; k < Math.round(R / 24); k++) {
            const w = hold[Math.floor(rnd() * hold.length)];
            lantern(fruit, w.p, w.r, 2.3 + rnd() * 2.2, 5 + rnd() * 12, w.fl, rnd() * 6.28);
        }
        padParts.push({ c: c.clone().add(base), R, hi, lo, leaf, near, mid });
    }

    // seed-hearts: great glowing drops on stalks that grow out of the leader and arch over
    for (let k = 0; k < 9; k++) {
        const a = (k / 9) * 6.2832 + rnd() * 0.4, rr = 40 + rnd() * 50, i0 = leader.length - 4 - Math.floor(rnd() * 4);
        const s0 = leader[i0], sr = leaderR(i0), sd = dirAt(leader, i0), out = V3(Math.cos(a), 0, Math.sin(a));
        const tip = s0.clone().addScaledVector(out, rr).add(V3(0, 30 + rnd() * 50, 0));
        const stalk = bend(s0, setOff(sd, out.clone().add(V3(0, 0.6, 0)).normalize(), 1.0), tip, 26, 0.35);
        wood(stalk, { r: collared(26, Math.min(7, sr * 0.6), 1.6, sr), ridge: 0.5, collar: { a: s0, d: sd, r: sr } }, 10);
        lantern(fruit, tip, 1.2, 8 + rnd() * 7, 5, 0, rnd() * 6.28);
    }

    // ---- meshes -------------------------------------------------------------------------
    const barkMat = giantBarkMaterial();
    const leafMat = foliageMaterial("#8ff3ff", textures().sprigs, false, 0, true, true, { cards: true, flex: "aFlex" });
    const hung = (color, opts, hair) => { const m = glowMaterial(opts, color); m.userData.flex = "aFlex"; m.userData.hair = hair; return addWind(m, 0, false); };
    const group = new THREE.Group();
    group.position.copy(base);
    const mesh = (geo, mat, parent = group) => { const m = new THREE.Mesh(geo, mat); parent.add(m); return m; };
    const lod = {
        base, level: -1, c: base.clone().add(V3(0, H + 250, 0)),
        trunk: [mesh(trunkHi.geometry(), barkMat), mesh(trunkLo.geometry(), barkMat)],
        far: [mesh(farLeaf.geometry(), leafMat), mesh(farWood.geometry(), barkMat)],
        pads: padParts.map((p) => ({ c: p.c, R: p.R, level: -1, leaf: mesh(p.leaf.geometry(p.near, p.mid), leafMat), wood: [mesh(p.hi.geometry(), barkMat), mesh(p.lo.geometry(), barkMat)] })),
    };
    mesh(threads.geometry(), hung("#c39bff", { roughness: 0.8 }, true));
    mesh(fruit.geometry(), hung("#ffd89a", { roughness: 0.45 }, false));
    return { group, lod, colliders, top: base.clone().add(V3(0, H + 380, 0)) };
}

// Pick what to draw from how far the camera is: from beyond mid metres of the crown's edge one
// light copy of everything; nearer, each shelf by itself, in full within reach of it.
export function pickWorldtreeDetail(T, cam, full, mid) {
    const d = cam.distanceTo(T.c) - 1400;
    // a little slack before stepping down, so it doesn't flip back and forth on a boundary
    const level = d < full + (T.level === 0 ? 80 : 0) ? 0 : d < mid + (T.level === 1 ? 150 : 0) ? 1 : 2;
    if (level !== T.level) {
        T.level = level;
        T.trunk[0].visible = level === 0; T.trunk[1].visible = level > 0;
        T.far.forEach((m) => (m.visible = level === 2));
        for (const p of T.pads) p.level = -1;
    }
    const reach = Math.max(60, full * 0.5 + 60);
    for (const p of T.pads) {
        const l = level === 2 ? 2 : cam.distanceTo(p.c) - p.R < reach + (p.level === 0 ? 40 : 0) ? 0 : 1;
        if (l === p.level) continue;
        p.level = l;
        p.leaf.visible = l < 2;
        if (l < 2) p.leaf.geometry.setDrawRange(...p.leaf.geometry.userData.lods[l]);
        p.wood[0].visible = l === 0; p.wood[1].visible = l === 1;
    }
}

// a thread hanging L metres from the wood w { p, r, fl }, hair-thin, with seeds of light on it
function thread(soup, w, L, rnd) {
    const A = soup.a, SEG = 7, ph = rnd() * 6.28, r0 = 0.16 + rnd() * 0.14, x0 = w.p.x, y0 = w.p.y - w.r * 0.5, z0 = w.p.z;
    const at = (t) => [x0 + Math.sin(ph + t * 3) * t * L * 0.018, y0 - t * L, z0 + Math.cos(ph * 1.7 + t * 2.4) * t * L * 0.018];
    const put = (p, nx, ny, nz, r, c, g, fl) => { A.position.push(p[0] + nx * r, p[1] + ny * r, p[2] + nz * r); A.normal.push(nx, ny, nz); A.color.push(...c); A.glow.push(g); A.aFlex.push(fl); };
    const flex = (t) => w.fl + (t * L) / 70;
    let b = soup.n;
    for (let i = 0; i <= SEG; i++) for (let j = 0; j < 3; j++) { const t = i / SEG, a = (j / 3) * 6.2832; put(at(t), Math.cos(a), 0, Math.sin(a), r0 * (1 - 0.6 * t), [0.5, 0.48, 0.62], 0.2 + 0.7 * t, flex(t)); }
    for (let i = 0; i < SEG; i++) for (let j = 0; j < 3; j++) { const a = b + i * 3 + j, c = b + i * 3 + (j + 1) % 3; soup.idx.push(a, c, a + 3, c, c + 3, a + 3); }
    soup.n += (SEG + 1) * 3;
    const beads = 2 + Math.floor(L / 130);
    for (let k = 0; k < beads; k++) {
        const t = k ? 0.25 + 0.72 * rnd() : 1, p = at(t), r = (0.55 + rnd() * 0.6) * (k ? 1 : 1.5), c = [0.86, 0.8, 0.95];
        b = soup.n;
        put(p, 0, 1, 0, r * 1.7, c, 0.8, flex(t));
        for (let j = 0; j < 4; j++) put(p, Math.cos(j * 1.5708), 0, Math.sin(j * 1.5708), r, c, 1.1, flex(t));
        put(p, 0, -1, 0, r * 1.3, c, 1.3, flex(t));
        for (let j = 0; j < 4; j++) { const u = b + 1 + j, v = b + 1 + (j + 1) % 4; soup.idx.push(b, v, u, b + 5, u, v); }
        soup.n += 6;
    }
}

// a lantern-fruit of radius R on a stem of its own, tied to the wood at p: a ribbed drop,
// amber ripening to rose at the tip, under a small green cap
function lantern(soup, p, woodR, R, stem, fl, turn) {
    const A = soup.a, rings = [[0, 0.0, -0.05], [0.42, 0.06, 0], [0.86, 0.5, 1], [1, 1.05, 1], [0.8, 1.7, 1], [0.38, 2.2, 1], [0.0, 2.5, 1]], SIDES = 10;
    const y0 = p.y - woodR * 0.6 - stem, ring = (r, y, c, g, ny, rib) => {
        for (let j = 0; j <= SIDES; j++) {
            const a = turn + (j / SIDES) * 6.2832, k = r * (1 - (rib ? 0.1 * (j % 2) : 0)), h = Math.hypot(1, ny);
            A.position.push(p.x + Math.cos(a) * k, y, p.z + Math.sin(a) * k); A.normal.push(Math.cos(a) / h, ny / h, Math.sin(a) / h);
            A.color.push(...(rib && j % 2 ? c.map((v) => v * 0.72) : c)); A.glow.push(g); A.aFlex.push(fl);
        }
        soup.n += SIDES + 1;
    };
    const join = (b, n) => { for (let i = 0; i < n; i++) for (let j = 0; j < SIDES; j++) { const a = b + i * (SIDES + 1) + j, c = a + SIDES + 1; soup.idx.push(a, a + 1, c, a + 1, c + 1, c); } };
    let b = soup.n;
    const green = [0.2, 0.27, 0.12];
    ring(0.12 + R * 0.03, p.y - woodR * 0.5, green, 0.05, 0, false); ring(0.12 + R * 0.03, y0, green, 0.05, 0, false);
    join(b, 1);
    b = soup.n;
    rings.forEach(([r, y, ripe], i) => {
        const t = y / 2.5, c = ripe > 0 ? [0.86 - 0.12 * t, 0.5 - 0.3 * t, 0.17 + 0.12 * t] : green;
        ring(r * R, y0 - y * R, c, ripe > 0 ? 0.7 + 0.8 * t : 0.05, 1.2 - i * 0.42, i > 1);
    });
    join(b, rings.length - 1);
}
