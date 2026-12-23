// Shared rendering helpers: global shader uniforms, generated textures, the
// glow-capable material and a small geometry builder.

import * as THREE from "three";
import { makeNoise, mulberry32 } from "./noise.js";

export const shared = {
    uTime: { value: 0 },
    uGlow: { value: 0 },          // bioluminescence strength (night = high)
    uGlowColor: { value: new THREE.Color(0.25, 0.95, 1.0) },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color(1, 1, 1) },
    uHaze: { value: new THREE.Color(0.7, 0.8, 0.9) },
    uShadow: { value: new THREE.Color(0.4, 0.45, 0.55) },
    // island shadows: the nearest islands as sun-blocking discs (x, y, z, radius)
    uIsl: { value: Array.from({ length: 16 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
    uIslN: { value: 0 },
    uDragonShade: { value: 1 },   // how much direct sun reaches the dragon (islands overhead)
    // the dragon's air, for plants: where it is, how fast it moves, and the last downstroke
    uDragonPos: { value: new THREE.Vector3(0, -1e6, 0) },
    uDragonVel: { value: new THREE.Vector3() },
    uTrail: { value: Array.from({ length: 6 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
    uBeatPos: { value: new THREE.Vector3(0, -1e6, 0) },
    uBeatAge: { value: 99 },
    uBeatAmp: { value: 0 },
    // Texture sharpness. With frames being blended (post.js) the textures can be read from
    // a sharper copy than usual without shimmering: the blending settles the extra detail.
    // Game sets it lower still when the scene is drawn smaller than the screen.
    uLodBias: { value: -0.5 },
    uRockFine: { value: 1 },     // 1: the finest grain in the rock's surface too (high and ultra)
};

// The dragon's air. The game remembers where the dragon has been for the last few seconds
// (uTrail: positions at AIR_AGES seconds ago, with the speed it had there). A plant finds
// the nearest point of that path and how long ago the dragon was there; the pressure wave
// then needs time to cross the gap, so nothing stirs before the air arrives, near plants
// move before far ones, and the disturbance stays where it was made instead of travelling
// along with the dragon like a lens.
// Returns the direction of the shove times its strength (0..1.6, no time in it); since is
// the time after the air's arrival (negative: not yet), agit how hard leaves thrash now.
export const AIR_AGES = [0, 0.35, 0.85, 1.6, 2.6, 4.0];
export const DRAGON_WAKE_GLSL = `
    uniform vec4 uTrail[6];
    uniform vec3 uDragonPos, uBeatPos; uniform float uBeatAge, uBeatAmp;
    vec3 dragonAir(vec3 wp, out float since, out float agit){
        since = -1.0; agit = 0.0;
        // nothing to work out beyond the reach of the path flown in the last few seconds
        vec3 half1 = (uTrail[5].xyz - uTrail[0].xyz) * 0.5, off0 = wp - uTrail[0].xyz - half1;
        float reach = length(half1) + 170.0;
        if (dot(off0, off0) > reach * reach) return vec3(0.0);
        float best = 1e12, age = 0.0, sp = 0.0; vec3 to = vec3(0.0), fwd = vec3(0.0);
        ${AIR_AGES.slice(1).map((a, i) => `{
            vec3 a = uTrail[${i}].xyz, ab = uTrail[${i + 1}].xyz - a;
            float f = clamp(dot(wp - a, ab) / max(dot(ab, ab), 1e-3), 0.0, 1.0);
            vec3 q = wp - a - ab * f; float d2 = dot(q, q);
            if (d2 < best) { best = d2; to = q; fwd = -ab; age = mix(${AIR_AGES[i].toFixed(2)}, ${a.toFixed(2)}, f); sp = mix(uTrail[${i}].w, uTrail[${i + 1}].w, f); }
        }`).join(" ")}
        float d = sqrt(best);
        float str = clamp(sp / 80.0, 0.0, 1.6) * exp(-best / 5200.0);
        since = age - d / 95.0;
        float on = max(since, 0.0);
        agit = str * smoothstep(0.0, 0.18, on) * exp(-on * 1.15);
        // the downstroke's puff: a soft ring rolling out below the wings, felt by leaves and grass only
        vec3 tb = wp - uBeatPos; float db = length(tb.xz);
        float ring = (db - 14.0 - uBeatAge * 55.0) / 20.0;
        agit += exp(-ring * ring - uBeatAge * 1.6 - abs(tb.y) / 55.0) * uBeatAmp * 0.45;
        vec3 dir = to / max(d, 1.0) + fwd / max(length(fwd), 1e-3) * 0.7;
        return dir * str;
    }
    // how far a springy thing has moved, since seconds after the shove: out, back past rest, and still
    float springy(float since, float freq, float damp){ float t = max(since, 0.0); return sin(t * freq) * exp(-t * damp); }`;

// Islands block the sun as soft discs at their middle height; the shadow's edge softens
// with distance from the island (the sun isn't a point). Cheap enough to run per pixel.
export const ISLAND_SHADOW_GLSL = `
    uniform vec4 uIsl[16]; uniform int uIslN;
    float islandShadow(vec3 p, vec3 L){
        if (L.y < 0.02) return 1.0;
        float s = 1.0;
        for (int i = 0; i < 16; i++) {
            if (i >= uIslN) break;
            vec4 c = uIsl[i];
            float t = (c.y - p.y) / L.y;
            if (t <= 0.0) continue;
            vec2 q = p.xz + L.xz * t - c.xz;
            float pen = c.w * 0.12 + t * 0.012;
            s *= smoothstep(c.w * 0.72 - pen, c.w * 0.72 + pen, length(q));
        }
        return mix(1.0, s, smoothstep(0.02, 0.12, L.y));
    }
`;

// Called every frame: hand the shaders the islands nearest the camera, and work out
// (on the CPU, same maths) how shaded the dragon is.
const _islTmp = [];
export function updateIslandShadows(entities, cam, dragonPos, frame) {
    const L = shared.uSunDir.value;
    if (frame % 8 === 0 || !_islTmp.length) {
        _islTmp.length = 0;
        for (const e of entities) if (e.kind === "island" && (e.r || 0) > 120) _islTmp.push(e);
        _islTmp.sort((a, b) => Math.hypot(a.pos[0] - cam.x, a.pos[2] - cam.z) - Math.hypot(b.pos[0] - cam.x, b.pos[2] - cam.z));
        const n = Math.min(16, _islTmp.length);
        for (let i = 0; i < n; i++) { const e = _islTmp[i]; shared.uIsl.value[i].set(e.pos[0], e.pos[1], e.pos[2], e.r); }
        shared.uIslN.value = n;
    }
    let s = 1;
    if (dragonPos && L.y > 0.02) {
        for (let i = 0; i < shared.uIslN.value; i++) {
            const c = shared.uIsl.value[i];
            const t = (c.y - dragonPos.y) / L.y;
            if (t <= 0) continue;
            const d = Math.hypot(dragonPos.x + L.x * t - c.x, dragonPos.z + L.z * t - c.z);
            const pen = c.w * 0.12 + t * 0.012, a = c.w * 0.72 - pen, b = c.w * 0.72 + pen;
            const k = Math.min(1, Math.max(0, (d - a) / (b - a)));
            s *= k * k * (3 - 2 * k);
        }
        const fade = Math.min(1, Math.max(0, (L.y - 0.02) / 0.1));
        s = 1 + (s - 1) * fade;
    }
    // ease, so flying into shade is a smooth dimming rather than a switch
    shared.uDragonShade.value += (Math.max(0.12, s) - shared.uDragonShade.value) * 0.15;
}

// Tileable fBm noise in four channels at different scales
export function makeNoiseTexture(size = 256) {
    const n = makeNoise(4242);
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            // blend four shifted copies so the edges wrap seamlessly
            const u = x / size, w = y / size;
            for (let c = 0; c < 4; c++) {
                const s = [4, 8, 16, 2][c];
                const f = (a, b) => n.fbm(a * s, b * s, c * 13.7, 4);
                const v = f(u, w) * (1 - u) * (1 - w) + f(u - 1, w) * u * (1 - w) + f(u, w - 1) * (1 - u) * w + f(u - 1, w - 1) * u * w;
                data[(y * size + x) * 4 + c] = Math.max(0, Math.min(255, (v * 0.7 + 0.5) * 255));
            }
        }
    }
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
}

// Soft cumulus puff for billboard clouds
export function makePuffTexture(size = 192) {
    const COLS = 4, ROWS = 2, W = size * COLS, H = size * ROWS;
    const data = new Uint8Array(W * H * 4), n = makeNoise(99), rand = mulberry32(2718);
    const z = new Float32Array(size * size);
    for (let tile = 0; tile < COLS * ROWS; tile++) {
        const streak = tile === 5, soft = tile > 5;
        // each cloud is a heap of balls: big ones low in the middle, small ones around the crown
        const balls = [];
        if (streak) for (let i = 0; i < 12; i++) { const x = (i / 11 - 0.5) * 1.35; balls.push([x, (rand() - 0.5) * 0.16, (0.14 + rand() * 0.16) * (1 - Math.abs(x) * 0.6)]); }
        else if (soft) for (let i = 0; i < 7; i++) balls.push([(rand() - 0.5) * 0.5, (rand() - 0.5) * 0.45, 0.4 + rand() * 0.14]);
        else {
            const lean = (rand() - 0.5) * 0.5, tall = 0.5 + rand() * 0.5;
            for (let i = 0; i < 24; i++) {
                const x = (rand() * 2 - 1) * 0.62, top = tall * (1 - Math.abs(x - lean * 0.5) * 1.1);
                balls.push([x, -0.34 + rand() * Math.max(0.08, top), (0.15 + rand() * 0.19) * (1 - Math.abs(x) * 0.55)]);
            }
        }
        const ox = tile * 7.3;
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
            const u = ((x + 0.5) / size) * 2 - 1, v = ((y + 0.5) / size) * 2 - 1;
            const wob = n.fbm(u * 3 + ox, v * 3, 0.5, 4);
            const uu = u + wob * 0.09, vv = v + n.noise3(u * 4 + ox, v * 4, 8.5) * 0.05;
            let h = 0;
            for (const [bx, by, r] of balls) {
                const d2 = ((uu - bx) ** 2 + (vv - by) ** 2) / (r * r);
                if (d2 < 1) { const b = Math.sqrt(1 - d2) * r; h = Math.max(h, b) + Math.min(h, b) * 0.22; }
            }
            z[y * size + x] = Math.max(0, h * (soft ? 1 : 1 + wob * 0.8) - (soft ? 0 : 0.015));
        }
        const tx = (tile % COLS) * size, ty = Math.floor(tile / COLS) * size;
        // the shape is read from a blurred copy, so the shading is broad and soft, not pebbly
        const b = z.slice(), tmp = new Float32Array(z.length), BR = 5;
        for (let pass = 0; pass < 2; pass++) for (const [src, dst, sx, sy] of [[b, tmp, 1, 0], [tmp, b, 0, 1]]) {
            for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
                let s = 0;
                for (let q = -BR; q <= BR; q++) s += src[Math.min(size - 1, Math.max(0, y + q * sy)) * size + Math.min(size - 1, Math.max(0, x + q * sx))];
                dst[y * size + x] = s / (2 * BR + 1);
            }
        }
        const at = (x, y) => b[Math.min(size - 1, Math.max(0, y)) * size + Math.min(size - 1, Math.max(0, x))];
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
            const u = ((x + 0.5) / size) * 2 - 1, v = ((y + 0.5) / size) * 2 - 1, h = z[y * size + x] * 0.45 + at(x, y) * 0.55;
            const k = (size / 2) / 6;       // slope of the heap, over a few texels so it stays soft
            let nx = -(at(x + 3, y) - at(x - 3, y)) * k, ny = -(at(x, y + 3) - at(x, y - 3)) * k;
            if (h <= 0) { nx += u; ny += v; }
            const l = Math.hypot(nx, ny, 0.8), rim = Math.min(1, Math.max(0, (1 - Math.max(Math.abs(u), Math.abs(v))) * 8));
            let a = Math.min(1, h / (soft ? 0.7 : streak ? 0.24 : 0.3));
            if (soft) a = Math.min(1, Math.max(0, (1 - Math.hypot(u, v * 1.15) - n.fbm(u * 2.2 + tile * 9, v * 2.2, 0.5, 5) * 0.33) * 1.8));
            a = a * a * (3 - 2 * a) * rim;
            const i = ((ty + y) * W + tx + x) * 4;
            data[i] = (nx / l * 0.5 + 0.5) * 255; data[i + 1] = (ny / l * 0.5 + 0.5) * 255;
            data[i + 2] = Math.min(1, h * 1.8) * 255; data[i + 3] = a * 255;
        }
    }
    const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
}

