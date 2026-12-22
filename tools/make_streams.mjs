// Works out where each waterfall's water comes from: a spring pool well inside the island
// and a stream from it down to the lip. Writes js/streams.js, which shapes the ground
// (js/world.js), draws the water (js/islands.js) and keeps trees out of it (js/mesher.js).
//   node tools/make_streams.mjs
// Run it again whenever an island's shape, seed or falls change in js/world.js.
import { writeFileSync } from "node:fs";
import { buildWorld, entitySDF } from "../js/world.js";
import { makeNoise, mulberry32 } from "../js/noise.js";

// the Worldtree's roots run straight out from it (landmarks.js _worldtree): how far (x, z) is from one
const ROOTS = Array.from({ length: 18 }, (_, s) => (Math.floor(s / 3) / 6) * Math.PI * 2 + [0, -0.38, 0.38][s % 3]);
const fromRoot = (e, x, z) => (e.id !== "verdance" ? Infinity : Math.min(...ROOTS.map((a) => (x * Math.cos(a) + z * Math.sin(a) < 0 ? Infinity : Math.abs(z * Math.cos(a) - x * Math.sin(a))))));

const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), lerp = (a, b, t) => a + (b - a) * t;
const entities = buildWorld();
for (const e of entities) e.water = null;        // the ground as it was before any water

const BRIDGE_ENDS = [[1300, 5410], [-930, 6005]];
const KEEP_CLEAR = { heartspire: 160, bellstone: 180, verdance: 330 };   // what stands in the middle

// ---- where the water leaves (the falls themselves) --------------------------------
const surfaceY = (e, x, z) => { for (let y = e.h * 1.2; y > -e.h * 2; y -= 3) if (entitySDF(e, x, y, z) < 0) return y; return null; };
const radiusAt = (e, ang, y) => { const dx = Math.cos(ang), dz = Math.sin(ang); for (let r = e.r * 1.8; r > 0; r -= 6) if (entitySDF(e, dx * r, y, dz * r) < 0) return r; return 0; };
function ground(e, x, z) {
    let y = e.bounds.max[1];
    for (;;) { const d = entitySDF(e, x, y, z); if (d < 0) break; y -= Math.max(0.8, d * 0.7); if (y < -e.h * 1.3) return null; }
    let lo = y, hi = y + 12;
    while (entitySDF(e, x, hi, z) < 0) hi += 6;
    for (let i = 0; i < 12; i++) { const m = (lo + hi) / 2; if (entitySDF(e, x, m, z) < 0) lo = m; else hi = m; }
    return hi;
}
// the last place at this angle where the ground is still level enough for a brook
function lipAt(e, ang, lipR) {
    const dx = Math.cos(ang), dz = Math.sin(ang);
    let last = null;
    for (let r = lipR - (e.small ? 30 : 60); r <= lipR; r += 5) {
        const y = ground(e, dx * r, dz * r);
        if (y === null || (last && r > lipR - 30 && last.y - y > 5)) break;
        last = { r, y };
    }
    return last;
}
function placeFall(e, ang0, rand) {
    for (let tries = 0; tries < 12; tries++) {
        const ang = ang0 + (tries ? (rand() - 0.5) * 1.4 : 0);
        const lipR = radiusAt(e, ang, e.h * 0.05);
        if (!lipR) continue;
        let below = 0;
        for (const y of [-e.h * 0.4, -e.h * 0.8, -e.h * 1.3, -e.h * 2, -e.d * 0.4]) below = Math.max(below, radiusAt(e, ang, y));
        if (below > lipR + 4) continue;
        if (surfaceY(e, Math.cos(ang) * (lipR - 30), Math.sin(ang) * (lipR - 30)) === null) continue;
        const w = (e.small ? 14 : 26) + rand() * 20, drop = (e.small ? 600 : 1000) + rand() * 700, seed = rand();
        const out = [{ ang, ...lipAt(e, ang, lipR), w, drop, seed }];
        for (const sgn of [-1, 1]) {
            const a2 = ang + (sgn * w * (0.62 + rand() * 0.35)) / lipR, r2 = radiusAt(e, a2, e.h * 0.05);
            const k = 0.22 + rand() * 0.2, d2 = drop * (0.3 + rand() * 0.35), s2 = rand();
            if (r2 && Math.abs(r2 - lipR) < 25) out.push({ ang: a2, ...lipAt(e, a2, r2), w: w * k, drop: d2, seed: s2 });
        }
        return out;
    }
    return null;
}

