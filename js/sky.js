// Sky dome, sun and stars, the broken cloud deck below, billboard clouds, distant
// mountain-islands on the horizon, and the day/night cycle that drives them all.

import * as THREE from "three";
import { shared, makeNoiseTexture, makePuffTexture, roughen, SHADER_END, ISLAND_SHADOW_GLSL } from "./gfx.js";
import { mulberry32 } from "./noise.js";

// The cloud deck's shape, shared with the land below so the clouds cast shadows.
// Needs uNoise, uTime and uCover.
export const CLOUD_GLSL = `
    float H(vec2 p, float det){
        vec2 drift = vec2(uTime*0.004, uTime*0.0017);
        float h = texture2D(uNoise, p*0.00008 + drift*0.02).a * 0.5;
        h += texture2D(uNoise, p*0.00027 + drift*0.05).r * 0.32;
        h += texture2D(uNoise, p*0.0009 - drift*0.08).g * 0.14 * det;
        h += texture2D(uNoise, p*0.0031 + drift*0.2).b * 0.05 * det * det;
        return h / (0.82 + 0.14 * det + 0.05 * det * det);
    }
    float cloudCover(vec2 p, float det){ return smoothstep(uCover - 0.03, uCover + 0.04, H(p, det)); }
`;

// Key colours by sun elevation (degrees)
const KEYS = [
    { e: -25, zen: [0.004, 0.008, 0.03], hor: [0.02, 0.04, 0.09], sun: [0.38, 0.5, 0.8], si: 2.1, hemi: 2.3, glow: 1.0, cloudLit: [0.10, 0.13, 0.22], cloudSh: [0.03, 0.05, 0.10] },
    { e: -7, zen: [0.02, 0.03, 0.10], hor: [0.20, 0.12, 0.20], sun: [0.45, 0.35, 0.55], si: 1.1, hemi: 1.9, glow: 0.85, cloudLit: [0.30, 0.22, 0.32], cloudSh: [0.07, 0.07, 0.14] },
    { e: 0, zen: [0.08, 0.13, 0.32], hor: [0.95, 0.45, 0.25], sun: [1.0, 0.45, 0.2], si: 1.5, hemi: 1.15, glow: 0.45, cloudLit: [1.0, 0.55, 0.38], cloudSh: [0.22, 0.18, 0.30] },
    { e: 7, zen: [0.12, 0.25, 0.55], hor: [0.95, 0.58, 0.39], sun: [1.0, 0.72, 0.45], si: 2.4, hemi: 0.8, glow: 0.15, cloudLit: [1.0, 0.82, 0.62], cloudSh: [0.38, 0.38, 0.50] },
    { e: 20, zen: [0.06, 0.24, 0.66], hor: [0.34, 0.56, 0.88], sun: [1.0, 0.92, 0.80], si: 3.0, hemi: 1.0, glow: 0.05, cloudLit: [1.0, 0.97, 0.93], cloudSh: [0.40, 0.48, 0.64] },
    { e: 70, zen: [0.04, 0.20, 0.62], hor: [0.28, 0.52, 0.88], sun: [1.0, 0.97, 0.92], si: 3.3, hemi: 1.05, glow: 0.03, cloudLit: [1.0, 1.0, 1.0], cloudSh: [0.42, 0.50, 0.66] },
];

function sampleKeys(elev) {
    let i = 0;
    while (i < KEYS.length - 2 && elev > KEYS[i + 1].e) i++;
    const a = KEYS[i], b = KEYS[i + 1];
    const t = Math.min(1, Math.max(0, (elev - a.e) / (b.e - a.e)));
    const mix = (x, y) => x.map((v, k) => v + (y[k] - v) * t);
    const out = {};
    for (const k of Object.keys(a)) out[k] = Array.isArray(a[k]) ? mix(a[k], b[k]) : a[k] + (b[k] - a[k]) * t;
    return out;
}

export class Sky {
    constructor(scene, renderer) {
        this.scene = scene;
        this.noiseTex = makeNoiseTexture(256);
        this.puffTex = makePuffTexture();
        this.phase = 0.06;           // 0..1 through the day
        this.mode = "cycle";
        this.dayLength = 24 * 60;    // seconds
        this.aurora = 0;
        this.colors = sampleKeys(30);

        // Lights
        this.sun = new THREE.DirectionalLight(0xffffff, 3);
        this.hemi = new THREE.HemisphereLight(0xbfd8ff, 0x8a7a70, 1);
        scene.add(this.sun, this.sun.target, this.hemi);
        scene.fog = new THREE.FogExp2(0xb8cce0, 0.00005);

        this._buildDome();
        this._buildSea();
        this._buildClouds();
        this._buildFarIslands();
    }