// CC0 photo textures from ambientCG (see README): rock, cliff and grass for the
// islands, and a bark + leaf-clump atlas for the trees
let TEX = null;
const loading = [];
export function textures() {
    if (TEX) return TEX;
    const L = new THREE.TextureLoader();
    const get = (f, color = true) => {
        let done;
        loading.push(new Promise((r) => (done = r)));
        const t = L.load(new URL(`../tex/${f}`, import.meta.url).href, done, undefined, done);
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.anisotropy = 4;
        return t;
    };
    TEX = {
        cliff: get("cliff_c.jpg"), cliffN: get("cliff_n.jpg", false), rock: get("rock_c.jpg"), broken: get("broken.jpg", false),
        grass: get("grass_c.jpg"), grassN: get("grass_n.jpg", false), tree: get("tree_atlas.png"), bark: get("bark_c.jpg"),
        leaves: get("leaves.png"), undergrowth: get("undergrowth.png"), alien: get("alien.png"),
        sprigs: get("sprigs.png", false), bark2: get("bark2.jpg", false),
    };
    // the leaves atlases are addressed with glTF uvs (no flip), cells must not bleed into each other
    for (const t of [TEX.leaves, TEX.undergrowth, TEX.alien, TEX.sprigs]) { t.flipY = false; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping; }
    TEX.tree.wrapS = TEX.tree.wrapT = THREE.ClampToEdgeWrapping;
    return TEX;
}
export function texturesReady() {
    textures();
    return Promise.all(loading);
}