// ---- the island's top as a height map ---------------------------------------------
function heightMap(e) {
    const g = clamp(e.r / 70, 4, 13), R = e.bounds.max[0], n = Math.ceil((2 * R) / g) + 1;
    const h = new Float32Array(n * n).fill(NaN), edge = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const y = ground(e, i * g - R, j * g - R); if (y !== null && y > -e.h * 0.4) h[j * n + i] = y; }
    // steps to the nearest rim, or to a sudden drop such as a shaft
    const q = [];
    edge.fill(1e9);
    for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) {
        const c = j * n + i;
        if (isNaN(h[c]) || [1, -1, n, -n].some((o) => isNaN(h[c + o]) || h[c] - h[c + o] > g * 2.2)) { edge[c] = 0; q.push(c); }
    }
    for (let k = 0; k < q.length; k++) for (const o of [1, -1, n, -n]) { const c = q[k] + o; if (c >= 0 && c < n * n && edge[c] > edge[q[k]] + 1) { edge[c] = edge[q[k]] + 1; q.push(c); } }
    return { g, R, n, h, edge, at: (x, z) => Math.round((z + R) / g) * n + Math.round((x + R) / g), xz: (c) => [(c % n) * g - R, Math.floor(c / n) * g - R] };
}

// ---- cheapest way for water from a spring to the lip: short, downhill, little digging ---
function route(e, M, src, level, goal, blocked, noise) {
    const { g, n, h, edge } = M, deep = e.small ? 9 : 24;
    const cost = new Map([[src, 0]]), lvl = new Map([[src, level]]), from = new Map(), heap = [[0, src]];
    const push = (v) => { let i = heap.push(v) - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const t = heap[0], l = heap.pop(); if (heap.length) { heap[0] = l; let i = 0; for (;;) { let a = 2 * i + 1; if (a >= heap.length) break; if (a + 1 < heap.length && heap[a + 1][0] < heap[a][0]) a++; if (heap[a][0] >= heap[i][0]) break; [heap[a], heap[i]] = [heap[i], heap[a]]; i = a; } } return t; };
    const [gx, gz] = M.xz(goal), rim = (e.small ? 22 : 48) / g;
    while (heap.length) {
        const [c0, c] = pop();
        if (c0 > cost.get(c)) continue;
        if (c === goal) { const path = [c]; let p = c; while (from.has(p)) path.push((p = from.get(p))); return { path: path.reverse(), cost: c0 }; }
        for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]]) {
            const d = c + dj * n + di;
            if (d < 0 || d >= n * n || isNaN(h[d]) || blocked[d]) continue;
            const [x, z] = M.xz(d), L = Math.hypot(di, dj) * g;
            if (edge[d] < rim && Math.hypot(x - gx, z - gz) > (e.small ? 25 : 60)) continue;
            const l = Math.min(lvl.get(c) - L * 0.004, h[d] - 1.5), dig = h[d] - l;
            if (dig > deep) continue;
            const wander = 1 + 0.9 * Math.abs(noise.noise3(x / (e.small ? 40 : 110), 3.3, z / (e.small ? 40 : 110)));
            const k = c0 + L * wander * (1 + (dig / (deep * 0.3)) ** 2);
            if (k < (cost.get(d) ?? Infinity)) { cost.set(d, k); lvl.set(d, l); from.set(d, c); push([k, d]); }
        }
    }
    return null;
}

