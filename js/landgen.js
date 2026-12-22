// The land far below: a 160 km square of mountains, valleys, rivers, lakes and a
// coastline, generated once into a heightmap. Depressions are flood-filled into
// lakes and water is routed downhill so rivers follow the real valleys.

import { makeNoise } from "./noise.js";

export const LAND_N = 1024;          // heightmap resolution
export const LAND_SIZE = 160000;     // metres across
export const GROUND_Y = -12000;      // world height of sea level down there
export const RIVER_N = 2048;         // river map resolution
export const RIVER_RANGE = 400;      // metres from the bank covered by the river map, each side

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
function toHalf(v) {
    f32[0] = v;
    const x = u32[0], sign = (x >>> 16) & 0x8000;
    const e = ((x >>> 23) & 0xff) - 112;
    if (e <= 0) return sign;
    if (e >= 31) return sign | 0x7c00;
    return sign | (e << 10) | ((x & 0x7fffff) >>> 13);
}

// Returns data: RGBA half floats (terrain height, water surface, river strength, moisture)
// and rivers: bytes holding the distance to the nearest river bank (over 128 is water)
export function generateLand(seed = 77) {
    const N = LAND_N, n = makeNoise(seed), n2 = makeNoise(seed + 1);
    const h = new Float32Array(N * N), moist = new Float32Array(N * N);
    const km = LAND_SIZE / 1000;
    for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
            const x = (i / (N - 1) - 0.5) * km, z = (j / (N - 1) - 0.5) * km;
            const wx = x + 7 * n.fbm(x * 0.025, z * 0.025, 1.7, 3), wz = z + 7 * n.fbm(x * 0.025 + 9, z * 0.025, 3.1, 3);
            // continents, with an ocean coast off to one side
            let cont = n.fbm(wx * 0.011 + 3.3, wz * 0.011 - 1.7, 0.3, 4) * 1.4;
            const coast = x * 0.62 + z * 0.78 + n.fbm(wx * 0.03, wz * 0.03, 7.7, 3) * 14;
            cont += 0.42 - smooth(32, 62, coast) * 0.95;
            const mMask = smooth(-0.05, 0.3, n2.fbm(wx * 0.018, wz * 0.018, 0.9, 3) + 0.08);
            // billowed noise: valleys along its creases join up into drainage networks
            let b = 0, amp = 0.5, f = 0.045;
            for (let o = 0; o < 5; o++) { b += amp * Math.abs(n2.noise3(wx * f, wz * f, 5.5 + o)); amp *= 0.5; f *= 2.05; }
            const crest = n.ridged(wx * 0.11, wz * 0.11, 8.1, 3);
            const land = smooth(-0.1, 0.25, cont);
            let y = cont * 1000 + mMask * land * (Math.pow(b * 1.6, 1.5) * 3600 + crest * crest * 700 * smooth(0.12, 0.4, b));
            y += n.fbm(wx * 0.16, wz * 0.16, 2.2, 4) * 140 + 40;
            // the land tilts gently toward the sea so valleys drain instead of pooling
            y += (62 - coast) * 6;
            h[j * N + i] = y;
            moist[j * N + i] = 0.55 + n2.fbm(x * 0.035, z * 0.035, 4.4, 4) * 1.1;
        }
    }

    // priority flood from the edges: fills basins into lakes and gives each cell
    // the neighbour its water drains to
    const filled = new Float32Array(N * N), parent = new Int32Array(N * N).fill(-1);
    const seen = new Uint8Array(N * N), order = new Int32Array(N * N);
    const hk = new Float32Array(N * N), hv = new Int32Array(N * N);
    let hs = 0, oi = 0;
    const push = (c, k) => {
        let i = hs++;
        while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; }
        hk[i] = k; hv[i] = c;
    };
    const pop = () => {
        const top = hv[0], k = hk[--hs], v = hv[hs];
        let i = 0;
        for (;;) {
            let c = i * 2 + 1;
            if (c >= hs) break;
            if (c + 1 < hs && hk[c + 1] < hk[c]) c++;
            if (hk[c] >= k) break;
            hk[i] = hk[c]; hv[i] = hv[c]; i = c;
        }
        hk[i] = k; hv[i] = v;
        return top;
    };
    for (let i = 0; i < N; i++) for (const c of [i, (N - 1) * N + i, i * N, i * N + N - 1]) {
        if (seen[c]) continue;
        seen[c] = 1; filled[c] = Math.max(h[c], 0); push(c, filled[c]);
    }
    const D = [-1, 1, -N, N, -N - 1, -N + 1, N - 1, N + 1];
    while (hs) {
        const c = pop();
        order[oi++] = c;
        const ci = c % N, cj = (c / N) | 0;
        for (let d = 0; d < 8; d++) {
            const nb = c + D[d];
            const ni = nb % N, nj = (nb / N) | 0;
            if (nb < 0 || nb >= N * N || Math.abs(ni - ci) > 1 || Math.abs(nj - cj) > 1 || seen[nb]) continue;
            seen[nb] = 1;
            parent[nb] = c;
            const f = filled[c];
            filled[nb] = h[nb] > f ? h[nb] : f <= 0 && h[nb] < 0 ? 0 : f + 0.001;
            push(nb, filled[nb]);
        }
    }
    // flow accumulation, upstream to downstream
    const acc = new Float32Array(N * N).fill(1);
    for (let k = oi - 1; k >= 0; k--) { const c = order[k], p = parent[c]; if (p >= 0) acc[p] += acc[c]; }

    // lakes and sea; ponds of only a few cells would show as little squares, so they are filled in
    const water = new Uint8Array(N * N), stack = [];
    for (let c = 0; c < N * N; c++) water[c] = filled[c] - h[c] > 1.5 || (h[c] < 0 && filled[c] <= 0.01) ? 1 : 0;
    const visited = new Uint8Array(N * N);
    for (let s = 0; s < N * N; s++) {
        if (!water[s] || visited[s]) continue;
        const cells = [s];
        visited[s] = 1;
        for (let k = 0; k < cells.length; k++) {
            const c = cells[k], ci = c % N;
            for (const nb of [ci > 0 ? c - 1 : -1, ci < N - 1 ? c + 1 : -1, c - N, c + N]) {
                if (nb >= 0 && nb < N * N && water[nb] && !visited[nb]) { visited[nb] = 1; cells.push(nb); }
            }
        }
        if (cells.length < 24) for (const c of cells) { water[c] = 0; h[c] = filled[c]; }
    }
    // each lake's level carries on a little under its banks, so the shoreline falls where the
    // ground really crosses it instead of along the edges of the grid's squares
    const level = new Float32Array(N * N).fill(-9999);
    let edge = [];
    for (let c = 0; c < N * N; c++) if (water[c]) { level[c] = filled[c]; edge.push(c); }
    for (let k = 0; k < 3; k++) {
        const next = [];
        for (const c of edge) for (let d = 0; d < 8; d++) {
            const nb = c + D[d];
            if (nb < 0 || nb >= N * N || Math.abs((nb % N) - (c % N)) > 1 || level[nb] > -9000) continue;
            level[nb] = Math.min(level[c], h[nb] - 0.5);
            next.push(nb);
        }
        edge = next;
    }

    const rivers = drawRivers(N, n, h, acc, parent, order, oi, water);
    const out = new Uint16Array(N * N * 4), R = RIVER_N;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const c = j * N + i;
        // the valley floor is cut along the drawn river, so its banks catch the light
        const rx = Math.min(R - 1, Math.round(((i + 0.5) / N) * R)), ry = Math.min(R - 1, Math.round(((j + 0.5) / N) * R));
        const near = water[c] ? 0 : smooth(0, 150, rivers[ry * R + rx]);
        const m = moist[c] + near * 0.3 - smooth(1400, 3200, h[c]) * 0.6;
        out[c * 4] = toHalf(h[c] - near * 28);
        out[c * 4 + 1] = toHalf(Math.max(level[c] > -9000 ? level[c] : h[c] - 60, -9999) - (water[c] ? 0 : near * 28));
        out[c * 4 + 2] = toHalf(near);
        out[c * 4 + 3] = toHalf(Math.min(1, Math.max(0, m)));
    }
    return { data: out, rivers };
}