// Triplanar rock and grass detail. Texture colour is divided by its average so the
// art-directed vertex colours keep their hue and the photo adds the grain.
const DETAIL_GLSL = `
    uniform sampler2D tCliff, tCliffN, tRock, tGrass, tGrassN, tBark, tBroken;
    uniform float uLodBias, uRockFine;
    varying vec3 vNW;
    // The texture is projected along each of the three axes and blended by how much the
    // surface faces that axis. Most pixels face one axis almost entirely (flat ground, a
    // sheer wall), so projections that would add under 5% are skipped: about a third of
    // the lookups for the same picture. This shader covers more of the screen than any
    // other, so it was the dearest thing per pixel on integrated graphics.
    // gx, gy: how the world position changes across the screen, measured once up front
    // (the graphics card can't work that out inside a skipped branch).
    vec3 gX, gY;
    vec3 triC2(sampler2D t, vec3 p, vec3 w, float s, vec3 gx, vec3 gy){
        float k = s * exp2(uLodBias);
        vec3 dx = gx * k, dy = gy * k, c = vec3(0.0); float n = 0.0;
        if (w.x > 0.05) { c += textureGrad(t, p.zy*s, dx.zy, dy.zy).rgb * w.x; n += w.x; }
        if (w.y > 0.05) { c += textureGrad(t, p.xz*s, dx.xz, dy.xz).rgb * w.y; n += w.y; }
        if (w.z > 0.05) { c += textureGrad(t, p.xy*s, dx.xy, dy.xy).rgb * w.z; n += w.z; }
        return c / max(n, 1e-3);
    }
    #define triC(t, p, w, s) triC2(t, p, w, s, gX, gY)
    // broken stone (tex/broken.jpg): xyz the slope to add to the normal, w how open the spot is
    vec4 triB(vec3 p, vec3 w, float s, vec3 gx, vec3 gy){
        float k = s * exp2(uLodBias); vec4 r = vec4(0.0); float n = 0.0;
        vec3 dx = gx * k, dy = gy * k;
        if (w.x > 0.05) { vec3 a = textureGrad(tBroken, p.zy*s, dx.zy, dy.zy).xyz; r += vec4(0., a.y*2.-1., a.x*2.-1., a.z)*w.x; n += w.x; }
        if (w.y > 0.05) { vec3 b = textureGrad(tBroken, p.xz*s, dx.xz, dy.xz).xyz; r += vec4(b.x*2.-1., 0., b.y*2.-1., b.z)*w.y; n += w.y; }
        if (w.z > 0.05) { vec3 c = textureGrad(tBroken, p.xy*s, dx.xy, dy.xy).xyz; r += vec4(c.x*2.-1., c.y*2.-1., 0., c.z)*w.z; n += w.z; }
        return r / max(n, 1e-3);
    }
    vec3 triN(sampler2D t, vec3 p, vec3 w, float s){
        float k = s * exp2(uLodBias);
        vec3 dx = gX * k, dy = gY * k, r = vec3(0.0);
        if (w.x > 0.05) { vec3 a = textureGrad(t, p.zy*s, dx.zy, dy.zy).xyz*2.-1.; r += vec3(0., a.y, a.x)*w.x; }
        if (w.y > 0.05) { vec3 b = textureGrad(t, p.xz*s, dx.xz, dy.xz).xyz*2.-1.; r += vec3(b.x, 0., b.y)*w.y; }
        if (w.z > 0.05) { vec3 c = textureGrad(t, p.xy*s, dx.xy, dy.xy).xyz*2.-1.; r += vec3(c.x, c.y, 0.)*w.z; }
        return r;
    }
`;
const DETAIL_COLOR = `
    gX = dFdx(vVW); gY = dFdy(vVW);
    vec3 nW = normalize(vNW);
    vec3 bw = pow(abs(nW), vec3(4.0)); bw /= (bw.x + bw.y + bw.z);
    // minor projections fade out completely, so most pixels look up one or two, not three
    bw = max(bw - 0.12, 0.0); bw /= (bw.x + bw.y + bw.z);
    float grassW = smoothstep(0.008, 0.05, vColor.g - vColor.r);
    vec3 cd = vec3(1.0), gd = vec3(1.0), pert = vec3(0.0);
    #ifdef BARK
    if (grassW < 0.99) cd = (triC(tBark, vVW, bw, 1.0/22.0) * 0.6 + triC(tBark, vVW, bw, 1.0/110.0) * 0.4) / vec3(0.199, 0.139, 0.086);
    #else
    // a ragged grass line instead of the smooth per-vertex one; where grass is taken
    // away the vertex green becomes bare, earthy rock
    float nA = vn3(vVW * 0.045), nB = vn3(vVW * 0.0035 + 3.1);
    float gV = grassW;
    grassW = smoothstep(0.25, 0.75, grassW + (nA - 0.5) * 0.9);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(dot(diffuseColor.rgb, vec3(0.45, 0.4, 0.15))) * vec3(1.05, 0.95, 0.8), clamp(gV - grassW, 0.0, 1.0));
    if (grassW < 0.99) {
        // de-tiling: the lookups are warped by low-frequency noise (so the grid of
        // repeats bends away), the big layer is rotated against the small one, and the
        // two are mixed in proportions that wander across the island
        vec3 wp = vVW + (vec3(nA, 1.0 - nA, nB) - 0.5) * vec3(16.0, 11.0, 16.0) + vec3(nB * 23.0, 0.0, -nB * 17.0);
        vec3 rp = vec3(0.788 * vVW.x - 0.616 * vVW.z, vVW.y * 0.93 + nA * 9.0, 0.616 * vVW.x + 0.788 * vVW.z);
        float mixK = 0.35 + 0.4 * smoothstep(0.2, 0.8, nB + (nA - 0.5) * 0.3);
        cd = (triC(tCliff, wp, bw, 1.0/9.0) * (1.0 - mixK) + triC2(tCliff, rp, bw, 1.0/53.0, vec3(0.788 * gX.x - 0.616 * gX.z, gX.y * 0.93, 0.616 * gX.x + 0.788 * gX.z), vec3(0.788 * gY.x - 0.616 * gY.z, gY.y * 0.93, 0.616 * gY.x + 0.788 * gY.z)) * mixK) / vec3(0.19, 0.179, 0.135);
        if (nW.y < -0.15) cd = mix(cd, triC2(tRock, wp.zyx, bw.zyx, 1.0/16.0, gX.zyx, gY.zyx) / vec3(0.084, 0.0785, 0.066), smoothstep(-0.15, -0.6, nW.y));
        if (uRockFine > 0.5 && distance(cameraPosition, vVW) < 300.0) pert += triN(tCliffN, wp, bw, 1.0/9.0) * (1.0 - grassW) * 0.9;
        // the stone is split into blocks and stepped beds: a finer relief, and the same one
        // three times larger for the big forms, which is all that shows from far off (the finer
        // one is skipped there). It wanes in places, so sound rock and shattered rock
        // alternate along a cliff.
        vec3 bp = vVW + (vec3(nB, nB, 1.0 - nB) - 0.5) * vec3(60.0, 25.0, 60.0);
        float nearB = 1.0 - smoothstep(900.0, 1500.0, distance(cameraPosition, vVW));
        float shat = (0.55 + 0.45 * smoothstep(0.3, 0.6, nB)) * (1.0 - grassW), cav = 1.0;
        if (nearB > 0.0) {
            vec4 b1 = triB(bp, bw, 1.0/96.0, gX, gY);
            pert += b1.xyz * 1.15 * shat * nearB;
            cav *= mix(1.0, clamp(b1.w * 1.55, 0.25, 1.35), nearB);
        }
        {
            vec4 b2 = triB(bp.zyx * vec3(1.0, 1.0, -1.0) + 37.0, bw.zyx, 1.0/310.0, gX.zyx, gY.zyx);
            pert += vec3(-b2.z, b2.y, b2.x) * 0.95 * shat;
            cav *= clamp(0.35 + b2.w, 0.5, 1.2);
        }
        cd *= mix(1.0, cav, shat);
        // rock beds: irregular bands from noise stretched sideways (no fixed spacing, so
        // they never read as ruled lines), tilting and pinching out across the face, and
        // big warm/cool patches so a cliff isn't one flat brown
        float bed = vn3(vec3(vVW.x * 0.004, vVW.y * 0.045 + nB * 2.5 + vVW.x * 0.006, vVW.z * 0.004));
        cd *= (0.86 + 0.24 * bed) * mix(vec3(0.9, 0.95, 1.05), vec3(1.1, 0.98, 0.85), nB);
    }
    #endif
    if (grassW > 0.01) {
        gd = (triC(tGrass, vVW, bw, 1.0/5.0) * 0.35 + triC(tGrass, vVW, bw, 1.0/37.0) * 0.35 + triC(tGrass, vVW, bw, 1.0/190.0) * 0.3) / vec3(0.126, 0.16, 0.035);
        vec3 gn = texture2D(tGrassN, vVW.xz / 5.0).xyz * 2.0 - 1.0;
        pert += vec3(gn.x, 0.0, gn.y) * grassW * 0.6;
    }
    gd = pow(gd, vec3(1.5));
    // calm the grass: the vertex green (which also marks where grass grows) is pulled most
    // of the way to a soft, slightly warm sage, wandering a little across the island
    float gLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
    diffuseColor.rgb = mix(diffuseColor.rgb, gLum * 1.25 * mix(vec3(0.98, 1.08, 0.5), vec3(0.8, 1.08, 0.74), vn3(vVW * 0.006 + 5.0)), grassW * 0.72);
    vec3 det = mix(cd, gd, grassW);
    det *= 1.0 - 0.3 * grassW * (1.0 - grassW) * 4.0;       // darker soil where grass meets rock
    det = mix(vec3(dot(det, vec3(0.3333))), det, 0.45);
    det = pow(det, vec3(1.25));
    diffuseColor.rgb *= clamp(det, 0.0, 3.0);
`;