const smoothLine = (p, rounds) => { for (let r = 0; r < rounds; r++) { const q = [p[0]]; for (let i = 0; i < p.length - 1; i++) { const [a, b] = [p[i], p[i + 1]]; q.push([lerp(a[0], b[0], 0.25), lerp(a[1], b[1], 0.25)], [lerp(a[0], b[0], 0.75), lerp(a[1], b[1], 0.75)]); } q.push(p[p.length - 1]); p = q; } return p; };
function resample(p, step) {
    const s = [0];
    for (let i = 1; i < p.length; i++) s.push(s[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
    const L = s[s.length - 1], n = Math.max(3, Math.round(L / step)), out = [];
    for (let k = 0, i = 1; k <= n; k++) { const t = (L * k) / n; while (i < p.length - 1 && s[i] < t) i++; const f = (t - s[i - 1]) / Math.max(1e-6, s[i] - s[i - 1]); out.push([lerp(p[i - 1][0], p[i][0], f), lerp(p[i - 1][1], p[i][1], f)]); }
    return out;
}

// water level and width along a line of [x, z]: always falling, never above either bank
function settle(e, line, level, h0, h1, noise) {
    const pts = [];
    let w = level;
    line.forEach(([x, z], i) => {
        const a = line[Math.max(0, i - 1)], b = line[Math.min(line.length - 1, i + 1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const nx = -(b[1] - a[1]) / L, nz = (b[0] - a[0]) / L, t = i / (line.length - 1);
        const half = lerp(h0, h1, Math.pow(t, 0.8)) * (1 + 0.16 * noise.noise3(x / 30, 8.1, z / 30));
        let lo = Infinity;
        for (const o of [-half - 5, -half * 0.5, 0, half * 0.5, half + 5]) { const y = ground(e, x + nx * o, z + nz * o); if (y !== null) lo = Math.min(lo, y); }
        // (at the very rim the ground may already be falling away on one side)
        if (Math.hypot(x - line[line.length - 1][0], z - line[line.length - 1][1]) < 45) lo = Math.max(lo, ground(e, x, z) - 14);
        w = Math.min(w - 0.03, lo - 0.8);
        pts.push([x, z, w, half]);
    });
    for (let r = 0; r < 6; r++) { const v = pts.map((p) => p[2]); for (let i = 1; i < pts.length - 1; i++) pts[i][2] = Math.min(v[i], (v[i - 1] + v[i] * 2 + v[i + 1]) / 4); }
    return pts;
}

// The stream has cut down below the old rim, so its lip lies a little further out: carry it
// on until the rock ahead is lower than the water.
function reachRim(e, f, pts) {
    const ca = Math.cos(f.ang), sa = Math.sin(f.ang), [, , , half] = pts[pts.length - 1];
    let y = pts[pts.length - 1][2], r = f.r;
    const rock = (q) => Math.max(...[-half, 0, half].map((o) => ground(e, ca * q - sa * o, sa * q + ca * o) ?? -1e9));
    for (; r < f.r + 110 && rock(r + 4) > y - 3; r += 4) if ((r - f.r) % 8 === 4) { y -= 0.05; pts.push([ca * r, sa * r, y, half]); }
    if (r > f.r) pts.push([ca * r, sa * r, y - 0.05, half]);
    f.r = r;
}

const out = {};
const rand = mulberry32(2024);
for (const e of entities) {
    if (e.kind !== "island" || !(e.falls || []).length) continue;
    const M = heightMap(e), noise = makeNoise(e.seed + 5), blocked = new Uint8Array(M.n * M.n);
    const clear = KEEP_CLEAR[e.id] || 0;
    for (let c = 0; c < blocked.length; c++) {
        const [x, z] = M.xz(c);
        if (Math.hypot(x, z) < clear || BRIDGE_ENDS.some(([a, b]) => Math.hypot(x + e.pos[0] - a, z + e.pos[2] - b) < 150) || fromRoot(e, x, z) < 30) blocked[c] = 1;
    }
    const pools = [], streams = [], falls = [];
    for (const ang0 of e.falls) {
        const F = placeFall(e, ang0, rand);
        if (!F) { console.log(e.id, "no fall at", ang0.toFixed(2)); continue; }
        const f = F[0], back = e.small ? 24 : 50, ca = Math.cos(f.ang), sa = Math.sin(f.ang);
        const goal = M.at(ca * (f.r - back), sa * (f.r - back));
        const R = e.risingFall ? 66 : e.id === "verdance" ? 27 : clamp(e.r * 0.06, 12, 48);
        const poolAt = (x, z) => {
            let lo = ground(e, x, z), hi = lo;
            if (lo === null) return null;
            for (let k = 0; k < 16; k++) for (const m of [0.6, 1.3]) { const y = ground(e, x + Math.cos(k * 0.3927) * R * m, z + Math.sin(k * 0.3927) * R * m); if (y === null) return null; lo = Math.min(lo, y); hi = Math.max(hi, y); }
            return { level: lo - 1.2, cut: hi - lo };
        };
        let best = null;
        const want = e.r * (e.small ? 0.7 : 0.75), step = Math.max(1, Math.round(R / M.g));
        const cands = [];
        if (e.risingFall) cands.push(M.at(0, 0));
        else for (let j = 0; j < M.n; j += step) for (let i = 0; i < M.n; i += step) {
            const c = j * M.n + i;
            if (isNaN(M.h[c]) || blocked[c] || M.edge[c] * M.g < R * 2 + 12) continue;
            const [x, z] = M.xz(c), d = Math.hypot(x - ca * f.r, z - sa * f.r);
            if (d < e.r * 0.4 || d > e.r * 1.15 || (clear && Math.hypot(x, z) < clear + R * 2) || M.h[c] < f.y + 3 || fromRoot(e, x, z) < R + 28) continue;
            cands.push(c);
        }
        for (const c of cands) {
            const [x, z] = M.xz(c), P = poolAt(x, z);
            if (!P || (!e.risingFall && P.cut > (e.small ? 14 : 32))) continue;
            const r = route(e, M, c, P.level, goal, blocked, noise);
            if (!r) continue;
            const len = r.path.length;
            const run = r.path.reduce((s, q, i) => { if (!i) return 0; const [a, b] = [M.xz(r.path[i - 1]), M.xz(q)]; return s + Math.hypot(a[0] - b[0], a[1] - b[1]); }, 0);
            const score = r.cost / run + P.cut / (e.small ? 8 : 18) + Math.abs(run - want) / want * 1.6;
            if (!best || score < best.score) best = { score, r, P, x, z, run, len };
        }
        if (!best) { console.log(e.id, "NO SPRING for fall", f.ang.toFixed(2), "from", cands.length); continue; }
        // from the middle of the pool, along the route, then straight out over the lip
        let line = best.r.path.map(M.xz);
        line = line.filter((_, i) => i === 0 || i === line.length - 1 || i % 3 === 0);
        line.push([ca * (f.r - back * 0.5), sa * (f.r - back * 0.5)], [ca * f.r, sa * f.r]);
        line = resample(smoothLine(line, 3), e.small ? 6 : 10);
        const h1 = f.w * 0.42, h0 = Math.max(h1 * 0.5, e.cell * 0.42);
        const pts = settle(e, line, best.P.level, h0, Math.max(h1, h0), noise);
        reachRim(e, f, pts);
        pools.push({ x: best.x, z: best.z, y: best.P.level, r: R, seed: rand2(e, falls.length), ...(e.risingFall ? { rising: 1 } : {}) });
        const main = streams.length;
        streams.push(pts);
        falls.push({ ...pick(f), y: pts[pts.length - 1][2], stream: main, main: 1 });
        // the thinner strands branch off the stream shortly before the lip
        for (const s of F.slice(1)) {
            const from = pts[Math.max(0, pts.length - 1 - Math.round((back * 1.5) / (e.small ? 6 : 10)))];
            const cs = Math.cos(s.ang), ss = Math.sin(s.ang);
            const l = resample(smoothLine([[from[0], from[1]], [cs * (s.r - back * 0.55), ss * (s.r - back * 0.55)], [cs * s.r, ss * s.r]], 3), e.small ? 5 : 8);
            const h = Math.max(s.w * 0.42, e.cell * 0.22), q = settle(e, l, from[2], h, h, noise);
            reachRim(e, s, q);
            streams.push(q);
            falls.push({ ...pick(s), y: q[q.length - 1][2], stream: streams.length - 1 });
        }
        for (let c = 0; c < blocked.length; c++) { const [x, z] = M.xz(c); if (Math.hypot(x - best.x, z - best.z) < R * 3 || pts.some((p) => Math.hypot(p[0] - x, p[1] - z) < 90)) blocked[c] = 1; }
        const digs = pts.map((p) => ground(e, p[0], p[1]) - p[2]);
        console.log(e.id.padEnd(12), "fall", f.ang.toFixed(2), "pool", Math.round(best.x), Math.round(best.z), "R", R.toFixed(0), "cut", best.P.cut.toFixed(0), "| stream", Math.round(best.run), "m, drops", (best.P.level - pts[pts.length - 1][2]).toFixed(0), "| deepest cut", Math.max(...digs).toFixed(0), "mean", (digs.reduce((a, b) => a + b) / digs.length).toFixed(1), "| lip", f.y.toFixed(0), "->", pts[pts.length - 1][2].toFixed(0), "r", f.r.toFixed(0), "strands", F.length - 1, "score", best.score.toFixed(2));
    }
    out[e.id] = { pools, streams, falls };
}
function rand2(e, k) { return +((e.seed * 0.137 + k * 0.31) % 1).toFixed(3); }
function pick(f) { return { ang: f.ang, r: f.r, w: f.w, drop: f.drop, seed: f.seed }; }
const num = (k, v) => (typeof v === "number" ? +v.toFixed(k === "ang" || k === "seed" ? 4 : 1) : v);
writeFileSync(new URL("../js/streams.js", import.meta.url), "// Made by tools/make_streams.mjs, do not edit. For each island with waterfalls: spring\n// pools, streams as [x, z, water level, half width] from pool to lip, and the falls they\n// feed. Metres, measured from the island's middle.\nexport const STREAMS = {\n" +
    Object.entries(out).map(([id, v]) => `    ${JSON.stringify(id)}: ${JSON.stringify(v, num)},`).join("\n") + "\n};\n");