// Water is routed from square to square, which on its own gives rivers square corners.
// Here every river cell becomes a point joined to the one downstream: the points are eased
// into flowing curves, pushed into meanders where the land is flat, and drawn as a finer
// map of the distance to the bank, so edges stay smooth however close they are seen.
// Side streams stay joined to their river, because they share its points.
function drawRivers(N, n, h, acc, parent, order, oi, water) {
    const MIN = 260, cell = LAND_SIZE / N;
    const lo = Math.log(MIN), hi = Math.log(60000);
    const list = [], slot = new Int32Array(N * N).fill(-1);
    for (let k = 0; k < oi; k++) { const c = order[k]; if (acc[c] >= MIN) { slot[c] = list.length; list.push(c); } }
    const M = list.length;
    const X = new Float32Array(M), Y = new Float32Array(M), down = new Int32Array(M).fill(-1), up = new Int32Array(M).fill(-1);
    for (let k = 0; k < M; k++) {
        const c = list[k], i = c % N, j = (c / N) | 0;
        X[k] = i; Y[k] = j;
        const p = parent[c] >= 0 ? slot[parent[c]] : -1;
        down[k] = p;
        if (p >= 0 && (up[p] < 0 || acc[c] > acc[list[up[p]]])) up[p] = k;      // the main stream feeding it
    }
    const ease = (times) => {
        const nx = new Float32Array(M), ny = new Float32Array(M);
        for (let t = 0; t < times; t++) {
            for (let k = 0; k < M; k++) {
                const a = down[k], b = up[k];
                if (a < 0 || b < 0) { nx[k] = X[k]; ny[k] = Y[k]; continue; }
                nx[k] = X[k] * 0.5 + (X[a] + X[b]) * 0.25;
                ny[k] = Y[k] * 0.5 + (Y[a] + Y[b]) * 0.25;
            }
            X.set(nx); Y.set(ny);
        }
    };
    ease(36);
    for (let k = 0; k < M; k++) {
        const c = list[k], i = c % N, j = (c / N) | 0;
        const e = 3, at = (a, b) => h[Math.min(N - 1, Math.max(0, b)) * N + Math.min(N - 1, Math.max(0, a))];
        const slope = Math.hypot(at(i + e, j) - at(i - e, j), at(i, j + e) - at(i, j - e)) / (2 * e * cell);
        const amp = 1 + 3.2 * (1 - smooth(0.01, 0.12, slope));
        const x = X[k], y = Y[k];
        X[k] += amp * (n.noise3(x * 0.085, y * 0.085, 31.5) + 0.45 * n.noise3(x * 0.2, y * 0.2, 12.5));
        Y[k] += amp * (n.noise3(x * 0.085, y * 0.085, 57.5) + 0.45 * n.noise3(x * 0.2, y * 0.2, 77.5));
    }
    ease(4);

    // rivers are drawn a little way into each lake, so the two always meet
    const open = (k, next) => { for (let s = 0; s < 8 && k >= 0; s++, k = next[k]) if (!water[list[k]]) return false; return true; };
    const R = RIVER_N, px = LAND_SIZE / R, map = new Uint8Array(R * R);
    for (let k = 0; k < M; k++) {
        const p = down[k];
        if (p < 0 || (open(k, down) && open(k, up))) continue;
        const w = (q) => 46 + 165 * Math.pow(smooth(lo, hi, Math.log(acc[list[q]])), 1.3);
        const s = R / N, ax = (X[k] + 0.5) * s, ay = (Y[k] + 0.5) * s, bx = (X[p] + 0.5) * s, by = (Y[p] + 0.5) * s;
        const wa = w(k), wb = Math.min(w(p), wa * 1.6), reach = (Math.max(wa, wb) + RIVER_RANGE) / px;
        const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1e-6;
        const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - reach)), x1 = Math.min(R - 1, Math.ceil(Math.max(ax, bx) + reach));
        const y0 = Math.max(0, Math.floor(Math.min(ay, by) - reach)), y1 = Math.min(R - 1, Math.ceil(Math.max(ay, by) + reach));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const qx = x + 0.5 - ax, qy = y + 0.5 - ay;
            const t = Math.min(1, Math.max(0, (qx * dx + qy * dy) / len2));
            const d = Math.hypot(qx - dx * t, qy - dy * t) * px;
            const v = Math.min(255, 128 + ((wa + (wb - wa) * t - d) / RIVER_RANGE) * 127);
            if (v > map[y * R + x]) map[y * R + x] = v;
        }
    }
    return map;
}