// MeshStandardMaterial that reads a per-vertex "glow" attribute and lights it at night
const VEIN_GLSL = `
    float vh3(vec3 p){ p = fract(p*0.3183099+0.1); p *= 17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
    float vn3(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.-2.*f);
        return mix(mix(mix(vh3(i), vh3(i+vec3(1,0,0)), f.x), mix(vh3(i+vec3(0,1,0)), vh3(i+vec3(1,1,0)), f.x), f.y),
                   mix(mix(vh3(i+vec3(0,0,1)), vh3(i+vec3(1,0,1)), f.x), mix(vh3(i+vec3(0,1,1)), vh3(i+vec3(1,1,1)), f.x), f.y), f.z); }
    float veins(vec3 w){
        float a = abs(vn3(w*vec3(0.018,0.006,0.018)) - 0.5) * 2.0;
        float b = abs(vn3(w*vec3(0.05,0.016,0.05) + 7.3) - 0.5) * 2.0;
        return (1.0 - smoothstep(0.0, 0.05, a)) + (1.0 - smoothstep(0.0, 0.04, b)) * 0.55;
    }
`;

// veins: the glow attribute is a mask, and the glowing veins are drawn per pixel
// detail: add triplanar photo detail (islands)
export function glowMaterial(opts = {}, glowColor = null, veins = false, detail = false) {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0, ...opts });
    const gc = glowColor ? { value: new THREE.Color(glowColor) } : shared.uGlowColor;
    m.onBeforeCompile = (sh) => {
        sh.uniforms.uGlow = shared.uGlow;
        sh.uniforms.uGlowColor = gc;
        sh.vertexShader = sh.vertexShader
            .replace("#include <common>", "#include <common>\nattribute float glow;\nvarying float vGlow;")
            .replace("#include <begin_vertex>", "#include <begin_vertex>\nvGlow = glow;");
        sh.fragmentShader = sh.fragmentShader
            .replace("#include <common>", "#include <common>\nuniform float uGlow;\nuniform vec3 uGlowColor;\nvarying float vGlow;")
            .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance += uGlowColor * vGlow * (0.01 + uGlow * uGlow * 0.95);");
        if (veins || detail) {
            sh.vertexShader = sh.vertexShader
                .replace("varying float vGlow;", "varying float vGlow;\nvarying vec3 vVW;")
                .replace("vGlow = glow;", `vGlow = glow;
                #ifdef USE_INSTANCING
                vVW = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
                #else
                vVW = (modelMatrix * vec4(transformed, 1.0)).xyz;
                #endif`);
            sh.fragmentShader = sh.fragmentShader
                .replace("varying float vGlow;", "varying float vGlow;\nvarying vec3 vVW;" + VEIN_GLSL);
            // (the Worldtree's bark: finer veins over a faint overall shimmer)
            if (veins) sh.fragmentShader = sh.fragmentShader.replace("uGlowColor * vGlow *",
                detail === "bark" ? "uGlowColor * vGlow * (0.06 + 1.5 * veins(vVW * 2.2)) *" : "uGlowColor * vGlow * veins(vVW) *");
        }
        if (detail) {
            const T = textures();
            Object.assign(sh.uniforms, { uLodBias: shared.uLodBias, uRockFine: shared.uRockFine, tCliff: { value: T.cliff }, tCliffN: { value: T.cliffN }, tRock: { value: T.rock }, tGrass: { value: T.grass }, tGrassN: { value: T.grassN }, tBark: { value: T.bark }, tBroken: { value: T.broken } });
            if (detail === "bark") sh.fragmentShader = "#define BARK\n" + sh.fragmentShader;
            sh.vertexShader = sh.vertexShader
                .replace("varying vec3 vVW;", "varying vec3 vVW;\nvarying vec3 vNW;")
                .replace("vGlow = glow;", `vGlow = glow;
                {
                    vec3 on = objectNormal;
                    #ifdef USE_INSTANCING
                    mat3 im = mat3(instanceMatrix);
                    on = im * (on / vec3(dot(im[0], im[0]), dot(im[1], im[1]), dot(im[2], im[2])));
                    #endif
                    vNW = normalize(mat3(modelMatrix) * on);
                }`);
            sh.fragmentShader = sh.fragmentShader
                .replace("varying vec3 vVW;", "varying vec3 vVW;" + DETAIL_GLSL)
                .replace("#include <color_fragment>", "#include <color_fragment>" + DETAIL_COLOR)
                .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\nnormal = normalize((viewMatrix * vec4(normalize(nW + pert), 0.0)).xyz);");
        }
    };
    m.customProgramCacheKey = () => "glow" + (glowColor || "") + (veins ? "v" : "") + (detail ? "d4" + detail : "");
    return m;
}