    // ---- sky dome --------------------------------------------------------------
    _buildDome() {
        this.domeU = {
            uZenith: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() },
            uBelow: { value: new THREE.Color() }, uNight: { value: 0 }, uAurora: { value: 0 }, uSpin: { value: 0 },
            uNoise: { value: this.noiseTex }, uCirrus: { value: new THREE.Color() }, uSunDir: shared.uSunDir, uSunColor: shared.uSunColor, uTime: shared.uTime,
        };
        const mat = new THREE.ShaderMaterial({
            uniforms: this.domeU, side: THREE.BackSide, depthWrite: false, fog: false,
            vertexShader: `varying vec3 vDir; void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position,1.); gl_Position = p.xyww; }`,
            fragmentShader: `
                uniform vec3 uZenith, uHorizon, uBelow, uSunDir, uSunColor; uniform float uNight, uAurora, uTime, uSpin; uniform sampler2D uNoise; uniform vec3 uCirrus;
                varying vec3 vDir;
                float hash(vec3 p){ p = fract(p*0.3183099+.1); p *= 17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
                // the ring plane is the planet's equator; we stand at 25 degrees north, one planet radius from its centre
                const vec3 RING_N = vec3(0.0, 0.4226, 0.9063);
                const float RING_H = 0.4226;
                vec3 rot(vec3 v, vec3 k, float a){ float c = cos(a), s = sin(a); return v*c + cross(k, v)*s + k*dot(k, v)*(1.0 - c); }
                float vnoise(vec3 p){
                    vec3 i = floor(p), f = fract(p); f = f*f*(3.0 - 2.0*f);
                    return mix(mix(mix(hash(i), hash(i+vec3(1,0,0)), f.x), mix(hash(i+vec3(0,1,0)), hash(i+vec3(1,1,0)), f.x), f.y),
                               mix(mix(hash(i+vec3(0,0,1)), hash(i+vec3(1,0,1)), f.x), mix(hash(i+vec3(0,1,1)), hash(i+vec3(1,1,1)), f.x), f.y), f.z);
                }
                float fbm(vec3 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++){ s += a*vnoise(p); p = p*2.03 + vec3(1.7, 9.2, 3.1); a *= 0.5; } return s; }
                // ring opacity by distance from the planet's centre (in planet radii): belts,
                // fine ringlets that fade out before they alias, and a few gaps
                float ringDensity(float r, float fr){
                    if (r < 1.3 || r > 2.6) return 0.0;
                    float d = (0.55 + 0.25*sin(r*9.0) + 0.2*sin(r*23.0 + 1.3)) * smoothstep(1.3, 1.4, r) * smoothstep(2.6, 2.45, r);
                    float fine = 0.5 + 0.5*sin(r*140.0)*sin(r*61.0 + 2.0);
                    d *= mix(1.0, 0.6 + 0.6*fine, clamp(1.0 - fr*140.0, 0.0, 1.0));
                    d *= 1.0 - (1.0 - smoothstep(0.0, 0.035 + fr, abs(r - 2.05))) * 0.95;
                    d *= 1.0 - (1.0 - smoothstep(0.0, 0.008 + fr, abs(r - 2.33))) * 0.9;
                    d *= mix(0.35, 1.0, smoothstep(1.55, 1.65, r));
                    return clamp(d, 0.0, 1.0);
                }
                vec3 stars(vec3 d, float scale, float thresh, float size){
                    vec3 sp = d*scale, c = floor(sp);
                    float r = hash(c);
                    if (r < thresh) return vec3(0.0);
                    vec3 o = vec3(hash(c+1.3), hash(c+2.7), hash(c+5.1))*0.6 + 0.2;
                    float b = (r - thresh) / (1.0 - thresh);
                    float s = smoothstep(size, 0.0, length(fract(sp) - o));
                    float tw = 0.7 + 0.3*sin(uTime*(1.5 + hash(c+4.4)*3.0) + r*80.0);
                    float tc = hash(c+9.1);
                    vec3 tint = tc < 0.2 ? vec3(1.0, 0.7, 0.45) : tc < 0.5 ? vec3(1.0, 0.92, 0.8) : vec3(0.75, 0.85, 1.0);
                    return tint * s * tw * (0.25 + b*b*2.5);
                }
                vec3 nebula(vec3 d, vec3 c, float w, vec3 c1, vec3 c2, float seed){
                    float m = dot(d, c);
                    if (m < cos(w*2.0)) return vec3(0.0);
                    float an = acos(clamp(m, -1.0, 1.0)), fall = exp(-an*an/(w*w));
                    float f = fbm(d*5.0 + seed), g = fbm(d*11.0 - seed);
                    vec3 col = mix(c1, c2, smoothstep(0.3, 0.7, g));
                    float cloud = smoothstep(0.35, 0.8, f) * fall, fil = smoothstep(0.55, 0.75, g) * fall;
                    float dark = smoothstep(0.55, 0.7, fbm(d*16.0 + seed*2.0)) * fall;
                    return (col*cloud*0.45 + col*fil*0.3) * (1.0 - dark*0.7);
                }
                vec3 galaxy(vec3 d, vec3 c, float size, float tilt, float ang){
                    if (dot(d, c) < 0.0) return vec3(0.0);
                    vec3 a = normalize(cross(c, vec3(0.0, 1.0, 0.0))), b = cross(a, c);
                    vec2 p = vec2(dot(d, a), dot(d, b)) / size;
                    if (dot(p, p) > 9.0) return vec3(0.0);
                    p = mat2(cos(ang), -sin(ang), sin(ang), cos(ang)) * p; p.y /= tilt;
                    float r = length(p);
                    float arms = 0.5 + 0.5*sin(2.0*atan(p.y, p.x) - log(r + 0.05)*5.0);
                    return vec3(0.6, 0.65, 0.9)*exp(-r*2.2)*(0.35 + 0.65*arms)*0.35 + vec3(1.0, 0.9, 0.75)*exp(-r*r*40.0)*0.9;
                }
                void main(){
                    vec3 d = normalize(vDir);
                    float h = d.y;
                    vec3 col = mix(uHorizon, uZenith, pow(clamp(h,0.,1.), 0.42));
                    col = mix(col, uBelow, smoothstep(0.0, -0.06, h));
                    float sd = max(dot(d, uSunDir), 0.);
                    float up = smoothstep(-0.12, 0.05, uSunDir.y);
                    col += uSunColor * (pow(sd, 5.)*0.28 + pow(sd, 48.)*0.55) * up;
                    col += uSunColor * smoothstep(0.99955, 0.9998, sd) * 30. * up;
                    float md = max(dot(d, -uSunDir), 0.);
                    col += vec3(0.85,0.9,1.0) * (smoothstep(0.99975, 0.99985, md)*4. + pow(md, 200.)*0.25) * uNight;
                    if (uNight > 0.01 && h > -0.02) {
                        // a darker sky overhead so the stars stand out
                        col *= 1.0 - 0.4 * uNight * smoothstep(0.0, 0.5, h);
                        // the starfield turns slowly about the planet's axis through the night
                        vec3 sd3 = rot(d, RING_N, -uSpin);
                        float hor = smoothstep(-0.02, 0.15, h);
                        // the galaxy we live in: a band of glow with dark dust lanes and a bright core
                        vec3 G = normalize(vec3(0.3, 0.2, 0.9));
                        float gl = dot(sd3, G);
                        float band = exp(-gl * gl * 14.0);
                        float sky = 0.0;
                        if (band > 0.02) {
                            float f = fbm(sd3 * 4.0);
                            float dust = smoothstep(0.48, 0.68, fbm(sd3 * 9.0 + 3.0)) * exp(-gl * gl * 60.0);
                            float core = pow(max(dot(sd3, normalize(vec3(-0.85, 0.45, 0.2))), 0.0), 6.0);
                            sky = band * (0.35 + f * 0.9) * (1.0 - dust * 0.85);
                            col += mix(vec3(0.11, 0.1, 0.2), vec3(0.42, 0.32, 0.24), core) * sky * (1.0 + core * 1.1) * uNight * hor;
                        }
                        // nebulae: glowing clouds of hydrogen red, oxygen teal and violet
                        col += nebula(sd3, normalize(vec3(-0.6, 0.55, 0.35)), 0.35, vec3(0.75, 0.12, 0.32), vec3(0.15, 0.55, 0.65), 1.0) * uNight * hor;
                        col += nebula(sd3, normalize(vec3(0.5, 0.7, -0.45)), 0.28, vec3(0.2, 0.5, 0.75), vec3(0.55, 0.2, 0.7), 7.0) * uNight * hor;
                        col += nebula(sd3, normalize(vec3(0.85, 0.3, 0.4)), 0.22, vec3(0.8, 0.3, 0.15), vec3(0.65, 0.15, 0.4), 13.0) * uNight * hor;
                        // other galaxies, small spirals and ellipses far away
                        col += galaxy(sd3, normalize(vec3(-0.2, 0.8, -0.55)), 0.05, 0.45, 0.7) * uNight * hor;
                        col += galaxy(sd3, normalize(vec3(0.7, 0.55, 0.45)), 0.03, 0.8, 2.1) * uNight * hor;
                        col += galaxy(sd3, normalize(vec3(-0.75, 0.35, -0.55)), 0.022, 0.3, 4.0) * uNight * hor;
                        col += galaxy(sd3, normalize(vec3(0.1, 0.95, 0.3)), 0.016, 0.6, 5.5) * uNight * hor;
                        // stars: a dense faint layer, thicker along the galaxy, and a sparse bright one
                        vec3 st = stars(sd3, 360.0, 0.93 - band * 0.12, 0.2) * 1.3 + stars(sd3, 150.0, 0.982, 0.16) * 3.0;
                        col += st * uNight * hor;
                    }
                    // the planet's rings, an arch across the southern sky, lit by the sun
                    // and cut by the planet's shadow at night
                    if (h > -0.01) {
                        float dn = dot(d, RING_N);
                        float t = -RING_H / dn;
                        if (dn < 0.0 && t > 0.0) {
                            vec3 P = vec3(0.0, 1.0, 0.0) + d * t;
                            float r = length(P);
                            float fr = fwidth(r);
                            float dens = ringDensity(r, fr);
                            if (dens > 0.001) {
                                vec3 rc = mix(vec3(1.0, 0.68, 0.36), vec3(0.5, 0.78, 1.0), smoothstep(1.9, 2.3, r));
                                rc = mix(rc, vec3(1.0, 0.45, 0.5), smoothstep(1.45, 1.5, r) * smoothstep(1.62, 1.55, r));
                                rc = mix(rc, vec3(0.6, 1.0, 0.85), smoothstep(2.12, 2.16, r) * smoothstep(2.26, 2.2, r) * 0.6);
                                // by day, a touch brighter where sunlight scatters forward through the ice;
                                // by night, evenly lit along the whole arch
                                float fwd = pow(max(dot(d, uSunDir), 0.0), 8.0) * 1.5 * (1.0 - uNight);
                                float a = dens * smoothstep(-0.01, 0.1, h);
                                vec3 ringDay = mix(col, vec3(1.0), 0.6) * (0.9 + fwd * 0.4);
                                col = mix(col, ringDay, a * 0.32 * (1.0 - uNight));
                                col = mix(col, col * 0.35, a * uNight);
                                col += rc * 0.85 * a * uNight;
                            }
                        }
                    }
                    // high, thin cloud drawn out into feathers by the wind
                    if (h > 0.08) {
                        vec2 c = d.xz / (h + 0.12);
                        c = vec2(c.x * 0.91 + c.y * 0.41, c.y * 0.91 - c.x * 0.41) + uTime * 0.0004;
                        float warp = textureLod(uNoise, c * 0.045, 0.0).a - 0.5;
                        float patchy = smoothstep(0.47, 0.70, textureLod(uNoise, c * 0.036 + 0.37, 0.0).a);
                        float f1 = textureLod(uNoise, vec2(c.x * 0.035, c.y * 0.21 + warp * 0.35), 0.0).g;
                        float f2 = textureLod(uNoise, vec2(c.x * 0.11, c.y * 0.62 + warp * 0.8), 0.0).b;
                        float ci = patchy * smoothstep(0.38, 0.85, f1 * 0.68 + f2 * 0.32) * smoothstep(0.08, 0.38, h);
                        vec3 cc = uCirrus + uSunColor * pow(sd, 10.0) * 0.5 * up;
                        col = mix(col, cc, ci * mix(0.75, 0.3, uNight));
                    }
                    if (uAurora > 0.01 && h > 0.0) {
                        float a = 0.;
                        for (int i=0;i<3;i++){
                            float fi = float(i);
                            float w = sin(d.x*5. + uTime*0.07*(fi+1.) + sin(d.z*3.+uTime*0.11+fi)*2.2);
                            a += smoothstep(0.75, 1.0, w) * smoothstep(0.08, 0.35, h) * smoothstep(0.8, 0.35, h);
                        }
                        col += mix(vec3(0.1,1.0,0.6), vec3(0.6,0.3,1.0), clamp(h*2.,0.,1.)) * a * uAurora * 0.55;
                    }
                    gl_FragColor = vec4(col, 1.);
                    ${SHADER_END}
                }`,
        });
        this.dome = new THREE.Mesh(new THREE.SphereGeometry(1000, 48, 24), mat);
        this.dome.frustumCulled = false;
        // drawn after the islands, not before: its depth is the far plane, so only the pixels
        // of sky actually left showing are worked out (it used to fill the whole screen first)
        this.dome.renderOrder = 10;
        this.scene.add(this.dome);
    }

    // ---- the sea of clouds -------------------------------------------------------
    _buildSea() {
        this.seaU = {
            uNoise: { value: this.noiseTex }, uTime: shared.uTime, uSunDir: shared.uSunDir,
            uLit: { value: new THREE.Color() }, uShade: { value: new THREE.Color() }, uFar: { value: new THREE.Color() },
            uCam: { value: new THREE.Vector3() }, uSunColor: shared.uSunColor, uCover: { value: 0.555 },
            uIsl: shared.uIsl, uIslN: shared.uIslN,
        };
        const mat = new THREE.ShaderMaterial({
            uniforms: this.seaU, fog: false, transparent: true, depthWrite: false,
            vertexShader: `varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position,1.); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
            fragmentShader: `
                uniform sampler2D uNoise; uniform float uTime, uCover; uniform vec3 uSunDir, uLit, uShade, uFar, uCam, uSunColor;
                varying vec3 vW;
                ${CLOUD_GLSL}
                ${ISLAND_SHADOW_GLSL}
                void main(){
                    vec2 p = vW.xz;
                    float dist = length(vW - uCam);
                    float det = 1.0 - smoothstep(1500., 14000., dist);
                    float e = 40.0 + dist*0.006;
                    float h = H(p, det);
                    float hx = H(p + vec2(e,0.), det), hz = H(p + vec2(0.,e), det);
                    vec3 n = normalize(vec3((h-hx)/e*2600., 1.0, (h-hz)/e*2600.));
                    float sunUp = max(uSunDir.y, 0.0);
                    vec3 L = normalize(uSunDir + vec3(0.,0.12,0.));
                    float dif = clamp(dot(n, L)*0.5 + 0.5, 0., 1.);
                    float cover = smoothstep(uCover - 0.03, uCover + 0.04, h);
                    if (cover < 0.004) discard;
                    float billow = smoothstep(uCover, uCover + 0.3, h);
                    vec3 col = mix(uShade, uLit, clamp(pow(dif, 1.6)*0.8 + billow*0.35 - 0.1, 0., 1.));
                    vec3 v = normalize(uCam - vW);
                    col += uSunColor * pow(max(dot(reflect(-v, n), uSunDir), 0.), 12.) * 0.12 * sunUp;
                    // the islands' shadows lying across the cloud tops
                    col *= 1.0 - (1.0 - islandShadow(vec3(vW.x, 260.0, vW.z), uSunDir)) * 0.55;
                    float fogF = 1.0 - exp(-dist*0.000042);
                    col = mix(col, uFar, clamp(fogF, 0., 1.));
                    // thin edges of the cloud deck are darker underneath and see-through
                    col *= 0.8 + 0.2 * cover;
                    gl_FragColor = vec4(col, cover);
                    ${SHADER_END}
                }`,
        });
        this.sea = new THREE.Mesh(new THREE.PlaneGeometry(240000, 240000, 1, 1).rotateX(-Math.PI / 2), mat);
        this.sea.position.y = -20;
        this.sea.frustumCulled = false;
        this.sea.renderOrder = -5;
        this.scene.add(this.sea);
    }

    // ---- billboard clouds (instanced) -------------------------------------------
    // A puff: p position, s size, a opacity, tint 0..1 storm-dark, h height within its cloud
    // (0 shaded base, 1 sunlit crown), k picture (0-4 heaped, 5 streak, 6-7 soft mist), w shape.
    _buildClouds() {
        const rand = mulberry32(5150);
        this.cloudList = [];
        const puff = (x, y, z, s, a, h, k, w = 0.82) => this.cloudList.push({ p: [x, y, z], s, a, tint: 0, h, k, w });
        const heap = () => Math.floor(rand() * 5);
        const around = (near, far) => { const a = rand() * Math.PI * 2, d = near + rand() * (far - near); return [Math.cos(a) * d, Math.sin(a) * d]; };
        // heads of cloud rising out of the sea
        for (let i = 0; i < 150; i++) {
            const [x, z] = around(0, 16000), s = 450 + rand() * 850;
            puff(x, 90 + rand() * 260, z, s, 0.95, 0.65, heap(), 0.7);
        }
        // fair-weather clouds among the islands: a flat shaded base and a heaped, sunlit crown
        const heaped = (x, y, z, size, tall, n) => {
            const turn = rand() * Math.PI, long = 0.55 + rand() * 0.45;
            for (let k = 0; k < n; k++) {
                const f = k / n, h = f * f * 0.9 + rand() * 0.1, a = rand() * Math.PI * 2;
                const r = Math.sqrt(rand()) * size * 0.62 * (1 - h * 0.7), u = Math.cos(a) * r, v = Math.sin(a) * r * long;
                const s = size * (0.62 - h * 0.24) * (0.8 + rand() * 0.4);
                puff(x + u * Math.cos(turn) - v * Math.sin(turn), y + s * 0.25 + h * tall, z + u * Math.sin(turn) + v * Math.cos(turn), s, 0.95, 0.25 + h * 0.75, heap());
            }
        };
        for (let i = 0; i < 52; i++) {
            const [x, z] = around(1500, 14500), size = 230 + rand() * rand() * 620;
            heaped(x, 900 + rand() * 3300, z, size, size * (0.25 + rand() * 0.3), 5 + Math.floor(size / 90));
        }
        // a few great towers, well out from the middle
        for (let i = 0; i < 9; i++) {
            const a = (i + rand() * 0.6) / 9 * Math.PI * 2, d = 9000 + rand() * 6500;
            heaped(Math.cos(a) * d, 250 + rand() * 500, Math.sin(a) * d, 1100 + rand() * 500, 1300 + rand() * 900, 22);
        }
        // long thin streaks, all combed the same way by the wind
        for (let i = 0; i < 22; i++) {
            const [x, z] = around(2000, 14000), y = 2300 + rand() * 2800, n = 2 + Math.floor(rand() * 3), s = 500 + rand() * 600;
            for (let k = 0; k < n; k++) puff(x + k * s * 0.55, y + (rand() - 0.5) * 50, z + k * s * 0.24, s * (0.8 + rand() * 0.4), 0.55, 0.8, 5, 0.5);
        }
        // and small scraps
        for (let i = 0; i < 60; i++) { const [x, z] = around(1200, 13000); puff(x, 700 + rand() * 3800, z, 90 + rand() * 170, 0.7, 0.75, heap(), 0.7); }
        this.cloudMat = this._cloudMaterial();
        this.cloudDepth = this._cloudMaterial(undefined, true);
        this.layers = [];
    }

    // Main cloud layer; call after waterfalls etc. have added their mist
    finishClouds() {
        this.main = this.makeLayer(this.cloudList, this.scene);
    }

    // a soft patch of mist
    addCloud(p, s, a = 0.7, tint = 0) {
        this.cloudList.push({ p, s, a, tint, h: 0.7, k: 6 + (this.cloudList.length & 1), w: 0.62 });
    }

    // `flash` is lightning inside the cloud: strength and where it is. `depthOnly` makes the
    // twin that records the thick parts' distance, so that the sea of clouds (which is laid
    // over the finished scene) knows they stand in front of it.
    _cloudMaterial(flash = { uFlash: { value: 0 }, uFlashPos: { value: new THREE.Vector3() } }, depthOnly = false) {
        const u = {
            uPuff: { value: this.puffTex }, uLit: this.seaU.uLit, uShade: this.seaU.uShade, uFar: this.seaU.uFar,
            uSunDir: shared.uSunDir, uSunColor: shared.uSunColor, uCam: this.seaU.uCam, ...flash,
        };
        return new THREE.ShaderMaterial({
            uniforms: u, transparent: true, depthWrite: depthOnly, colorWrite: !depthOnly, fog: false,
            vertexShader: `
                attribute vec3 aOffset; attribute vec4 aParams, aShape;
                uniform vec3 uSunDir;
                varying vec2 vUv, vP; varying float vA, vDist, vTint, vH, vFlip; varying vec3 vW, vL;
                void main(){
                    // which of the eight pictures, mirrored for half of them
                    float k = aShape.x; vFlip = aShape.y;
                    vP = position.xy;
                    vUv = (vec2(mod(k, 4.0), floor(k / 4.0)) + vec2(position.x * vFlip, position.y) * 0.985 + 0.5) / vec2(4.0, 2.0);
                    vec4 w = modelMatrix * vec4(aOffset, 1.);
                    vec4 mv = viewMatrix * w;
                    // clouds stand upright in the world however the camera rolls
                    vec2 up = viewMatrix[1].xy;
                    float ul = length(up);
                    up = normalize(mix(vec2(0.0, 1.0), up / max(ul, 1e-4), smoothstep(0.02, 0.2, ul)));
                    float rot = aParams.w;
                    up = mat2(cos(rot), -sin(rot), sin(rot), cos(rot)) * up;
                    vec2 right = vec2(up.y, -up.x);
                    mv.xy += (right * position.x + up * position.y * aShape.w) * aParams.x;
                    vDist = length(mv.xyz);
                    vA = aParams.y; vTint = aParams.z; vH = aShape.z;
                    vW = w.xyz + vec3(0.0, position.y * aShape.w * aParams.x, 0.0);
                    // the sun (or by night the moon opposite) seen from the puff's own frame
                    float side = uSunDir.y < -0.07 ? -1.0 : 1.0;
                    vec3 L = normalize(uSunDir * side * smoothstep(0.0, 0.12, abs(uSunDir.y + 0.07)) + vec3(0.0, 0.3, 0.0));
                    vec3 lv = mat3(viewMatrix) * L;
                    vL = vec3(dot(lv.xy, right), dot(lv.xy, up), lv.z);
                    gl_Position = projectionMatrix * mv;
                }`,
            fragmentShader: `
                uniform sampler2D uPuff; uniform vec3 uLit, uShade, uFar, uSunDir, uSunColor, uCam, uFlashPos; uniform float uFlash;
                varying vec2 vUv, vP; varying float vA, vDist, vTint, vH, vFlip; varying vec3 vW, vL;
                void main(){
                    vec4 t = texture2D(uPuff, vUv);
                    float a = t.a * vA * smoothstep(30., 260., vDist);
                    ${depthOnly ? `if (a < 0.78) discard; gl_FragColor = vec4(0.0);` : `
                    if (a < 0.008) discard;
                    vec3 n = vec3((t.rg * 2.0 - 1.0) * vec2(vFlip, 1.0), 0.0);
                    n.z = sqrt(max(1.0 - dot(n.xy, n.xy), 0.0));
                    float dif = clamp(dot(n, normalize(vL)) * 0.5 + 0.5, 0., 1.);
                    float h = clamp(vH + vP.y * 0.45, 0., 1.);
                    // sunlit crowns, blue-grey folds and bases
                    float lit = clamp(dif * dif * 0.62 + h * 0.62 - 0.12, 0., 1.);
                    vec3 col = mix(uShade * (0.82 + 0.18 * h), uLit, lit);
                    // thin edges glow when the sun is behind them
                    float fwd = pow(max(dot(normalize(vW - uCam), uSunDir), 0.), 6.);
                    col += uSunColor * fwd * (1.0 - t.b) * 0.8 * (1.0 - vTint * 0.7);
                    // storm cloud: slate below, paler where the sun reaches the tops
                    col *= mix(vec3(1.0), mix(vec3(0.13, 0.17, 0.25), vec3(0.56, 0.61, 0.71), h * h * (0.35 + 0.65 * dif)), vTint);
                    vec3 fd = (vW - uFlashPos) / 800.0;
                    col += vec3(0.62, 0.74, 1.0) * uFlash * vTint * (3.4 / (1.0 + dot(fd, fd) * 3.0) + 0.06) * (0.45 + 0.55 * t.b);
                    float fogF = 1.0 - exp(-vDist*0.00005);
                    col = mix(col, uFar, clamp(fogF * (1.0 - vTint * 0.35),0.,1.));
                    gl_FragColor = vec4(col, a);
                    ${SHADER_END}`}
                }`,
        });
    }

    // An instanced set of billboards under `parent`, re-sorted back to front now and then
    makeLayer(list, parent, flash) {
        const N = list.length;
        const geo = new THREE.InstancedBufferGeometry();
        const quad = new THREE.PlaneGeometry(1, 1);
        geo.index = quad.index;
        geo.setAttribute("position", quad.attributes.position);
        const attr = (name, size) => {
            const a = new THREE.InstancedBufferAttribute(new Float32Array(N * size), size);
            a.setUsage(THREE.DynamicDrawUsage);
            geo.setAttribute(name, a);
            return a;
        };
        const off = attr("aOffset", 3), par = attr("aParams", 4), shp = attr("aShape", 4);
        geo.instanceCount = N;
        const mesh = new THREE.Mesh(geo, flash ? this._cloudMaterial(flash) : this.cloudMat);
        const depth = new THREE.Mesh(geo, flash ? this._cloudMaterial(flash, true) : this.cloudDepth);
        mesh.frustumCulled = depth.frustumCulled = false;
        mesh.renderOrder = 5;
        depth.renderOrder = 6;
        parent.add(mesh, depth);
        const order = list.map((_, i) => i);
        const local = new THREE.Vector3();
        const layer = {
            mesh, timer: 0,
            write(cam) {
                local.copy(cam);
                mesh.worldToLocal(local);
                const dist = list.map((c) => (c.p[0] - local.x) ** 2 + (c.p[1] - local.y) ** 2 + (c.p[2] - local.z) ** 2);
                order.sort((a, b) => dist[b] - dist[a]);
                const O = off.array, P = par.array, S = shp.array;
                for (let i = 0; i < N; i++) {
                    const j = order[i], c = list[j], turn = (j * 2.39996) % 6.28;
                    O[i * 3] = c.p[0]; O[i * 3 + 1] = c.p[1]; O[i * 3 + 2] = c.p[2];
                    // mist can lie any way round; heaped clouds only lean a little
                    P[i * 4] = c.s; P[i * 4 + 1] = c.a; P[i * 4 + 2] = c.tint; P[i * 4 + 3] = c.k > 5 ? turn : c.k === 5 ? 0 : (turn - 3.14) * 0.07;
                    S[i * 4] = c.k; S[i * 4 + 1] = j & 1 ? 1 : -1; S[i * 4 + 2] = c.h; S[i * 4 + 3] = c.w;
                }
                off.needsUpdate = par.needsUpdate = shp.needsUpdate = true;
            },
        };
        layer.write(new THREE.Vector3());
        this.layers.push(layer);
        return layer;
    }

    // ---- distant giants on the horizon (scale cue) -----------------------------------
    _buildFarIslands() {
        const rand = mulberry32(31337);
        this.far = new THREE.Group();
        this.farU = { uCol: { value: new THREE.Color() }, uLit: { value: new THREE.Color() }, uSunDir: shared.uSunDir };
        const mat = new THREE.ShaderMaterial({
            uniforms: this.farU, fog: false,
            vertexShader: `varying vec3 vN; void main(){ vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
            fragmentShader: `uniform vec3 uCol, uLit, uSunDir; varying vec3 vN;
                void main(){ float l = clamp(dot(vN, uSunDir)*0.5+0.5, 0., 1.); vec3 c = mix(uCol, uLit, l*0.55 + max(vN.y,0.)*0.15); gl_FragColor = vec4(c,1.); ${SHADER_END} }`,
        });
        this.farMat = mat;
        this.scene.add(this.far);
    }

    // Giant islands on the far horizon, made from the real island shapes scaled way up
    setFarGeometries(geos) {
        const rand = mulberry32(31337);
        for (let i = 0; i < 16; i++) {
            const { geo, r } = geos[i % geos.length];
            const m = new THREE.Mesh(geo, this.farMat);
            const a = (i / 16) * Math.PI * 2 + rand() * 0.25;
            const d = 40000 + rand() * 20000;
            const s = (2200 + rand() * 3200) / r;
            m.position.set(Math.cos(a) * d, 1500 + rand() * 9000, Math.sin(a) * d);
            m.scale.set(s, s * (0.9 + rand() * 0.5), s);
            m.rotation.y = rand() * 6.28;
            m.renderOrder = -4;
            this.far.add(m);
        }
    }

    setMode(mode) { this.mode = mode; }

    sunElevation() {
        switch (this.mode) {
            case "day": return 48;
            case "golden": return 6;
            case "night": return -24;
            default: return 18 + 40 * Math.sin(this.phase * Math.PI * 2);
        }
    }

    update(dt, camera) {
        this.phase = (this.phase + dt / this.dayLength) % 1;
        const elev = this.sunElevation();
        const az = this.mode === "cycle" ? this.phase * Math.PI * 2 + 0.9 : 2.3;
        const er = (elev * Math.PI) / 180;
        const sunDir = new THREE.Vector3(Math.cos(er) * Math.cos(az), Math.sin(er), Math.cos(er) * Math.sin(az)).normalize();
        shared.uSunDir.value.copy(sunDir);
        const c = (this.colors = sampleKeys(elev));
        const night = Math.min(1, Math.max(0, (-elev - 2) / 14));
        shared.uSunColor.value.setRGB(...c.sun);
        shared.uGlow.value = c.glow;
        this.domeU.uZenith.value.setRGB(...c.zen);
        this.domeU.uHorizon.value.setRGB(...c.hor);
        this.domeU.uNight.value = night;
        this.domeU.uSpin.value = this.phase * Math.PI * 2;
        this.domeU.uAurora.value = Math.max(this.aurora * (0.35 + night), 0);

        // light from the sun, or the moon at night
        const lightDir = elev > -4 ? sunDir : sunDir.clone().negate();
        this.sun.position.copy(camera.position).addScaledVector(lightDir, 5000);
        this.sun.target.position.copy(camera.position);
        this.sun.color.setRGB(...c.sun);
        this.sun.intensity = c.si;
        this.hemi.color.setRGB(c.zen[0] * 2 + 0.25, c.zen[1] * 2 + 0.25, c.zen[2] * 1.6 + 0.3);
        // (at night a little moonlight comes back up off the clouds, so rock undersides aren't black)
        this.hemi.groundColor.setRGB(...c.cloudLit.map((v, k) => v * 0.45 + c.cloudSh[k] * 0.35 + [0.09, 0.12, 0.2][k] * night));
        this.hemi.intensity = c.hemi;

        // haze: horizon colour, warmer when looking toward the sun
        const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
        const toward = Math.max(0, fwd.dot(sunDir));
        const haze = new THREE.Color().setRGB(...c.hor).lerp(new THREE.Color().setRGB(...c.sun).multiplyScalar(0.9), toward * 0.25 * (1 - night));
        this.scene.fog.color.copy(haze);
        shared.uHaze.value.copy(haze);
        // the far edge of the clouds takes mostly the horizon's colour, so the distance reads blue, not white
        this.domeU.uBelow.value.setRGB(...c.cloudLit.map((v, k) => v * 0.28 + c.hor[k] * 0.72));
        this.seaU.uLit.value.setRGB(...c.cloudLit);
        this.domeU.uCirrus.value.setRGB(...c.cloudLit.map((v, k) => v * 0.8 + c.hor[k] * 0.2));
        this.seaU.uShade.value.setRGB(...c.cloudSh);
        this.seaU.uFar.value.copy(this.domeU.uBelow.value);
        this.seaU.uCam.value.copy(camera.position);

        this.farU.uCol.value.setRGB(...c.hor.map((v, k) => v * 0.62 + c.zen[k] * 0.3));
        this.farU.uLit.value.setRGB(...c.hor.map((v, k) => v * 0.8 + c.zen[k] * 0.15 + c.sun[k] * 0.05));

        this.dome.position.copy(camera.position);
        this.dome.scale.setScalar(camera.far * 0.9);
        this.sea.position.x = camera.position.x;
        this.sea.position.z = camera.position.z;
        this.far.position.set(camera.position.x * 0.6, 0, camera.position.z * 0.6);

        for (const l of this.layers) {
            l.timer -= dt;
            if (l.timer <= 0) { l.timer = 0.35; l.write(camera.position); }
        }
        return { elev, night };
    }
}