// Bark of the near trees: ridges and cracks from tex/bark2.jpg (tools/make_bark.py: slope in red
// and green, height in blue), read at two places and mixed by a slow noise so no patch is seen
// twice, then coloured by place: dark cracks, grey-brown to russet plates, pale lichen, and moss
// on what faces up and near the ground.
export function barkMaterial() {
    const m = glowMaterial({ roughness: 0.93, normalMap: textures().bark2 });
    const base = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => {
        base(sh, r);
        sh.vertexShader = sh.vertexShader
            .replace("#include <common>", "#include <common>\nvarying vec4 vBark; varying vec3 vSlow; attribute vec2 aSlow;")
            .replace("#include <begin_vertex>", `#include <begin_vertex>
                #ifdef USE_INSTANCING
                vBark = vec4((modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz, position.y);
                vSlow.z = normalize(mat3(modelMatrix * instanceMatrix) * objectNormal).y;
                #else
                vBark = vec4((modelMatrix * vec4(position, 1.0)).xyz, position.y); vSlow.z = objectNormal.y;
                #endif
                vSlow.xy = aSlow;`);
        sh.fragmentShader = sh.fragmentShader
            .replace("#include <common>", "#include <common>\nvarying vec4 vBark; varying vec3 vSlow;" + VEIN_GLSL)
            .replace("#include <color_fragment>", `#include <color_fragment>
                float bn = vSlow.x, big = vSlow.y, bn2 = vn3(vBark.xyz * 0.45 + 9.0);
                float bmix = smoothstep(0.38, 0.62, bn + (bn2 - 0.5) * 0.35);
                vec3 bk = mix(texture2D(normalMap, vNormalMapUv), texture2D(normalMap, vNormalMapUv + vec2(0.37, 0.61)), bmix).xyz;
                float bh = bk.z;
                vec3 plate = mix(vec3(0.27, 0.185, 0.125), vec3(0.29, 0.235, 0.18), smoothstep(0.3, 0.75, big));
                plate = mix(plate, vec3(0.30, 0.165, 0.09), smoothstep(0.55, 0.8, bn2) * 0.45);
                vec3 bc = mix(vec3(0.085, 0.058, 0.042), plate, smoothstep(0.0, 0.85, bh)) * (0.82 + 0.36 * bh);
                float lich = smoothstep(0.62, 0.76, (1.0 - bn2) * 0.6 + big * 0.5) * smoothstep(0.45, 0.7, bh);
                bc = mix(bc, vec3(0.33, 0.36, 0.26), lich * 0.45);
                float moss = smoothstep(0.52, 0.8, bn * 0.55 + max(vSlow.z, 0.0) * 0.55 + 0.4 * exp(-max(vBark.w, 0.0) / 9.0) + (bn2 - 0.5) * 0.3);
                bc = mix(bc, mix(vec3(0.05, 0.085, 0.02), vec3(0.15, 0.22, 0.055), bh), moss * 0.85);
                diffuseColor.rgb *= bc * 1.15;`)
            // the night glow shines out of the cracks
            .replace("uGlowColor * vGlow *", "uGlowColor * vGlow * (0.12 + 1.9 * (1.0 - smoothstep(0.15, 0.7, bh))) *")
            .replace("#include <normal_fragment_maps>", `{
                vec2 bs = (bk.xy * 2.0 - 1.0) * 0.85 * (1.0 - moss * 0.45);
                normal = normalize(tbn * vec3(bs, 1.0));
            }`);
    };
    m.customProgramCacheKey = () => "bark3";
    return m;
}

// Bark of the Worldtree: the same picture as barkMaterial, at two sizes (furrows a man could walk
// in, and the torn plates on them). The wood runs from 600 m round to a hand's width, so the
// number of times the picture goes round doubles step by step with the girth (barkAt), and the
// grain always runs along the wood. Ash-silver plates, warm dark furrows, lichen, moss at the foot.
export function giantBarkMaterial() {
    const m = glowMaterial({ roughness: 0.92 }, "#7fe8ff");
    m.userData.flex = "aBark.w";
    const base = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => {
        base(sh, r);
        sh.uniforms.tBark2 = { value: textures().bark2 };
        sh.vertexShader = sh.vertexShader
            .replace("#include <common>", "#include <common>\nattribute vec4 aBark; varying vec3 vGrain; varying vec4 vSpot; varying vec3 vSlow;")
            .replace("#include <begin_vertex>", `#include <begin_vertex>
                vGrain = vec3(uv, aBark.x); vSpot = vec4(position, 0.0); vSlow = vec3(aBark.yz, objectNormal.y);`);
        sh.fragmentShader = sh.fragmentShader
            .replace("#include <common>", `#include <common>
                varying vec3 vGrain; varying vec4 vSpot; varying vec3 vSlow; uniform sampler2D tBark2;${VEIN_GLSL}
                // tile: how wide one picture is, in metres; slip: nudges where the doubling happens
                vec3 barkAt(float tile, float slip, vec2 dx, vec2 dy){
                    float q = log2(max(vGrain.z / tile, 1.0)) + slip, n = max(floor(q), 0.0);
                    vec2 a = vec2(exp2(n), 0.6 / tile), b = vec2(a.x * 2.0, a.y * 1.3);
                    vec3 A = textureGrad(tBark2, vGrain.xy * a + n * 0.37, dx * a, dy * a).xyz, B = textureGrad(tBark2, vGrain.xy * b + n * 0.37 + 0.37, dx * b, dy * b).xyz;
                    return mix(A, B, smoothstep(0.3, 0.7, q - n));
                }`)
            .replace("#include <color_fragment>", `#include <color_fragment>
                vec2 gdx = dFdx(vGrain.xy), gdy = dFdy(vGrain.xy);
                float bn = vn3(vSpot.xyz * 0.045), dist = length(vViewPosition), big = vSlow.y;
                float wB = smoothstep(25.0, 120.0, vGrain.z), wF = 1.0 - smoothstep(500.0, 1500.0, dist);
                vec3 kB = mix(vec3(0.5, 0.5, 0.75), barkAt(95.0, (bn - 0.5) * 0.5, gdx, gdy), wB);
                vec3 kF = wF > 0.01 ? mix(vec3(0.5, 0.5, 0.7), barkAt(19.0, (bn - 0.5) * 0.5, gdx, gdy), wF) : vec3(0.5, 0.5, 0.7);
                float bh = clamp(kB.z * 0.62 + kF.z * 0.42, 0.0, 1.0);
                vec3 plate = mix(vec3(0.33, 0.30, 0.26), vec3(0.47, 0.45, 0.42), smoothstep(0.3, 0.7, vSlow.x));
                plate = mix(plate, vec3(0.38, 0.26, 0.17), smoothstep(0.5, 0.8, bn) * 0.4);
                vec3 bc = mix(vec3(0.115, 0.086, 0.068), plate, smoothstep(0.2, 0.85, bh)) * (0.8 + 0.35 * bh);
                bc = mix(bc, vec3(0.46, 0.52, 0.42), smoothstep(0.56, 0.72, big * 0.6 + (1.0 - bn) * 0.45) * smoothstep(0.5, 0.75, bh) * 0.45);
                float moss = smoothstep(0.62, 0.95, (1.0 - bn) * 0.34 + max(vSlow.z, 0.0) * 0.45 * smoothstep(-420.0, -120.0, vSpot.y) * (1.0 - smoothstep(150.0, 500.0, vSpot.y)) + 0.6 * exp(-max(vSpot.y, 0.0) / 130.0) * smoothstep(-260.0, -20.0, vSpot.y) + (vSlow.x - 0.5) * 0.35);
                bc = mix(bc, mix(vec3(0.04, 0.07, 0.02), vec3(0.14, 0.2, 0.06), bh), moss * 0.7);
                diffuseColor.rgb *= bc * 1.2;`)
            .replace("uGlowColor * vGlow *", "uGlowColor * vGlow * (0.05 + 1.7 * (1.0 - smoothstep(0.2, 0.62, bh))) *")
            .replace("#include <normal_fragment_maps>", `{
                // which way the grain and the girth run here, from how they change across the screen
                vec3 px = dFdx(-vViewPosition), py = dFdy(-vViewPosition), qx = cross(py, normal), qy = cross(normal, px);
                vec2 mx = gdx * vec2(vGrain.z, 1.0), my = gdy * vec2(vGrain.z, 1.0);
                vec3 T = qx * mx.x + qy * my.x, B = qx * mx.y + qy * my.y;
                float k = inversesqrt(max(max(dot(T, T), dot(B, B)), 1e-12)) * (gl_FrontFacing ? 1.0 : -1.0);
                vec2 bs = ((kB.xy * 2.0 - 1.0) * 0.95 + (kF.xy * 2.0 - 1.0) * 0.45) * (1.0 - moss * 0.45);
                normal = normalize(normal + (T * bs.x + B * bs.y) * k);
            }`);
    };
    m.customProgramCacheKey = () => "giantbark3";
    return addWind(m, 0, false);
}

// Leaf-clump cards from the tree atlas; normals keep pointing outward on both faces
// Wind for instanced plants: the further a vertex is from the base (up a trunk, or down
// a hanging vine), the more it sways; leaf cards also flutter. Gusts roll across the
// world, so neighbouring trees move together.
export function addWind(m, strength = 1, flutter = true) {
    const base = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => {
        base?.call(m, sh, r);
        for (const u of ["uTime", "uDragonPos", "uTrail", "uBeatPos", "uBeatAge", "uBeatAmp"]) sh.uniforms[u] = shared[u];
        sh.vertexShader = sh.vertexShader
            .replace("#include <common>", "#include <common>\nuniform float uTime;" + DRAGON_WAKE_GLSL
                + (m.userData.cards ? "\nattribute vec3 aStem; attribute float aPhase;" : "")
                + (m.userData.flex === "aFlex" ? "\nattribute float aFlex;" : ""))
            .replace("#include <project_vertex>", `{
                vec3 ip = modelMatrix[3].xyz;
                mat3 om = mat3(modelMatrix);
                vec3 wpv = (modelMatrix * vec4(transformed, 1.0)).xyz;
                #ifdef USE_INSTANCING
                ip = (modelMatrix * instanceMatrix[3]).xyz;
                om = mat3(modelMatrix * instanceMatrix);
                wpv = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
                #endif
                float k = pow(min(abs(position.y) / ${(m.userData.windHeight || 50).toFixed(1)}, 1.2), 2.0) * ${strength.toFixed(2)};
                // a light breeze: slow sway in rolling gusts, with a quicker shiver on top
                float gust = 0.6 + 0.4 * sin(uTime * 0.37 + ip.x * 0.0021 + ip.z * 0.0017);
                float sway = sin(uTime * 1.25 + ip.x * 0.013 + ip.z * 0.011) * gust;
                float s2 = max(dot(om[0], om[0]), 1e-4);
                // the dragon's air on the trunk, read once at the plant's own axis: wood is stiff,
                // so even a tall tree only leans a little, springs back past upright and settles
                float since, agit;
                ${m.userData.flex ? "vec3 lean = vec3(0.0);" : `vec3 shove = transpose(om) * dragonAir(vec3(ip.x, wpv.y, ip.z), since, agit) / s2;
                vec3 lean = shove * springy(since, ${m.userData.limbs ? "2.3, 0.8) * 1.5" : "3.0, 0.9) * 5.0"} * k;`}
                vec3 grip = ${m.userData.cards ? "aStem" : "transformed"};   // where this bit holds on to the wood
                ${m.userData.cards ? `
                #ifdef USE_INSTANCING
                vec3 sw = (modelMatrix * instanceMatrix * vec4(aStem, 1.0)).xyz;
                #else
                vec3 sw = (modelMatrix * vec4(aStem, 1.0)).xyz;
                #endif
                vec3 blow = transpose(om) * dragonAir(sw, since, agit) / s2;
                {
                    // each sprig swings on its own stem in its own rhythm: a lazy nod and a quick
                    // shiver in the breeze, a real thrashing when the dragon's air comes through
                    vec3 off = transformed - aStem;
                    float ph = aPhase * 6.2832, ag = agit * (0.6 + 0.8 * aPhase);
                    float a1 = sin(uTime * (1.7 + aPhase * 1.4) + ph) * (0.05 + 0.06 * gust)
                             + sin(uTime * (5.3 + aPhase * 2.9) + ph * 2.3) * 0.02 * gust
                             + sin(uTime * (9.0 + aPhase * 5.0) + ph * 1.7) * ag * 0.32;
                    vec3 ax = normalize(vec3(cos(ph * 3.0), 0.35 * sin(ph * 5.0), sin(ph * 3.0)));
                    off = off * cos(a1) + cross(ax, off) * sin(a1) + ax * dot(ax, off) * (1.0 - cos(a1));
                    float L = length(off), bl = length(blow);
                    if (L > 1e-3 && bl > 1e-3) off = normalize(off + blow / bl * L * min(ag, 1.2) * 0.7) * L;
                    // sprigs right in front of the camera draw in, so a crown never blocks the view
                    transformed = aStem + off * smoothstep(5.0, 26.0, distance(sw, cameraPosition)${m.userData.flex ? " * 0.6" : ""});
                }` : m.userData.limbs || m.userData.flex ? `
                vec3 blow = transpose(om) * dragonAir(wpv, since, agit) / s2;` : ""}
                ${m.userData.limbs ? `{
                    // limbs: the further out from the trunk, the thinner and springier the wood.
                    // Bark and the sprigs it carries move by the same rule, so they stay together.
                    float limb = smoothstep(7.0, 32.0, length(grip.xz)); limb *= limb;
                    float bob = sin(uTime * 1.35 + dot(grip, vec3(0.10, 0.05, 0.12)) + ip.x * 0.02) * gust;
                    transformed.y += bob * limb * 0.55;
                    transformed.x += cos(uTime * 1.1 + dot(grip, vec3(0.07, 0.04, 0.09))) * gust * limb * 0.3;
                    transformed += blow * springy(since, 4.4, 1.3) * limb * 3.2;
                }` : ""}
                ${m.userData.flex ? `{
                    // the Worldtree: every spot on it knows how freely it swings (flex: 0 on the great
                    // limbs, 1 at a twig's end, more down a hanging frond). Bark, leaves and what
                    // hangs from them follow this one rule. It is huge, so it moves slowly.
                    float fx = ${m.userData.flex};
                    transformed.y += sin(uTime * 0.7 + dot(grip, vec3(0.011, 0.005, 0.013))) * gust * min(fx, 1.5) * 0.9;
                    transformed.x += sin(uTime * 0.53 + dot(grip, vec3(0.008, 0.006, 0.011))) * gust * fx * 1.3;
                    transformed.z += cos(uTime * 0.47 + dot(grip, vec3(0.010, 0.007, 0.007))) * gust * fx * 1.0;
                    transformed += blow * springy(since, 2.4, 0.8) * min(fx, 3.0) * 7.0;
                }` : ""}
                ${m.userData.hair ? `// never thinner than about half a pixel, so threads don't break up into dots
                transformed += objectNormal * max(0.0, distance(wpv, cameraPosition) * 0.0007 - 0.2);` : ""}
                transformed.x += sway * k * 0.8 + sin(uTime * 2.9 + ip.z * 0.03) * k * 0.12;
                transformed.z += cos(uTime * 1.05 + ip.z * 0.012) * gust * k * 0.45;
                transformed += lean;
                // leaves (the right half of the tree atlas) flutter on top of the sway
                #if ${m.userData.cards ? 1 : 0}
                float leaf = 0.0;   // leaf cards already move on their stems
                #elif defined(USE_UV) && ${flutter === "all" ? 2 : flutter ? 1 : 0} == 2
                float leaf = 1.0;
                #elif defined(USE_UV) && ${flutter ? 1 : 0}
                float leaf = step(0.5, uv.x);
                #else
                float leaf = 0.0;
                #endif
                float h = fract(sin(dot(position.xz, vec2(12.9898, 78.233))) * 43758.5453);
                transformed.y += leaf * (sin(uTime * 6.0 + h * 6.28) * (0.3 + gust) + sin(uTime * 4.5 + h * 6.28) * agit * 3.0) * 0.18 * min(k + 0.2, 1.0);
            }
            #include <project_vertex>`);
    };
    const key = m.customProgramCacheKey?.bind(m);
    m.customProgramCacheKey = () => (key ? key() : "") + "wind5" + strength + flutter + (m.userData.windHeight || 50) + (m.userData.cards ? "cards" : "") + (m.userData.limbs ? "limbs" : "") + (m.userData.flex || "") + (m.userData.hair ? "hair" : "");
    return m;
}

// map: the leaf texture (default: the old tree atlas, leaves on its right half);
// with the Blender leaves atlas every vertex is leaf and flutters, and the cards are
// anti-aliased with alpha-to-coverage where the scene is multisampled.
// recolor: take only the texture's light and shade and let the vertex colours set the
// hue (the Worldtree's pale silver-jade leaves, from the same green atlas)
// selfGlow: at night the leaves glow in their own colour (the otherworldly kit's filaments
// and beads), with only a touch of the world's glow colour
// packed: the sprig sheet (tools/blender/build_sprigs.py), which holds light and shade and the
// way each leaf faces instead of colours, so every leaf catches the light in its own way
// data: userData for the wind shader (cards, limbs, flex: see addWind)
export function foliageMaterial(glowColor = null, map = null, recolor = false, wind = 1, selfGlow = false, packed = false, data = null) {
    const m = glowMaterial({ roughness: packed ? 0.62 : 0.85, map: map || textures().tree, alphaTest: 0.5, side: THREE.DoubleSide, alphaToCoverage: !!map }, glowColor);
    Object.assign(m.userData, data);
    const base = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => {
        base(sh, r);
        if (selfGlow) sh.fragmentShader = sh.fragmentShader.replace("totalEmissiveRadiance += uGlowColor * vGlow *",
            "totalEmissiveRadiance += (diffuseColor.rgb * 1.5 + uGlowColor * 0.1) * vGlow *");
        if (recolor) sh.fragmentShader = sh.fragmentShader.replace("#include <map_fragment>", `#include <map_fragment>
            diffuseColor.rgb = vec3(pow(dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11)) * ${typeof recolor === "number" ? recolor.toFixed(2) : "3.2"}, 0.85));`);
        // Leaves are thin: sunlight passes through them. Looking toward the sun through a
        // canopy, the leaves glow a deeper, warmer colour (forward scattering), and the
        // side of a clump facing away from the sun still picks up light through the leaves.
        sh.uniforms.uSunDir = shared.uSunDir;
        sh.uniforms.uSunColor = shared.uSunColor;
        sh.fragmentShader = sh.fragmentShader
            .replace("#include <common>", "#include <common>\nuniform vec3 uSunDir;\nuniform vec3 uSunColor;")
            .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
            {
                vec3 Lv = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
                vec3 Vv = normalize(vViewPosition);                 // camera to fragment
                float day = smoothstep(-0.05, 0.2, uSunDir.y);
                float fwd = pow(clamp(dot(Vv, Lv), 0.0, 1.0), 4.0);  // sun behind the leaves
                float back = clamp(dot(-normal, Lv), 0.0, 1.0);     // leaf's shaded side
                // like a Translucent BSDF added to the leaf shader: light coming through a
                // thin leaf takes on its colour, deeper and a little warmer
                vec3 tint = diffuseColor.rgb * mix(vec3(1.0), diffuseColor.rgb * 1.7 + vec3(0.14, 0.1, 0.0), 0.6);
                totalEmissiveRadiance += tint * uSunColor * (fwd * 2.0 + back * 0.5) * day;
            }`);
        sh.fragmentShader = sh.fragmentShader.replace("#include <normal_fragment_begin>", THREE.ShaderChunk.normal_fragment_begin.replace(/normal \*= faceDirection;/g, "")
            + (packed ? `{
                // turn the soft crown normal by each leaf's own facing, in the sprig's plane
                vec2 lf = texelLeaf.gb * 2.0 - 1.0;
                vec3 px = dFdx(-vViewPosition), py = dFdy(-vViewPosition); vec2 ux = dFdx(vMapUv), uy = dFdy(vMapUv);
                vec3 Tu = px * uy.y - py * ux.y, Bv = px * uy.x - py * ux.x;
                float sg = sign(ux.x * uy.y - ux.y * uy.x);
                Tu *= sg / max(length(Tu), 1e-6); Bv *= sg / max(length(Bv), 1e-6);
                float nearLeaf = 1.0 - smoothstep(250.0, 700.0, length(vViewPosition));
                normal = normalize(normal + (Tu * lf.x + Bv * lf.y) * 1.15 * nearLeaf);
            }` : ""));
        // Painted depth: a crown is lightest on top and darkest underneath and inside (the
        // leaf normals point out from the middle of the crown, so their tilt says where on
        // the crown a leaf sits). No shadows are cast inside a tree, so this gradient is
        // what makes each one read as a rounded mass instead of flat confetti.
        sh.vertexShader = sh.vertexShader
            .replace("#include <common>", "#include <common>\nvarying float vShade;")
            .replace("#include <begin_vertex>", "#include <begin_vertex>\nvShade = mix(0.42, 1.14, smoothstep(-0.75, 0.7, normalize(objectNormal).y));");
        sh.fragmentShader = sh.fragmentShader
            .replace("#include <common>", "#include <common>\nvarying float vShade;")
            .replace("#include <color_fragment>", "#include <color_fragment>\ndiffuseColor.rgb *= vShade;");
        // Far away, read the leaf picture a step or two blurrier than the graphics card
        // would choose: the speckle of single leaves melts into soft masses of colour,
        // the way distant forest is painted (and nothing is left to shimmer).
        // Leaves sway and flutter every frame, and the frame blending (TAAPass in post.js)
        // only knows how the camera moved, not the wind: blended like everything else,
        // foliage turned to mush. So leaves mark their pixels (alpha 0 in the scene image)
        // and the blending keeps mostly the new frame there.
        sh.fragmentShader = sh.fragmentShader.replace("#include <dithering_fragment>", "#include <dithering_fragment>\ngl_FragColor.a = 0.0;");
        // Near by it is the other way round: a sharper copy than usual (see uLodBias).
        sh.uniforms.uLodBias = shared.uLodBias;
        if (map) sh.fragmentShader = sh.fragmentShader.replace("#include <common>", "#include <common>\nuniform float uLodBias;").replace("#include <map_fragment>",
            "float uvBias = mix(uLodBias, 1.3, smoothstep(700.0, 2600.0, length(vViewPosition)));\n"
            + (packed ? `vec4 texelLeaf = texture2D(map, vMapUv, uvBias);
            diffuseColor.rgb *= texelLeaf.r * texelLeaf.r * vec3(0.48, 0.57, 0.46);
            diffuseColor.a *= texelLeaf.a;` : THREE.ShaderChunk.map_fragment.replace("texture2D( map, vMapUv )", "texture2D( map, vMapUv, uvBias )")));
        // Blender atlases have soft, antialiased alpha: the alpha test then gives a
        // crisp edge at any magnification (sharpened to one pixel by three's
        // alpha-to-coverage path). Mipmapping averages alpha down, which would thin
        // distant leaves to nothing, so alpha is boosted with the mip level.
        if (map) sh.fragmentShader = sh.fragmentShader.replace("#include <alphatest_fragment>", `
            #ifdef USE_MAP
            {
                vec2 ts = vec2(textureSize(map, 0));
                vec2 ddx = dFdx(vMapUv * ts), ddy = dFdy(vMapUv * ts);
                float lod = 0.5 * log2(max(max(dot(ddx, ddx), dot(ddy, ddy)), 1e-8));
                diffuseColor.a *= 1.0 + max(lod + uvBias, 0.0) * 0.25;
                // a card seen edge-on smears its texture into streaks: fade it out as it
                // turns away (its real face, from screen-space derivatives)
                vec3 fn = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
                float facing = abs(dot(fn, normalize(vViewPosition)));
                diffuseColor.a *= smoothstep(0.06, 0.3, facing);
            }
            #endif
            #include <alphatest_fragment>`);
    };
    m.customProgramCacheKey = () => "foliage" + (glowColor || "") + (map ? "atlas3" : "") + (recolor ? "rc" + recolor : "") + (selfGlow ? "self" : "") + (packed ? "packed" : "") + "sss-shade3";
    return addWind(m, wind, map ? "all" : true);
}
export const UV_BARK = [0.02, 0.0, 0.48, 1.0], UV_LEAVES = [0.5, 0.0, 1.0, 1.0];
// cells of the Blender leaves atlas (tex/leaves.png, glTF uvs): [u0, v at the card's bottom, u1, v at its top]
export const ATLAS_BROADLEAF = [0.004, 0.496, 0.496, 0.004];
export const ATLAS_HANGING = [0.004, 0.504, 0.496, 0.996];   // weeping frond, hanging from its top edge
// cells of the otherworldly atlas (tex/alien.png): sword-leaf fan, plume, and the filament
// curtain, which hangs from the top edge of its cell (card top = attach point)
export const ALIEN_FAN = [0.004, 0.496, 0.496, 0.004], ALIEN_PLUME = [0.504, 0.496, 0.996, 0.004], ALIEN_FILAMENT = [0.004, 0.996, 0.496, 0.504];

// Build one geometry from parts, each with a flat colour and glow. Parts that share
// corners between triangles (tubes, cards, spheres) keep sharing them, so the graphics
// card works each corner out once instead of once per triangle (3 to 6 times less work).
export function buildParts(parts) {
    const pos = [], nrm = [], col = [], glw = [], uvs = [], stems = [], phases = [], idx = [];
    const c = new THREE.Color();
    // stem: [x, y, z] where a leaf card attaches (it then swings on it in the wind shader,
    // material.userData.cards); phase: its own 0..1 rhythm
    const anyStem = parts.some((p) => p.stem);
    for (const p of parts) {
        // indexed shapes keep smooth normals; already-split ones (roughened rock) stay faceted
        let g = p.geo.clone();
        if (p.matrix) g.applyMatrix4(p.matrix);
        if (!p.keepNormals || !g.attributes.normal) g.computeVertexNormals();
        const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv;
        const v0 = pos.length / 3;
        if (g.index) { const I = g.index.array; for (let i = 0; i < I.length; i++) idx.push(v0 + I[i]); }
        else for (let i = 0; i < P.count; i++) idx.push(v0 + i);
        const r = p.uvRect || [0, 0, 1, 1];
        c.set(p.color);
        const cl = p.collar;   // { a, d, r }: a branch growing out of a parent (axis point, direction, radius)
        for (let i = 0; i < P.count; i++) {
            pos.push(P.getX(i), P.getY(i), P.getZ(i));
            // normalFrom: point normals away from a centre (soft, rounded foliage)
            if (p.normalFrom) {
                const [cx, cy, cz] = p.normalFrom, dx = P.getX(i) - cx, dy = P.getY(i) - cy, dz = P.getZ(i) - cz, l = Math.hypot(dx, dy, dz) || 1;
                nrm.push(dx / l, dy / l, dz / l);
            } else if (cl) {
                // near the parent, bend the normal toward the parent's own surface normal so
                // the branch flows out of it with no crease in the shading
                const qx = P.getX(i) - cl.a.x, qy = P.getY(i) - cl.a.y, qz = P.getZ(i) - cl.a.z;
                const al = qx * cl.d.x + qy * cl.d.y + qz * cl.d.z;
                const rx = qx - cl.d.x * al, ry = qy - cl.d.y * al, rz = qz - cl.d.z * al, h = Math.hypot(rx, ry, rz) || 1;
                const x = THREE.MathUtils.clamp((h - cl.r * 0.45) / (cl.r * 1.5), 0, 1);
                const w = (1 - x * x * (3 - 2 * x)) * 0.85 * (Math.abs(al) < cl.r * 3 ? 1 : 0);
                let nx = N.getX(i) * (1 - w) + (rx / h) * w, ny = N.getY(i) * (1 - w) + (ry / h) * w, nz = N.getZ(i) * (1 - w) + (rz / h) * w;
                const l = Math.hypot(nx, ny, nz) || 1;
                nrm.push(nx / l, ny / l, nz / l);
            } else nrm.push(N.getX(i), N.getY(i), N.getZ(i));
            uvs.push(U ? r[0] + U.getX(i) * (r[2] - r[0]) : 0, U ? r[1] + U.getY(i) * (r[3] - r[1]) : 0);
            const shade = p.shade ? p.shade(P.getX(i), P.getY(i), P.getZ(i)) : 1;
            col.push(c.r * shade, c.g * shade, c.b * shade);
            glw.push(typeof p.glow === "function" ? p.glow(P.getX(i), P.getY(i), P.getZ(i)) : p.glow || 0);
            if (anyStem) {
                if (p.stem) stems.push(p.stem[0], p.stem[1], p.stem[2]); else stems.push(P.getX(i), P.getY(i), P.getZ(i));
                phases.push(p.phase || 0);
            }
        }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute("glow", new THREE.Float32BufferAttribute(glw, 1));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    if (anyStem) {
        geo.setAttribute("aStem", new THREE.Float32BufferAttribute(stems, 3));
        geo.setAttribute("aPhase", new THREE.Float32BufferAttribute(phases, 1));
    }
    geo.setIndex(idx);
    geo.computeBoundingSphere();
    return geo;
}

export const M4 = (pos = [0, 0, 0], rot = [0, 0, 0], scl = [1, 1, 1]) => {
    const m = new THREE.Matrix4();
    m.compose(new THREE.Vector3(...pos), new THREE.Quaternion().setFromEuler(new THREE.Euler(...rot)), new THREE.Vector3(...(Array.isArray(scl) ? scl : [scl, scl, scl])));
    return m;
};

// Push vertices of a geometry along their normals by noise (rocky look)
export function roughen(geo, amount, freq, seed = 1) {
    const n = makeNoise(seed);
    const g = geo.index ? geo.toNonIndexed() : geo;
    g.computeVertexNormals();
    const P = g.attributes.position;
    // displace by position so shared corners move together
    for (let i = 0; i < P.count; i++) {
        const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
        const len = Math.hypot(x, y, z) || 1;
        const d = n.fbm(x * freq, y * freq, z * freq, 3) * amount;
        P.setXYZ(i, x + (x / len) * d, y + (y / len) * d, z + (z / len) * d);
    }
    g.computeVertexNormals();
    return g;
}

export const SHADER_END = `
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
`;
