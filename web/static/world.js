/* The 3D scene: a small coastal island at golden hour. A cottage stands in the middle, a
   lighthouse watches over it. Every attack wades out of the sea and walks up to the house,
   where the lighthouse strikes it down. */
import * as THREE from './vendor/three.module.min.js';
import { EffectComposer } from './vendor/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from './vendor/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from './vendor/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from './vendor/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from './vendor/jsm/postprocessing/ShaderPass.js';
import { animate, buildModel, buildStatue, createHorde } from './models.js';

const MAX_MONSTERS = 1100;
const MONSTER_SCALE = 1.7;          // creatures are oversized so they read from afar
const ARRIVAL = 13;                 // distance from the house where they are stopped
const PLOT = 6.6;                   // height of the flat ground the house stands on
const LANES = [50, 150, 205, 285, 325].map((deg) => (deg * Math.PI) / 180);   // landing beaches
const LIGHTHOUSE = { x: 20, z: -8 };
const HILL = { x: -21, z: -15 };
const MAP = 220;                    // side of the square covered by the depth map

/* ---------- deterministic terrain ---------- */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function hash(x, z, seed = 0) {
  const h = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7) * 43758.5453;
  return h - Math.floor(h);
}
function noise(x, z, seed) {
  const xi = Math.floor(x), zi = Math.floor(z), xf = x - xi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = zf * zf * (3 - 2 * zf);
  const a = hash(xi, zi, seed), b = hash(xi + 1, zi, seed), c = hash(xi, zi + 1, seed), d = hash(xi + 1, zi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
const fbm = (x, z, seed) => noise(x, z, seed) * 0.6 + noise(x * 2.1, z * 2.1, seed + 1) * 0.3 + noise(x * 4.3, z * 4.3, seed + 2) * 0.1;

/* Height of the ground at (x, z); the sea is at y = 0. */
function terrain(x, z) {
  const r = Math.hypot(x, z);
  const rr = r + (fbm(x * 0.035 + 9, z * 0.035 + 4, 1) - 0.5) * 16;      // irregular coastline
  let h = -9 + 10.4 * sstep(64, 37, rr);                                   // seabed up to the beach
  h += 5.2 * sstep(33, 19, rr);                                            // inland rise
  h += 6.5 * Math.exp(-((x - HILL.x) ** 2 + (z - HILL.z) ** 2) / 110);
  h += 3.4 * Math.exp(-((x - LIGHTHOUSE.x) ** 2 + (z - LIGHTHOUSE.z) ** 2) / 26);
  h += (fbm(x * 0.12, z * 0.12, 7) - 0.5) * 1.4 * sstep(1.5, 4, h);        // bumps, inland only
  return lerp(h, PLOT, sstep(17, 12, r));                                  // flat plot for the house
}
function laneDistance(x, z) {
  let best = Infinity;
  for (const a of [0, ...LANES]) {
    if (x * Math.sin(a) + z * Math.cos(a) < 0) continue;
    best = Math.min(best, Math.abs(x * Math.cos(a) - z * Math.sin(a)));
  }
  return best;
}

/* Scaled, coloured boxes drawn in one call. */
class Boxes {
  constructor() { this.items = []; }
  add(x, y, z, sx, sy, sz, color) { this.items.push([x, y, z, sx, sy, sz, color]); return this; }
  build(material) {
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, this.items.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), c = new THREE.Color();
    this.items.forEach(([x, y, z, sx, sy, sz, color], i) => {
      m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sy, sz));
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, c.set(color));
    });
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  }
}

/* ---------- small procedural textures: nothing is flat-coloured in the real world ---------- */
const timed = [];                   // compiled shaders that need the clock (uTime)
function seeded(seed) {
  let n = seed;
  return () => { n = (n * 1664525 + 1013904223) % 4294967296; return n / 4294967296; };
}
function canvasTexture(w, h, draw, repeat) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d'), w, h, seeded(w * 31 + h));
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  if (repeat) texture.repeat.set(repeat[0], repeat[1]);
  return texture;
}
/* Fine grain and blotches, multiplied over a surface's colour (plaster, paint, timber). */
const grain = () => canvasTexture(128, 128, (g, w, h, rnd) => {
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 60; i++) {
    g.fillStyle = `rgba(90, 80, 70, ${0.012 + rnd() * 0.03})`;
    g.beginPath();
    g.ellipse(rnd() * w, rnd() * h, 6 + rnd() * 22, 4 + rnd() * 14, rnd() * 3, 0, 7);
    g.fill();
  }
  for (let i = 0; i < 5000; i++) {
    g.fillStyle = `rgba(0, 0, 0, ${rnd() * 0.09})`;
    g.fillRect(rnd() * w, rnd() * h, 1, 1 + rnd() * 2);
  }
});
/* Rows of clay tiles, each a slightly different red, darker where the next row overlaps. */
const roofTiles = () => canvasTexture(256, 256, (g, w, h, rnd) => {
  const rows = 8, cols = 8, th = h / rows, tw = w / cols;
  for (let r = 0; r < rows; r++) for (let c = -1; c <= cols; c++) {
    const x = c * tw + (r % 2) * tw * 0.5, y = r * th;
    const tone = 0.78 + rnd() * 0.3;
    const shadeDown = g.createLinearGradient(0, y, 0, y + th);
    shadeDown.addColorStop(0, `rgb(${174 * tone}, ${88 * tone}, ${62 * tone})`);
    shadeDown.addColorStop(0.82, `rgb(${150 * tone}, ${72 * tone}, ${52 * tone})`);
    shadeDown.addColorStop(1, 'rgb(70, 34, 26)');
    g.fillStyle = shadeDown;
    g.fillRect(x + 1, y, tw - 2, th);
    g.fillStyle = 'rgba(60, 28, 22, 0.55)';
    g.fillRect(x, y, 1.5, th);
  }
}, [7, 3]);
/* A palm frond seen flat: a midrib and its leaflets, on a transparent ground. */
const frondTexture = () => canvasTexture(128, 512, (g, w, h, rnd) => {
  g.lineCap = 'round';
  for (let i = 0; i < 54; i++) {
    const t = i / 53, y = h - 6 - t * (h - 14);
    const reach = w * 0.47 * Math.sin(Math.PI * Math.min(1, t * 1.02 + 0.09));
    for (const side of [-1, 1]) {
      g.strokeStyle = `hsl(${84 + rnd() * 24}, ${36 + rnd() * 16}%, ${30 + rnd() * 20}%)`;
      g.lineWidth = 2.6 + rnd() * 1.6;
      g.beginPath();
      g.moveTo(w / 2, y);
      g.quadraticCurveTo(w / 2 + side * reach * 0.55, y - 6, w / 2 + side * reach * (0.9 + rnd() * 0.1), y - 20 - rnd() * 14);
      g.stroke();
    }
  }
  g.strokeStyle = '#8a9a4a';
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(w / 2, h);
  g.lineTo(w / 2, 6);
  g.stroke();
});
/* A shrub: hundreds of small leaves filling a rounded silhouette. */
const shrubTexture = () => canvasTexture(256, 256, (g, w, h, rnd) => {
  for (let i = 0; i < 900; i++) {
    const depth = i / 900;                         // drawn back to front: dark first
    const a = rnd() * Math.PI, r = Math.sqrt(rnd());
    const x = w / 2 + Math.cos(a) * r * w * 0.46, y = h - 4 - Math.sin(a) * r * h * 0.86;
    g.fillStyle = `hsl(${80 + rnd() * 30}, ${30 + rnd() * 20}%, ${20 + depth * 28 + rnd() * 10}%)`;
    g.beginPath();
    g.ellipse(x, y, 5 + rnd() * 7, 2.4 + rnd() * 2.5, rnd() * Math.PI, 0, 7);
    g.fill();
  }
});
/* A tuft of grass blades. */
const grassTexture = () => canvasTexture(128, 128, (g, w, h, rnd) => {
  g.lineCap = 'round';
  for (let i = 0; i < 34; i++) {
    const x = 14 + rnd() * (w - 28), lean = (rnd() - 0.5) * 52, top = h * (0.04 + rnd() * 0.72);
    g.strokeStyle = `hsl(${66 + rnd() * 34}, ${30 + rnd() * 22}%, ${40 + rnd() * 24}%)`;
    g.lineWidth = 1.5 + rnd() * 1.6;
    g.beginPath();
    g.moveTo(x, h);
    g.quadraticCurveTo(x + lean * 0.2, h * 0.55, x + lean, top);
    g.stroke();
  }
});
/* Let the wind move the top of a card or a frond (uv.y = 0 at the root, 1 at the tip). */
function sway(material, amount) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = { value: 0 };
    shader.vertexShader = 'uniform float uTime;\n' + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      #ifdef USE_INSTANCING
        float swayPhase = instanceMatrix[3].x * 0.35 + instanceMatrix[3].z * 0.27;
      #else
        float swayPhase = 0.0;
      #endif
      transformed.x += sin(uTime * 1.7 + swayPhase) * ${amount.toFixed(3)} * uv.y * uv.y;
      transformed.z += cos(uTime * 1.3 + swayPhase) * ${(amount * 0.6).toFixed(3)} * uv.y * uv.y;`);
    timed.push(shader);
  };
  return material;
}

function buildTerrain(scene) {
  const geo = new THREE.PlaneGeometry(280, 280, 340, 340);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setY(i, terrain(pos.getX(i), pos.getZ(i)));
  geo.computeVertexNormals();
  const normal = geo.attributes.normal;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color(), tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const n = fbm(x * 0.2, z * 0.2, 11);
    c.set(0xc4b58e);                                                        // seabed
    if (y > -0.4) c.lerp(tmp.set(0x9c8a66), sstep(-0.4, 0.1, y));           // wet sand
    if (y > 0.1) c.lerp(tmp.set(0xdccba3), sstep(0.1, 0.9, y));             // dry sand
    const grass = sstep(1.5, 2.7, y + (n - 0.5) * 1.2);
    c.lerp(tmp.set(n > 0.5 ? 0x7b9552 : 0x637f45), grass);
    c.lerp(tmp.set(0x9a9a62), grass * sstep(0.5, 0.8, fbm(x * 0.05, z * 0.05, 12)) * 0.75);   // dry patches
    const slope = 1 - normal.getY(i);
    c.lerp(tmp.set(0x857e73), sstep(0.16, 0.3, slope) * sstep(1.2, 2.4, y));                  // rock on steep ground
    const r = Math.hypot(x, z);
    if (y > 0.4 && r > 11) c.lerp(tmp.set(0xcbb98c), sstep(1.5, 0.5, laneDistance(x, z)) * 0.8);   // trodden paths
    if (r < 12) c.lerp(tmp.set(0x74934b), 0.6);                                                // tended lawn
    colors.set([c.r, c.g, c.b], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.97 });
  // Detail the vertex colours cannot carry: mottling, wind ripples in the sand, clumps in
  // the grass, a wet sheen at the water's edge and light dancing on the shallow seabed.
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = { value: 0 };
    shader.vertexShader = 'varying vec3 vGround;\n' + shader.vertexShader.replace('#include <begin_vertex>',
      '#include <begin_vertex>\n  vGround = (modelMatrix * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = /* glsl */`
      uniform float uTime;
      varying vec3 vGround;
      float gHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float gNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(gHash(i), gHash(i + vec2(1, 0)), u.x), mix(gHash(i + vec2(0, 1)), gHash(i + vec2(1, 1)), u.x), u.y);
      }
      float gRelief(vec2 p, float y) {
        float sand = sin(dot(p, vec2(0.83, 0.56)) * 7.0 + gNoise(p * 0.6) * 5.0) * 0.5 + 0.5;
        float turf = gNoise(p * 3.1) * 0.6 + gNoise(p * 9.0) * 0.4;
        return mix(sand * 0.6, turf, smoothstep(1.5, 2.4, y));
      }
    ` + shader.fragmentShader
      .replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
        vec2 gp = vGround.xz;
        diffuseColor.rgb *= 0.80 + 0.20 * gNoise(gp * 0.35) + 0.16 * (gNoise(gp * 2.3) - 0.5) + 0.14 * (gNoise(gp * 11.0) - 0.5);
        float shallow = smoothstep(0.0, -0.6, vGround.y) * smoothstep(-7.0, -1.5, vGround.y);
        float ca = gNoise(gp * 0.7 + uTime * vec2(0.21, 0.13)), cb = gNoise(gp * 0.7 - uTime * vec2(0.17, 0.19) + 9.0);
        diffuseColor.rgb *= 1.0 + smoothstep(0.86, 1.0, 1.0 - abs(ca - cb)) * 0.55 * shallow;`)
      .replace('#include <roughnessmap_fragment>', /* glsl */`#include <roughnessmap_fragment>
        roughnessFactor = mix(0.32, roughnessFactor, smoothstep(-0.15, 0.45, vGround.y));`)
      .replace('#include <normal_fragment_maps>', /* glsl */`#include <normal_fragment_maps>
        {
          const float e = 0.06;
          float h0 = gRelief(gp, vGround.y);
          vec3 bump = vec3(gRelief(gp + vec2(e, 0.0), vGround.y) - h0, 0.0, gRelief(gp + vec2(0.0, e), vGround.y) - h0) / e;
          float near = 1.0 - smoothstep(60.0, 220.0, length(vViewPosition));
          normal = normalize(normal - (viewMatrix * vec4(bump, 0.0)).xyz * 0.05 * near * step(-0.2, vGround.y));
        }`);
    timed.push(shader);
  };
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // Water depth, read by the ocean shader (0 = shore, 1 = 10 m or more).
  const N = 256;
  const data = new Uint8Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const h = terrain((i / (N - 1) - 0.5) * MAP, (j / (N - 1) - 0.5) * MAP);
    data[j * N + i] = clamp(-h / 10, 0, 1) * 255;
  }
  const depthMap = new THREE.DataTexture(data, N, N, THREE.RedFormat, THREE.UnsignedByteType);
  depthMap.magFilter = depthMap.minFilter = THREE.LinearFilter;
  depthMap.needsUpdate = true;
  return depthMap;
}

const WAVES = /* glsl */`
  // direction.xy, wavelength, amplitude
  const vec4 W0 = vec4( 0.96,  0.28, 41.0, 0.34);
  const vec4 W1 = vec4( 0.70, -0.71, 24.0, 0.20);
  const vec4 W2 = vec4(-0.20,  0.98, 15.0, 0.11);
  const vec4 W3 = vec4( 0.87,  0.50,  8.5, 0.055);
  const vec4 W4 = vec4(-0.60,  0.80,  5.2, 0.03);
  vec3 wave(vec4 w, vec2 p, float t) {              // height, d/dx, d/dz
    float k = 6.2831853 / w.z;
    float phase = dot(w.xy, p) * k + t * sqrt(9.8 * k);
    return vec3(sin(phase), w.x * k * cos(phase), w.y * k * cos(phase)) * w.w;
  }
  vec3 swell(vec2 p, float t) {
    return wave(W0, p, t) + wave(W1, p, t) + wave(W2, p, t) + wave(W3, p, t) + wave(W4, p, t);
  }
  float seaDepth(sampler2D map, vec2 p) {
    vec2 uv = p / ${MAP.toFixed(1)} + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 10.0;
    return texture2D(map, uv).r * 10.0;
  }
`;

/* The same swell as the ocean shader (WAVES), for what floats: height and slopes at a point. */
const SWELL = [[0.96, 0.28, 41.0, 0.34], [0.70, -0.71, 24.0, 0.20], [-0.20, 0.98, 15.0, 0.11], [0.87, 0.50, 8.5, 0.055], [-0.60, 0.80, 5.2, 0.03]];
function swellAt(x, z, t) {
  const out = { y: 0, dx: 0, dz: 0 };
  for (const [wx, wz, length, amp] of SWELL) {
    const k = (2 * Math.PI) / length;
    const phase = (wx * x + wz * z) * k + t * Math.sqrt(9.8 * k);
    out.y += Math.sin(phase) * amp;
    out.dx += wx * k * Math.cos(phase) * amp;
    out.dz += wz * k * Math.cos(phase) * amp;
  }
  return out;
}

function buildOcean(scene, depthMap, skyCube, sunDir) {
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uDepth: { value: depthMap },
      uSky: { value: skyCube },
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(1.0, 0.78, 0.52) },
      uShallow: { value: new THREE.Color(0.09, 0.47, 0.46) },
      uDeep: { value: new THREE.Color(0.010, 0.085, 0.17) },
      uLight: { value: 1.55 },
    },
    vertexShader: /* glsl */`
      uniform float uTime;
      uniform sampler2D uDepth;
      varying vec3 vWorld;
      ${WAVES}
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        float calm = smoothstep(0.1, 4.0, seaDepth(uDepth, world.xz));
        float far = 1.0 - smoothstep(140.0, 195.0, length(world.xz));
        world.y += swell(world.xz, uTime).x * calm * far;
        vWorld = world.xyz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: /* glsl */`
      uniform float uTime, uLight;
      uniform sampler2D uDepth;
      uniform samplerCube uSky;
      uniform vec3 uSunDir, uSunColor, uShallow, uDeep;
      varying vec3 vWorld;
      ${WAVES}
      float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash21(i), hash21(i + vec2(1, 0)), u.x), mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), u.x), u.y);
      }
      vec2 ripple(vec2 p) {                         // slope of a small noise field
        const float e = 0.3;
        return vec2(vnoise(p + vec2(e, 0.0)) - vnoise(p - vec2(e, 0.0)), vnoise(p + vec2(0.0, e)) - vnoise(p - vec2(0.0, e)));
      }
      void main() {
        vec2 p = vWorld.xz;
        float depth = seaDepth(uDepth, p);
        float dist = length(cameraPosition - vWorld);
        float calm = smoothstep(0.1, 4.0, depth);
        float detail = 1.0 - smoothstep(250.0, 1400.0, dist);

        vec2 slope = swell(p, uTime).yz * calm;
        float fine = 1.0 - smoothstep(50.0, 380.0, dist);     // ripples would only shimmer far away
        slope += (ripple(p * 1.1 + uTime * vec2(0.45, 0.22)) * 0.55 + ripple(p * 2.9 - uTime * vec2(0.3, 0.5)) * 0.3) * fine;
        vec3 N = normalize(vec3(-slope.x * detail, 1.0, -slope.y * detail));
        vec3 V = normalize(cameraPosition - vWorld);

        float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
        vec3 R = reflect(-V, N);
        R.y = abs(R.y);
        vec3 reflection = textureCube(uSky, R).rgb;

        vec3 body = mix(uShallow, uDeep, 1.0 - exp(-depth * 0.30)) * uLight;
        vec3 color = mix(body, reflection, fresnel);
        color += uSunColor * pow(max(dot(R, uSunDir), 0.0), 420.0) * 9.0 * detail;

        // Foam: a soft edge on the sand, then lines of surf rolling in.
        float n = vnoise(p * 0.55 + uTime * 0.12);
        float edge = 1.0 - smoothstep(0.0, 0.45 + n * 0.35, depth);
        float surf = smoothstep(0.6, 1.0, sin(depth * 4.4 - uTime * 1.25 + n * 5.0)) * (1.0 - smoothstep(0.3, 2.4, depth));
        float foam = clamp(max(edge, surf * (0.45 + n * 0.5)), 0.0, 1.0);
        color = mix(color, vec3(1.0, 0.97, 0.92) * uLight * 1.15, foam);

        float alpha = max(mix(0.42, 1.0, smoothstep(0.0, 3.2, depth)), max(foam, fresnel));
        // Far away the sea melts into the horizon's haze.
        vec3 haze = textureCube(uSky, normalize(vec3(-V.x, 0.035, -V.z))).rgb;
        color = mix(color, haze, smoothstep(450.0, 2600.0, dist));

        gl_FragColor = vec4(color, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const near = new THREE.PlaneGeometry(400, 400, 220, 220);
  near.rotateX(-Math.PI / 2);
  const far = new THREE.RingGeometry(199, 3600, 96, 1);
  far.rotateX(-Math.PI / 2);
  for (const geo of [near, far]) {
    const mesh = new THREE.Mesh(geo, material);
    mesh.renderOrder = 1;
    scene.add(mesh);
  }
  return material;
}

/* Where the sun is for the visitor: their clock and date, at a temperate northern latitude (their
   position is not asked for). Elevation and azimuth in degrees, azimuth clockwise from north. */
function sunPosition(date, hourOverride) {
  const rad = Math.PI / 180;
  const start = new Date(date.getFullYear(), 0, 0);
  const day = Math.floor((date - start) / 86400000);
  const offset = (month) => new Date(date.getFullYear(), month, 1).getTimezoneOffset();
  const summerTime = (Math.max(offset(0), offset(6)) - date.getTimezoneOffset()) / 60;     // clocks run ahead of the sun
  const hour = hourOverride ?? date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600 - summerTime;
  const lat = 46 * rad;
  const dec = -23.44 * rad * Math.cos((2 * Math.PI * (day + 10)) / 365);
  const H = (hour - 12) * 15 * rad;
  const elevation = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(H));
  const azimuth = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(lat) - Math.tan(dec) * Math.cos(lat)) + Math.PI;
  return { elevation: elevation / rad, azimuth: azimuth / rad };
}

/* The look of the sky and of the light for a few sun elevations (degrees); in between, values are
   blended. Colours are linear. 18 degrees is the golden hour the island was first painted for. */
const SKY_KEYS = [
  { at: -14, zenith: [0.006, 0.010, 0.030], mid: [0.014, 0.024, 0.060], horizon: [0.035, 0.050, 0.100], band: [0, 0, 0], bandPower: 0,
    disc: [0, 0, 0], cloudLit: [0.085, 0.10, 0.155], cloudWarm: [0, 0, 0], cloudShadow: [0.018, 0.022, 0.042],
    stars: 1, sun: [1, 0.6, 0.35], sunPower: 0, moon: 1, hemi: [0.30, 0.40, 0.70], hemiPower: 0.16, fog: [0.030, 0.040, 0.075],
    sea: 0.10, lamps: 1, exposure: 0.62 },
  { at: -5, zenith: [0.022, 0.045, 0.150], mid: [0.080, 0.110, 0.270], horizon: [0.300, 0.250, 0.340], band: [1.25, 0.55, 0.31], bandPower: 0.8,
    disc: [0, 0, 0], cloudLit: [0.34, 0.30, 0.40], cloudWarm: [0.5, 0.2, 0.1], cloudShadow: [0.10, 0.11, 0.19],
    stars: 0.35, sun: [1, 0.55, 0.3], sunPower: 0, moon: 0.55, hemi: [0.45, 0.50, 0.80], hemiPower: 0.26, fog: [0.19, 0.19, 0.29],
    sea: 0.35, lamps: 1, exposure: 0.55 },
  { at: 4, zenith: [0.060, 0.140, 0.420], mid: [0.300, 0.380, 0.660], horizon: [0.760, 0.600, 0.540], band: [2.4, 1.3, 0.67], bandPower: 1,
    disc: [1.0, 0.60, 0.30], cloudLit: [1.7, 1.2, 0.9], cloudWarm: [3.0, 1.6, 0.8], cloudShadow: [0.45, 0.43, 0.60],
    stars: 0, sun: [1, 0.62, 0.36], sunPower: 3.6, moon: 0, hemi: [0.62, 0.68, 1.0], hemiPower: 0.42, fog: [0.66, 0.60, 0.66],
    sea: 1.1, lamps: 1, exposure: 0.46 },
  { at: 18, zenith: [0.070, 0.210, 0.620], mid: [0.240, 0.490, 0.900], horizon: [0.560, 0.740, 0.960], band: [2.3, 1.725, 1.15], bandPower: 0.75,
    disc: [1.0, 0.84, 0.62], cloudLit: [2.0, 1.92, 1.8], cloudWarm: [2.2, 1.58, 0.99], cloudShadow: [0.84, 0.93, 1.11],
    stars: 0, sun: [1, 0.73, 0.46], sunPower: 6.0, moon: 0, hemi: [0.35, 0.53, 1.0], hemiPower: 0.55, fog: [0.47, 0.60, 0.76],
    sea: 1.55, lamps: 0.5, exposure: 0.43 },
  { at: 42, zenith: [0.075, 0.230, 0.680], mid: [0.260, 0.520, 0.930], horizon: [0.620, 0.790, 0.980], band: [1.6, 1.45, 1.2], bandPower: 0.25,
    disc: [1.0, 0.95, 0.85], cloudLit: [2.15, 2.1, 2.05], cloudWarm: [0.7, 0.6, 0.5], cloudShadow: [0.92, 1.0, 1.15],
    stars: 0, sun: [1, 0.90, 0.76], sunPower: 6.4, moon: 0, hemi: [0.38, 0.56, 1.0], hemiPower: 0.65, fog: [0.52, 0.64, 0.78],
    sea: 1.6, lamps: 0.12, exposure: 0.43 },
];
function skyAt(elevation) {
  const keys = SKY_KEYS;
  if (elevation <= keys[0].at) return keys[0];
  if (elevation >= keys[keys.length - 1].at) return keys[keys.length - 1];
  let i = 0;
  while (elevation > keys[i + 1].at) i++;
  const a = keys[i], b = keys[i + 1], t = (elevation - a.at) / (b.at - a.at);
  const out = {};
  for (const key of Object.keys(a)) {
    out[key] = Array.isArray(a[key]) ? a[key].map((v, n) => v + (b[key][n] - v) * t) : a[key] + (b[key] - a[key]) * t;
  }
  return out;
}

/* The sky: deep blue overhead, pale at the horizon, a warm band and a halo under the sun,
   and two layers of drifting cloud (cumulus and high streaks) lit from the sun's side.
   Values are linear and bright; the tone mapping brings them back into range. */
function makeSkyDome(uniforms) {
  return new THREE.Mesh(new THREE.SphereGeometry(5000, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms,
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = (projectionMatrix * modelViewMatrix * vec4(position, 1.0)).xyww;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uSun, uMoon, uZenith, uMid, uHorizon, uBand, uDisc, uCloudLit, uCloudWarm, uCloudShadow;
      uniform float uTime, uStars, uMoonLight, uBandPower;
      varying vec3 vDir;
      float hash31(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
      float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash21(i), hash21(i + vec2(1, 0)), u.x), mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), u.x), u.y);
      }
      float fbm(vec2 p) {
        float sum = 0.0, amp = 0.5;
        for (int i = 0; i < 6; i++) { sum += amp * vnoise(p); p = p * 2.03 + vec2(17.0, 9.0); amp *= 0.5; }
        return sum;
      }
      void main() {
        vec3 d = normalize(vDir);
        float h = max(d.y, 0.0);
        vec3 color = mix(uHorizon, uMid, smoothstep(0.0, 0.13, h));
        color = mix(color, uZenith, smoothstep(0.08, 0.9, h)) * 1.3;
        float toward = max(dot(normalize(vec2(d.x, d.z) + 1e-5), normalize(uSun.xz)), 0.0);
        color = mix(color, uBand, pow(toward, 3.0) * (1.0 - smoothstep(0.0, 0.36, h)) * uBandPower);
        float s = max(dot(d, uSun), 0.0);
        color += uDisc * (pow(s, 24.0) * 1.4 + pow(s, 350.0) * 8.0 + smoothstep(0.9993, 0.9997, s) * 60.0);

        if (uStars > 0.0) {                                   // stars, steadier overhead than near the horizon
          vec3 g = d * 170.0;
          vec3 cell = floor(g);
          float pick = hash31(cell);
          float point = pow(max(0.0, 1.0 - length(fract(g) - 0.5) * 2.6), 5.0) * step(0.9, pick);
          float twinkle = 0.7 + 0.3 * sin(uTime * (1.5 + pick * 3.0) + pick * 60.0);
          color += vec3(0.85, 0.9, 1.0) * point * twinkle * (0.5 + 5.0 * fract(pick * 37.0)) * uStars * smoothstep(0.02, 0.3, d.y);
        }
        float m = max(dot(d, uMoon), 0.0);
        color += vec3(0.80, 0.87, 1.0) * uMoonLight * (pow(m, 60.0) * 0.10 + pow(m, 900.0) * 0.5 + smoothstep(0.99955, 0.9997, m) * 9.0);

        if (d.y > 0.0) {
          vec2 uv = d.xz / (d.y + 0.3);                       // a flat cloud deck, seen in perspective
          vec2 drift = uTime * vec2(0.010, 0.004);
          vec2 toSun = normalize(uSun.xz) * 0.16;
          float cover = fbm(uv * 1.1 + drift);
          float lit = fbm(uv * 1.1 + drift + toSun);          // thinner towards the sun = brighter edge
          float body = smoothstep(0.57, 0.76, cover + (fbm(uv * 4.4 + drift * 2.0) - 0.5) * 0.24);
          float glow = clamp(0.78 + (cover - lit) * 5.0, 0.0, 1.0);
          vec3 sunlit = uCloudLit + uCloudWarm * pow(s, 5.0) + vec3(0.5, 0.56, 0.7) * uMoonLight * pow(m, 8.0) * 0.5;
          vec3 shadow = uCloudShadow;
          vec3 cloud = mix(shadow, sunlit, glow * (1.0 - body * 0.35));
          float streaks = smoothstep(0.52, 0.86, fbm(vec2(uv.x * 0.5, uv.y * 2.4) + 31.0 + drift * 0.5)) * 0.2;
          float fade = smoothstep(0.045, 0.16, d.y);
          color = mix(color, sunlit * 0.82, streaks * fade * (1.0 - body));
          color = mix(color, cloud, body * fade * 0.95);
        }
        gl_FragColor = vec4(color, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
}

/* What is lit by hand on the island (window glass, lanterns): dimmed in full daylight. */
const lamps = [];
function lamp(target, key) {
  lamps.push({ target, key, full: target[key] });
  return target;
}

function buildHouse(scene) {
  const wood = new Boxes(), glow = new Boxes();
  const y0 = PLOT;
  const PLASTER = 0xf4ecdb, STONE = 0x958f86, TIMBER = 0x6b4a2f, SHUTTER = 0x2f7f86, TRIM = 0xfbf7ee;

  wood.add(0, y0 + 0.35, 0, 12.8, 0.7, 10.2, STONE);                 // foundation
  wood.add(0, y0 + 3.2, 0, 12, 5, 9.4, PLASTER);                     // walls
  wood.add(0, y0 + 0.9, 0, 12.1, 0.5, 9.5, 0xd9cfba);                // plinth line
  // door, step and porch
  wood.add(0, y0 + 2.15, 4.75, 1.7, 2.9, 0.16, TIMBER).add(0, y0 + 0.45, 5.6, 3, 0.5, 1.6, STONE);
  wood.add(0.55, y0 + 2.1, 4.86, 0.14, 0.14, 0.14, 0xf2c14e);
  wood.add(0, y0 + 4.1, 5.5, 4.4, 0.18, 2.2, 0x8e4a38);
  wood.add(-1.9, y0 + 2.3, 6.4, 0.2, 3.5, 0.2, TRIM).add(1.9, y0 + 2.3, 6.4, 0.2, 3.5, 0.2, TRIM);
  // windows: lit glass, frame, sill and shutters
  const windows = [[-3.7, 4.72, 0], [3.7, 4.72, 0], [-3.7, -4.72, 0], [3.7, -4.72, 0], [6.02, 0, 1], [-6.02, 0, 1]];
  for (const [wx, wz, side] of windows) {
    const sx = side ? 0.14 : 1.7, sz = side ? 1.7 : 0.14;
    glow.add(wx, y0 + 3.3, wz, sx, 1.8, sz, 0xffd9a0);
    wood.add(wx, y0 + 3.3, wz, side ? 0.2 : 0.12, 1.8, side ? 0.12 : 0.2, TRIM);       // mullion
    wood.add(wx, y0 + 3.3, wz, side ? 0.2 : 1.7, 0.12, side ? 1.7 : 0.2, TRIM);
    wood.add(wx, y0 + 2.3, wz, side ? 0.4 : 2.1, 0.16, side ? 2.1 : 0.4, TRIM);         // sill
    for (const d of [-1.25, 1.25]) {
      wood.add(wx + (side ? 0 : d), y0 + 3.3, wz + (side ? d : 0), side ? 0.12 : 0.7, 1.9, side ? 0.7 : 0.12, SHUTTER);
    }
  }
  // chimney
  wood.add(3.4, y0 + 8.4, -1.6, 1.3, 3.6, 1.3, 0xa5644c).add(3.4, y0 + 10.3, -1.6, 1.6, 0.3, 1.6, 0x7d4a38);
  // garden fence with a gate on the sea side, and a lantern by the gate
  const FENCE = 0xefe7d6;
  const post = (x, z) => wood.add(x, y0 + 0.75, z, 0.22, 1.5, 0.22, FENCE);
  for (let x = -11; x <= 11; x += 2.2) {
    post(x, -9.5);
    if (Math.abs(x) > 1.8) post(x, 10.5);
  }
  for (let z = -7.3; z <= 9; z += 2.2) { post(-11, z); post(11, z); }
  for (const yy of [0.6, 1.2]) {
    wood.add(0, y0 + yy, -9.5, 22, 0.12, 0.1, FENCE);
    wood.add(-6.6, y0 + yy, 10.5, 8.8, 0.12, 0.1, FENCE).add(6.6, y0 + yy, 10.5, 8.8, 0.12, 0.1, FENCE);
    wood.add(-11, y0 + yy, 0.5, 0.1, 0.12, 20, FENCE).add(11, y0 + yy, 0.5, 0.1, 0.12, 20, FENCE);
  }
  wood.add(2.6, y0 + 1.9, 11.2, 0.2, 3.8, 0.2, 0x3d3a42).add(2.6, y0 + 3.75, 11.2, 0.7, 0.1, 0.7, 0x3d3a42);
  glow.add(2.6, y0 + 3.4, 11.2, 0.42, 0.55, 0.42, 0xffcf8a);
  // stepping stones from the gate to the door
  for (let z = 7; z <= 10.2; z += 1.1) wood.add((hash(z, 1, 51) - 0.5) * 0.5, y0 + 0.03, z, 1.1, 0.08, 0.7, 0xb9b2a6);

  scene.add(wood.build(new THREE.MeshStandardMaterial({ map: grain(), roughness: 0.9 })));
  const glowMesh = glow.build(lamp(new THREE.MeshStandardMaterial({ roughness: 0.4, emissive: 0xffb45e, emissiveIntensity: 3.6 }), 'emissiveIntensity'));
  glowMesh.castShadow = false;
  scene.add(glowMesh);

  // Gables and the two slopes of the roof.
  const roofMat = new THREE.MeshStandardMaterial({ map: roofTiles(), roughness: 0.82 });
  const wallMat = new THREE.MeshStandardMaterial({ color: PLASTER, map: grain(), roughness: 0.9 });
  const halfSpan = 4.7, rise = 3.6;
  const gable = new THREE.Shape([new THREE.Vector2(-halfSpan, 0), new THREE.Vector2(halfSpan, 0), new THREE.Vector2(0, rise)]);
  const gableGeo = new THREE.ExtrudeGeometry(gable, { depth: 12, bevelEnabled: false });
  gableGeo.translate(0, 0, -6);
  const gableMesh = new THREE.Mesh(gableGeo, wallMat);
  gableMesh.rotation.y = Math.PI / 2;
  gableMesh.position.y = y0 + 5.7;
  gableMesh.castShadow = gableMesh.receiveShadow = true;
  scene.add(gableMesh);
  const pitch = Math.atan2(rise, halfSpan), length = Math.hypot(rise, halfSpan) + 1.1;
  for (const side of [-1, 1]) {
    const slab = new THREE.Mesh(new THREE.BoxGeometry(13.6, 0.32, length), roofMat);
    slab.position.set(0, y0 + 5.7 + rise / 2 + 0.05, side * (halfSpan / 2 + 0.28));
    slab.rotation.x = side * pitch;
    slab.castShadow = slab.receiveShadow = true;
    scene.add(slab);
  }
  const ridge = new THREE.Mesh(new THREE.BoxGeometry(13.8, 0.3, 0.5), new THREE.MeshStandardMaterial({ color: 0x8e4030, roughness: 0.8 }));
  ridge.position.set(0, y0 + 5.7 + rise + 0.22, 0);
  scene.add(ridge);

  const lantern = new THREE.PointLight(0xffb060, 70, 26, 1.9);
  lantern.position.set(2.6, y0 + 3.6, 11.2);
  scene.add(lamp(lantern, 'intensity'));
  const windowLight = new THREE.PointLight(0xffb060, 40, 22, 1.9);
  windowLight.position.set(0, y0 + 3, 7);
  scene.add(lamp(windowLight, 'intensity'));

  // Chimney smoke.
  const smoke = [];
  for (let i = 0; i < 7; i++) {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 10, 8), new THREE.MeshBasicMaterial({ color: 0xe9e1d6, transparent: true, opacity: 0, depthWrite: false }));
    mesh.userData.offset = i / 7;
    mesh.renderOrder = 2;
    scene.add(mesh);
    smoke.push(mesh);
  }
  return { smoke, chimney: new THREE.Vector3(3.4, y0 + 10.6, -1.6) };
}

function buildLighthouse(scene) {
  const group = new THREE.Group();
  const base = terrain(LIGHTHOUSE.x, LIGHTHOUSE.z);
  group.position.set(LIGHTHOUSE.x, base - 0.4, LIGHTHOUSE.z);
  const add = (geo, material, y, shadow = true) => {
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.y = y;
    mesh.castShadow = mesh.receiveShadow = shadow;
    group.add(mesh);
    return mesh;
  };
  const weathered = grain();
  weathered.repeat.set(3, 2);
  const white = new THREE.MeshStandardMaterial({ color: 0xf2eee4, map: weathered, roughness: 0.8 });
  const red = new THREE.MeshStandardMaterial({ color: 0xb8443a, map: weathered, roughness: 0.75 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3a3740, roughness: 0.6 });
  add(new THREE.CylinderGeometry(2.7, 3.1, 1.2, 24), new THREE.MeshStandardMaterial({ color: 0x8f8a82, roughness: 0.95 }), 0.6);
  add(new THREE.CylinderGeometry(1.55, 2.3, 13, 28), white, 7.7);
  add(new THREE.CylinderGeometry(1.93, 2.07, 2.4, 28), red, 6.3);
  add(new THREE.CylinderGeometry(1.67, 1.76, 2.0, 28), red, 11.2);
  add(new THREE.CylinderGeometry(2.3, 2.1, 0.3, 28), dark, 14.35);
  add(new THREE.TorusGeometry(2.25, 0.05, 6, 28).rotateX(Math.PI / 2), dark, 15.3, false);
  const lamp = add(new THREE.CylinderGeometry(1.15, 1.15, 1.9, 16), new THREE.MeshStandardMaterial({ color: 0xfff1c9, emissive: 0xffd27a, emissiveIntensity: 3.2, roughness: 0.3 }), 15.45, false);
  add(new THREE.ConeGeometry(1.6, 1.5, 16), red, 17.15);
  add(new THREE.SphereGeometry(0.22, 8, 6), dark, 18.05, false);
  add(new THREE.BoxGeometry(0.9, 1.9, 0.15), new THREE.MeshStandardMaterial({ color: 0x6b4a2f }), 2.1).position.z = 2.22;

  scene.add(group);

  const light = new THREE.PointLight(0xffd9a0, 120, 40, 1.8);
  light.position.set(LIGHTHOUSE.x, base + 15.2, LIGHTHOUSE.z);
  scene.add(light);
  return { light, lamp: light.position.clone(), lampMesh: lamp };
}

function buildPier(scene) {
  const wood = new Boxes(), glow = new Boxes();
  const PLANKS = [0xa98a66, 0x97795a, 0xb5976f, 0x8d7052];
  let start = 30;
  while (terrain(0, start) > 0.9) start += 0.5;
  const end = start + 30, deck = 1.3;
  for (let z = start - 2; z < end; z += 0.52) {
    wood.add((hash(z, 2, 61) - 0.5) * 0.08, deck, z, 3.2 + hash(z, 3, 62) * 0.15, 0.13, 0.44, PLANKS[Math.floor(hash(z, 4, 63) * 4)]);
  }
  wood.add(-1.45, deck - 0.16, (start + end) / 2 - 1, 0.2, 0.2, end - start + 2, 0x6f573f).add(1.45, deck - 0.16, (start + end) / 2 - 1, 0.2, 0.2, end - start + 2, 0x6f573f);
  const posts = [];
  for (let z = start; z <= end; z += 5) {
    for (const x of [-1.6, 1.6]) {
      const floor = Math.min(terrain(x, z), 0) - 1;
      wood.add(x, (deck + 0.5 + floor) / 2, z, 0.3, deck + 0.5 - floor, 0.3, 0x5d4a37);
    }
  }
  // platform at the end, with a rail and lanterns
  wood.add(0, deck, end + 1.8, 6.4, 0.13, 4.4, 0x9c7f5e);
  for (const x of [-3, 3]) for (const z of [end - 0.2, end + 3.8]) {
    wood.add(x, (deck + 1.4 - 9) / 2, z, 0.32, deck + 1.4 + 9, 0.32, 0x5d4a37);
  }
  wood.add(0, deck + 1.15, end + 3.8, 6.2, 0.12, 0.12, 0x7d6449).add(-3, deck + 1.15, end + 1.8, 0.12, 0.12, 4, 0x7d6449);
  for (const [x, z] of [[1.6, start + 5], [-1.6, start + 15], [1.6, start + 25], [3, end + 3.8]]) {
    wood.add(x, deck + 1.9, z, 0.16, 3.2, 0.16, 0x4a3a2c).add(x, deck + 3.55, z, 0.5, 0.08, 0.5, 0x2e2a30);
    glow.add(x, deck + 3.25, z, 0.32, 0.46, 0.32, 0xffcf8a);
    posts.push([x, deck + 3.3, z]);
  }
  scene.add(wood.build(new THREE.MeshStandardMaterial({ map: grain(), roughness: 0.92 })));
  const glowMesh = glow.build(lamp(new THREE.MeshStandardMaterial({ emissive: 0xffb45e, emissiveIntensity: 3.8 }), 'emissiveIntensity'));
  glowMesh.castShadow = false;
  scene.add(glowMesh);
  const light = new THREE.PointLight(0xffb060, 45, 20, 1.9);
  light.position.set(...posts[3]);
  scene.add(lamp(light, 'intensity'));

  // A rowing boat moored by the platform.
  const boat = new THREE.Group();
  const hull = new THREE.Mesh(new THREE.SphereGeometry(1, 18, 10, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0x2f6f7a, roughness: 0.7, side: THREE.DoubleSide }));
  hull.scale.set(1.15, 0.75, 2.7);
  hull.castShadow = true;
  boat.add(hull);
  for (const z of [-0.9, 0.7]) {
    const seat = new THREE.Mesh(new THREE.BoxGeometry(2, 0.1, 0.45), new THREE.MeshStandardMaterial({ color: 0xb5976f }));
    seat.position.set(0, -0.18, z);
    boat.add(seat);
  }
  const rim = new THREE.Mesh(new THREE.TorusGeometry(1, 0.06, 6, 28), new THREE.MeshStandardMaterial({ color: 0xf1e7d0 }));
  rim.rotation.x = Math.PI / 2;
  rim.scale.set(1.15, 2.7, 1);
  boat.add(rim);
  // The hull sits below the waterline: this unseen lid keeps the sea from being drawn inside it.
  const lid = new THREE.Mesh(new THREE.CircleGeometry(1, 28), new THREE.MeshBasicMaterial({ colorWrite: false }));
  lid.rotation.x = -Math.PI / 2;
  lid.scale.set(1.15, 2.7, 1);
  lid.position.y = -0.03;
  lid.renderOrder = 0.5;                            // after everything solid, before the water
  boat.add(lid);
  boat.position.set(5.6, 0.4, end + 0.5);
  scene.add(boat);
  return boat;
}

/* Upright cards crossed around a stem, lit as if they lay on the ground (normals up) so a
   tuft never shows a dark face. Used for grass and shrubs with a cut-out texture. */
function crossedCards(width, height, count) {
  const positions = [], uvs = [], normals = [], index = [];
  for (let k = 0; k < count; k++) {
    const a = (k / count) * Math.PI, dx = Math.cos(a) * width / 2, dz = Math.sin(a) * width / 2;
    const base = k * 4;
    positions.push(-dx, 0, -dz, dx, 0, dz, dx, height, dz, -dx, height, -dz);
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    index.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setIndex(index);
  return geo;
}
/* Cut-out foliage must also cast cut-out shadows. */
const cutoutShadow = (map) => new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map, alphaTest: 0.45 });

function buildVegetation(scene) {
  const rnd = (i, s) => hash(i, s, 71 + s);
  const taken = [];
  const free = (x, z, gap) => taken.every(([tx, tz]) => Math.hypot(tx - x, tz - z) > gap);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), col = new THREE.Color();

  // Palms: a slender leaning trunk, a crown of feathered fronds, a few dead ones hanging.
  const frondGeo = new THREE.BufferGeometry();
  const verts = [], uvs = [], index = [];
  const SEG = 10, LEN = 5.4;
  for (let i = 0; i <= SEG; i++) {
    const t = i / SEG;
    const y = t * 1.0 - t * t * 2.9, z = t * LEN, w = 0.95;
    verts.push(-w, y - 0.32, z, 0, y, z, w, y - 0.32, z);
    uvs.push(0, t, 0.5, t, 1, t);
    if (i < SEG) {
      const a = i * 3;
      index.push(a, a + 1, a + 3, a + 1, a + 4, a + 3, a + 1, a + 2, a + 4, a + 2, a + 5, a + 4);
    }
  }
  frondGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  frondGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  frondGeo.setIndex(index);
  frondGeo.computeVertexNormals();

  const palms = [];
  for (let i = 0; i < 900 && palms.length < 38; i++) {
    const a = rnd(i, 1) * Math.PI * 2, r = 15 + rnd(i, 2) * 26;
    const x = Math.sin(a) * r, z = Math.cos(a) * r, h = terrain(x, z);
    if (h < 1.1 || h > 7.5 || laneDistance(x, z) < 3 || !free(x, z, 3.2)) continue;
    if (Math.hypot(x - LIGHTHOUSE.x, z - LIGHTHOUSE.z) < 6) continue;
    taken.push([x, z]);
    palms.push({ x, z, h, lean: rnd(i, 3) * Math.PI * 2, height: 6 + rnd(i, 4) * 5, bend: 0.8 + rnd(i, 5) * 2.6 });
  }
  const FRONDS = 15;
  const frondMap = frondTexture();
  const fronds = new THREE.InstancedMesh(frondGeo,
    sway(new THREE.MeshStandardMaterial({ map: frondMap, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.7 }), 0.22),
    palms.length * FRONDS);
  fronds.customDepthMaterial = cutoutShadow(frondMap);
  const bark = canvasTexture(64, 64, (g, w, h, rr) => {
    for (let y = 0; y < h; y += 4) {
      g.fillStyle = `hsl(30, ${10 + rr() * 8}%, ${34 + rr() * 16}%)`;
      g.fillRect(0, y, w, 3);
      g.fillStyle = 'hsl(28, 14%, 20%)';
      g.fillRect(0, y + 3, w, 1);
    }
  }, [2, 9]);
  const trunkMat = new THREE.MeshStandardMaterial({ map: bark, roughness: 0.95 });
  const TINTS = [0xdfe8c8, 0xc8d8a8, 0xb5c990, 0xeef0d0];
  palms.forEach((palm, p) => {
    const dx = Math.sin(palm.lean) * palm.bend, dz = Math.cos(palm.lean) * palm.bend;
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(palm.x, palm.h - 0.4, palm.z),
      new THREE.Vector3(palm.x + dx * 0.2, palm.h + palm.height * 0.45, palm.z + dz * 0.2),
      new THREE.Vector3(palm.x + dx, palm.h + palm.height, palm.z + dz),
    ]);
    const trunk = new THREE.Mesh(new THREE.TubeGeometry(curve, 12, 0.19, 8), trunkMat);
    trunk.castShadow = trunk.receiveShadow = true;
    scene.add(trunk);
    const top = curve.getPoint(1);
    for (let k = 0; k < FRONDS; k++) {
      const dead = k >= FRONDS - 3;                              // the oldest fronds hang, brown
      const pitch = dead ? 0.95 + hash(p, k, 81) * 0.3 : -0.55 + (k / FRONDS) * 1.1 + hash(p, k, 81) * 0.3;
      e.set(pitch, (k * 2.4) + hash(p, k, 82) * 0.6, (hash(p, k, 85) - 0.5) * 0.5, 'YXZ');
      const s = (dead ? 0.7 : 0.85) + hash(p, k, 83) * 0.4;
      m.compose(top, q.setFromEuler(e), new THREE.Vector3(s, s, s));
      fronds.setMatrixAt(p * FRONDS + k, m);
      fronds.setColorAt(p * FRONDS + k, col.set(dead ? 0xb89a62 : TINTS[Math.floor(hash(p, k, 84) * TINTS.length)]));
    }
  });
  fronds.castShadow = fronds.receiveShadow = true;
  scene.add(fronds);

  // Scatter instances of one geometry over the island.
  const scatter = (count, tries, geo, material, accept, shape, shadowMap) => {
    const mesh = new THREE.InstancedMesh(geo, material, count);
    let placed = 0;
    for (let i = 0; i < tries && placed < count; i++) {
      const a = rnd(i, 6 + count) * Math.PI * 2, r = 12.6 + Math.sqrt(rnd(i, 7 + count)) * 36;
      const x = Math.sin(a) * r, z = Math.cos(a) * r, h = terrain(x, z);
      const spec = accept(x, z, h, i) && shape(i, h);
      if (!spec || (spec.gap && (laneDistance(x, z) < spec.lane || !free(x, z, spec.gap)))) continue;
      if (!spec.gap && laneDistance(x, z) < spec.lane) continue;
      if (spec.gap) taken.push([x, z]);
      e.set(spec.tilt ? rnd(i, 8) * 0.5 : 0, rnd(i, 9) * 6.28, spec.tilt ? rnd(i, 10) * 0.5 : 0);
      m.compose(new THREE.Vector3(x, h + spec.sink, z), q.setFromEuler(e), spec.scale);
      mesh.setMatrixAt(placed, m);
      mesh.setColorAt(placed, col.set(spec.color));
      placed++;
    }
    mesh.count = placed;
    mesh.receiveShadow = true;
    if (shadowMap !== false) {
      mesh.castShadow = true;
      if (shadowMap) mesh.customDepthMaterial = cutoutShadow(shadowMap);
    }
    scene.add(mesh);
  };

  // Boulders: lumpy, smooth-shaded, half buried.
  const boulder = new THREE.SphereGeometry(1, 14, 10);
  const bp = boulder.attributes.position;
  for (let i = 0; i < bp.count; i++) {
    const x = bp.getX(i), y = bp.getY(i), z = bp.getZ(i);
    const k = 0.72 + noise(x * 1.6 + y * 0.9 + 3, z * 1.6 - y * 1.1 + 7, 91) * 0.5 + noise(x * 4 + y, z * 4 - y, 92) * 0.12;
    bp.setXYZ(i, x * k, y * k * 0.8, z * k);
  }
  boulder.computeVertexNormals();
  const ROCK = [0x8c857a, 0x7b756c, 0x9a948a, 0x6f6a63];
  scatter(46, 5000, boulder, new THREE.MeshStandardMaterial({ map: grain(), roughness: 0.96 }),
    (x, z, h, i) => (h > -1.4 && h < 0.7 && noise(x * 0.09, z * 0.09, 93) > 0.62) || (h > 6.2 && rnd(i, 15) > 0.6) || Math.hypot(x - LIGHTHOUSE.x, z - LIGHTHOUSE.z) < 7,
    (i) => ({ scale: new THREE.Vector3(0.5 + rnd(i, 16) * 1.6, 0.4 + rnd(i, 17) * 1.1, 0.5 + rnd(i, 18) * 1.5), sink: -0.1, color: ROCK[Math.floor(rnd(i, 19) * 4)], gap: 1.5, lane: 2.4, tilt: true }));

  // Shrubs, then grass: thousands of small tufts, thick inland, sparse and yellow on the dunes.
  const shrubMap = shrubTexture();
  scatter(170, 6000, crossedCards(2.6, 2.1, 3),
    sway(new THREE.MeshStandardMaterial({ map: shrubMap, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.85 }), 0.05),
    (x, z, h) => h > 2.1 && h < 13,
    (i) => { const k = 0.7 + rnd(i, 11) * 1.0; return { scale: new THREE.Vector3(k, k * (0.8 + rnd(i, 12) * 0.5), k), sink: -0.12, color: [0xdfe6cf, 0xc3d1a6, 0xeef0dc, 0xb0c092][Math.floor(rnd(i, 14) * 4)], gap: 1.3, lane: 2.2 }; },
    shrubMap);
  const grassMap = grassTexture();
  scatter(9000, 50000, crossedCards(0.85, 0.6, 3),
    sway(new THREE.MeshStandardMaterial({ map: grassMap, alphaTest: 0.4, side: THREE.DoubleSide, roughness: 0.9 }), 0.09),
    (x, z, h, i) => (h > 1.9 && h < 14) || (h > 0.9 && rnd(i, 21) < 0.1),
    (i, h) => {
      const dune = h < 1.9, k = (dune ? 1.3 : 0.75) + rnd(i, 22) * 0.9;
      return { scale: new THREE.Vector3(k, k * (0.7 + rnd(i, 23) * 0.8), k), sink: -0.04, color: dune ? 0xf0e6b4 : [0xdcecb4, 0xc9dc9c, 0xeef0c0, 0xbcd490][Math.floor(rnd(i, 24) * 4)], lane: 1.3 };
    },
    false);
}

export function createWorld(canvas, labelRoot) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch (err) {
    return null;
  }
  const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(pixelRatio());
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.43;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 1, 9000);
  scene.fog = new THREE.FogExp2(0xb7cbe2, 0.0011);      // a little air between the eye and the far shore

  /* ---------- sky, sun and the light they give ---------- */
  const sunDir = new THREE.Vector3(), moonDir = new THREE.Vector3(), lightDir = new THREE.Vector3();
  const color = () => ({ value: new THREE.Color() });
  const sky = {
    uSun: { value: sunDir }, uMoon: { value: moonDir }, uTime: { value: 0 }, uStars: { value: 0 }, uMoonLight: { value: 0 }, uBandPower: { value: 0 },
    uZenith: color(), uMid: color(), uHorizon: color(), uBand: color(), uDisc: color(),
    uCloudLit: color(), uCloudWarm: color(), uCloudShadow: color(),
  };
  const dome = makeSkyDome(sky);
  scene.add(dome);
  const skyScene = new THREE.Scene();              // the sky alone, for reflections and ambient light
  skyScene.add(makeSkyDome(sky));
  const cubeTarget = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
  const cubeCamera = new THREE.CubeCamera(1, 8000, cubeTarget);
  const pmrem = new THREE.PMREMGenerator(renderer);
  let ambient = null;

  const sun = new THREE.DirectionalLight(0xffdcb4, 6.0);        // the sun by day, the moon by night
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  Object.assign(sun.shadow.camera, { left: -62, right: 62, top: 62, bottom: -62, near: 10, far: 420 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.35;
  scene.add(sun);
  const hemi = new THREE.HemisphereLight(0x9fc0ff, 0x8a6a4a, 0.55);
  scene.add(hemi);

  const depthMap = buildTerrain(scene);
  const ocean = buildOcean(scene, depthMap, cubeTarget.texture, lightDir);
  const house = buildHouse(scene);
  const lighthouse = buildLighthouse(scene);
  const boat = buildPier(scene);
  buildVegetation(scene);

  /* Day and night follow the visitor's clock (?hour=21.5 forces an hour, to have a look). */
  const forcedHour = new URLSearchParams(location.search).get('hour');
  const direction = (out, elevation, azimuth) => out.setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - elevation), THREE.MathUtils.degToRad(azimuth));
  let lampLevel = 1;
  function setDaylight() {
    const { elevation, azimuth } = sunPosition(new Date(), forcedHour === null || forcedHour === '' ? undefined : Number(forcedHour));
    const look = skyAt(elevation);
    const turn = azimuth + 40;                                   // the evening sun sets beyond the pier
    direction(sunDir, elevation, turn);
    direction(moonDir, clamp(-elevation * 0.8, 24, 58), turn + 165);
    const night = elevation < -1.5;
    // The lit side never grazes the ground: shadows would stretch across the whole island.
    direction(lightDir, night ? clamp(-elevation * 0.8, 24, 58) : Math.max(elevation, 7), night ? turn + 165 : turn);
    sun.position.copy(lightDir).multiplyScalar(160);
    if (night) {
      sun.color.setRGB(0.62, 0.74, 1.0);
      sun.intensity = 1.5 * look.moon * sstep(-1.5, -7, elevation);
    } else {
      sun.color.setRGB(...look.sun);
      sun.intensity = look.sunPower * sstep(-1.5, 3, elevation);
    }
    hemi.color.setRGB(...look.hemi);
    hemi.intensity = look.hemiPower;
    scene.fog.color.setRGB(...look.fog);
    renderer.toneMappingExposure = look.exposure;
    for (const [name, key] of [['uZenith', 'zenith'], ['uMid', 'mid'], ['uHorizon', 'horizon'], ['uBand', 'band'], ['uDisc', 'disc'],
      ['uCloudLit', 'cloudLit'], ['uCloudWarm', 'cloudWarm'], ['uCloudShadow', 'cloudShadow']]) sky[name].value.setRGB(...look[key]);
    sky.uStars.value = look.stars;
    sky.uBandPower.value = look.bandPower;
    sky.uMoonLight.value = look.moon;
    ocean.uniforms.uLight.value = look.sea;
    ocean.uniforms.uSunColor.value.copy(sun.color).multiplyScalar(night ? 0.14 * look.moon : sun.intensity / 6);
    lampLevel = look.lamps;
    house.smoke.forEach((puff) => puff.material.color.set(0xe9e1d6).multiplyScalar(clamp(look.sea / 1.55, 0.14, 1)));
    for (const l of lamps) l.target[l.key] = l.full * look.lamps;

    // Reflections and ambient light are taken from the sky as it is now.
    cubeCamera.update(renderer, skyScene);
    const next = pmrem.fromScene(skyScene, 0, 1, 8000);
    scene.environment = next.texture;
    if (ambient) ambient.dispose();
    ambient = next;
  }
  setDaylight();
  setInterval(setDaylight, 30000);

  // Where each path meets the sea: creatures surface there.
  const landings = LANES.map((a) => {
    let r = 70;
    while (r > 20 && terrain(Math.sin(a) * r, Math.cos(a) * r) < -1.5) r -= 0.5;
    return { x: Math.sin(a) * r, z: Math.cos(a) * r, lx: Math.cos(a), lz: -Math.sin(a) };
  });

  /* ---------- post-processing: a touch of bloom on the lights and the sun's glitter ---------- */
  let composer = null;
  let grade = null;
  try {
    composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.16, 0.5, 5.0);
    const bloomSize = bloom.setSize.bind(bloom);
    bloom.setSize = (w, h) => bloomSize(Math.ceil(w / 2), Math.ceil(h / 2));   // a glow is a blur: half the pixels, same picture
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
    grade = new ShaderPass({
      uniforms: { tDiffuse: { value: null }, uTime: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */`
        uniform sampler2D tDiffuse;
        uniform float uTime;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tDiffuse, vUv).rgb;
          c = mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, 0.88);          // a little less saturated
          c = (c - 0.5) * 1.06 + 0.5;                                            // a little more contrast
          c *= vec3(1.02, 1.0, 0.975);                                           // warm bias
          vec2 q = vUv - 0.5;
          c *= 1.0 - dot(q, q) * 0.5;                                            // vignette
          c += (fract(sin(dot(vUv * 1400.0 + uTime, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * 0.022;   // grain
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    composer.addPass(grade);
  } catch (err) {
    composer = null;                               // plain rendering still looks right
  }

  /* ---------- camera: slow orbit, drag to turn, wheel to zoom ---------- */
  const view = { theta: 0.62, phi: 1.33, radius: 142, idle: 10, auto: true };
  const target = new THREE.Vector3(2, 4, 2);
  function placeCamera() {
    camera.position.set(
      target.x + view.radius * Math.sin(view.phi) * Math.sin(view.theta),
      target.y + view.radius * Math.cos(view.phi),
      target.z + view.radius * Math.sin(view.phi) * Math.cos(view.theta));
    camera.lookAt(target);
  }
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointerup', () => { drag = null; });
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    view.radius = clamp(view.radius * (1 + Math.sign(e.deltaY) * 0.08), 40, 300);
    view.idle = 0;
  }, { passive: false });

  /* ---------- creatures ---------- */
  const monsters = [];
  const floats = [];
  const bolts = [];
  const boltGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const feet = new THREE.Vector3(), top = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);
  let hovered = null;
  let onHover = () => {};
  let size = { w: 1, h: 1 };

  function makeLabel(text, color, className) {
    const el = document.createElement('div');
    el.className = className;
    el.textContent = text;
    el.style.color = color;
    labelRoot.append(el);
    return el;
  }

  function spawn(ev, cat) {
    if (monsters.length >= MAX_MONSTERS) return false;
    const landing = landings[Math.floor(Math.random() * landings.length)];
    const side = (Math.random() - 0.5) * (3 + Math.min(monsters.length, 600) * 0.03);   // a crowd spreads along the shore
    const model = buildModel(cat.model);
    const monster = {
      ev, cat, model,
      x: landing.x + landing.lx * side, z: landing.z + landing.lz * side,
      age: Math.random() * 10, life: 0, speed: cat.speed * 1.35 * (0.85 + Math.random() * 0.3),
      state: 'walk',
      label: null,                                   // made the first time there is room to show it
    };
    model.group.scale.setScalar(0.01);
    monsters.push(monster);
    return true;
  }

  function strike(to) {
    lighthouse.light.userData.flash = 1;
    if (bolts.length >= 24) return;                  // under a real assault, not every hit gets its own beam
    const from = lighthouse.lamp;
    const dir = new THREE.Vector3().subVectors(to, from);
    const mesh = new THREE.Mesh(boltGeo, new THREE.MeshBasicMaterial({ color: 0xfff0c2, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false }));
    mesh.position.copy(from).addScaledVector(dir, 0.5);
    mesh.scale.set(0.16, dir.length(), 0.16);
    mesh.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
    mesh.renderOrder = 3;
    scene.add(mesh);
    bolts.push({ mesh, life: 0.28 });
    lighthouse.light.userData.flash = 1;
  }

  function bury(monster) {
    if (floats.length < 24) {
      const pos = new THREE.Vector3(monster.x, monster.model.group.position.y + 2.4, monster.z);
      floats.push({ el: makeLabel(monster.ev.label, monster.cat.color, 'tag gone'), pos, life: 2.4 });
    }
    if (monster.label) monster.label.remove();
  }

  const projected = new THREE.Vector3();
  let shown = [];                     // screen boxes of the labels already placed this frame
  function place(el, pos, opacity = 1, always = false) {
    projected.copy(pos).project(camera);
    let visible = projected.z < 1 && Math.abs(projected.x) < 1.1 && Math.abs(projected.y) < 1.1;
    if (visible && !always) {
      // Labels never overlap: where creatures crowd together, only some are named.
      const x = (projected.x * 0.5 + 0.5) * size.w, y = (-projected.y * 0.5 + 0.5) * size.h;
      const half = Math.min(190, el.textContent.length * 6.9 + 18) / 2;
      visible = shown.every((b) => Math.abs(b.x - x) > b.half + half + 4 || Math.abs(b.y - y) > 22);
      if (visible) shown.push({ x, y, half });
    }
    const alpha = visible ? opacity : 0;
    if (el._alpha !== alpha) el.style.opacity = el._alpha = alpha;       // most labels of a crowd stay hidden: leave them alone
    if (visible) {
      el.style.transform = `translate(-50%, -100%) translate(${(projected.x * 0.5 + 0.5) * size.w}px, ${(-projected.y * 0.5 + 0.5) * size.h}px)`;
    }
  }

  /* A creature's label only exists once it has had room to be shown: a crowd of a thousand
     must not mean a thousand DOM nodes. */
  function tag(m, pos, opacity, always) {
    projected.copy(pos).project(camera);
    let visible = projected.z < 1 && Math.abs(projected.x) < 1.1 && Math.abs(projected.y) < 1.1;
    const x = (projected.x * 0.5 + 0.5) * size.w, y = (-projected.y * 0.5 + 0.5) * size.h;
    if (visible && !always) {
      const half = Math.min(190, m.ev.label.length * 6.9 + 18) / 2;
      visible = shown.every((b) => Math.abs(b.x - x) > b.half + half + 4 || Math.abs(b.y - y) > 22);
      if (visible) shown.push({ x, y, half });
    }
    if (!visible) {
      if (m.label && m.label._alpha !== 0) m.label.style.opacity = m.label._alpha = 0;
      return;
    }
    if (!m.label) m.label = makeLabel(m.ev.label, m.cat.color, 'tag');
    if (m.label._alpha !== opacity) m.label.style.opacity = m.label._alpha = opacity;
    m.label.style.transform = `translate(-50%, -100%) translate(${x}px, ${y}px)`;
    const hot = m === hovered;
    if (m.label._hot !== hot) m.label.classList.toggle('hot', m.label._hot = hot);
  }

  const horde = createHorde(scene, MAX_MONSTERS);
  const anchor = new THREE.Vector3();
  function update(dt, now) {
    shown = [];
    for (let i = monsters.length - 1; i >= 0; i--) {
      const m = monsters[i];
      const { group } = m.model;
      m.age += dt;
      m.life += dt;
      const dist = Math.hypot(m.x, m.z);
      const ground = Math.max(terrain(m.x, m.z), -1.1);       // they wade, they do not dive
      if (m.state === 'walk' && dist < ARRIVAL) {
        m.state = 'struck';
        m.timer = 0.22;
        strike(new THREE.Vector3(m.x, ground + m.model.height * MONSTER_SCALE * 0.6, m.z));
      } else if (m.state === 'walk') {
        m.x -= (m.x / dist) * m.speed * dt;
        m.z -= (m.z / dist) * m.speed * dt;
      } else {
        m.timer -= dt;
        if (m.timer <= 0 && m.state === 'struck') {
          m.state = 'fall';                                    // it goes down on its back...
          m.timer = 0.7;
        } else if (m.timer <= 0 && m.state === 'fall') {
          m.state = 'sink';                                    // ...and the island takes it
          m.timer = 1.6;
        } else if (m.timer <= 0) {
          bury(m);
          monsters.splice(i, 1);
          if (hovered === m) { hovered = null; onHover(null); }
          continue;
        }
      }
      const down = m.state === 'fall' ? 1 - m.timer / 0.7 : m.state === 'sink' ? 1 : 0;
      const sunk = m.state === 'sink' ? 1 - m.timer / 1.6 : 0;
      m.model.time = m.age;
      m.model.stride = m.state === 'walk' ? Math.min(1.6, m.speed / 3.2) : m.state === 'struck' ? 0.2 : 0;
      group.position.set(m.x, ground + down * 0.12 - sunk * sunk * 1.1, m.z);
      group.rotation.set(-down * down * 1.5, Math.atan2(-m.x, -m.z), 0);
      const grow = Math.min(1, m.life / 0.5);
      group.scale.setScalar(MONSTER_SCALE * (m === hovered ? 1.18 : 1) * grow * grow * (3 - 2 * grow));
      if (down) { if (m.label && m.label._alpha !== 0) m.label.style.opacity = m.label._alpha = 0; }
      else tag(m, anchor.set(m.x, ground + m.model.height * MONSTER_SCALE + 0.9, m.z), m === hovered ? 1 : 0.92, m === hovered);
    }
    horde.update(monsters, camera);

    for (let i = bolts.length - 1; i >= 0; i--) {
      const b = bolts[i];
      b.life -= dt;
      b.mesh.material.opacity = clamp(b.life / 0.28, 0, 1);
      if (b.life <= 0) { scene.remove(b.mesh); b.mesh.material.dispose(); bolts.splice(i, 1); }
    }
    for (let i = floats.length - 1; i >= 0; i--) {
      const f = floats[i];
      f.life -= dt;
      f.pos.y += dt * 2.2;
      place(f.el, f.pos, clamp(f.life, 0, 1), true);
      if (f.life <= 0) { f.el.remove(); floats.splice(i, 1); }
    }

    // Scenery.
    ocean.uniforms.uTime.value = now;
    const flash = lighthouse.light.userData.flash = Math.max(0, (lighthouse.light.userData.flash || 0) - dt * 4);
    lighthouse.light.intensity = 120 * lampLevel + flash * 500;
    lighthouse.lampMesh.material.emissiveIntensity = 3.2 * (0.35 + 0.65 * lampLevel) + flash * 6;
    // The boat rides the same swell as the sea, freeboard above it.
    const rise = swellAt(boat.position.x, boat.position.z, now);
    boat.position.y = 0.42 + rise.y;
    boat.rotation.z = -Math.atan(rise.dx) * 0.8;
    boat.rotation.x = Math.atan(rise.dz) * 0.8;
    house.smoke.forEach((puff) => {
      const t = (now * 0.11 + puff.userData.offset) % 1;
      puff.position.set(house.chimney.x + t * 3.2 + Math.sin(now + t * 9) * 0.25, house.chimney.y + t * 6.5, house.chimney.z + t * 1.2);
      puff.scale.setScalar(0.35 + t * 1.5);
      puff.material.opacity = Math.sin(Math.PI * t) * 0.3;
    });
    dome.position.copy(camera.position);
    dome.material.uniforms.uTime.value = now;
    if (grade) grade.uniforms.uTime.value = now % 10;
    for (const shader of timed) shader.uniforms.uTime.value = now;

    view.idle += dt;
    if (view.auto && !drag && view.idle > 3) view.theta += dt * 0.03;
    placeCamera();
  }

  /* ---------- hover ---------- */
  canvas.addEventListener('pointermove', (e) => {
    const box = canvas.getBoundingClientRect();
    if (drag) {
      view.theta -= (e.clientX - drag.x) * 0.006;
      view.phi = clamp(view.phi - (e.clientY - drag.y) * 0.004, 0.5, 1.46);
      drag = { x: e.clientX, y: e.clientY };
      view.idle = 0;
      return;
    }
    pointer.set(((e.clientX - box.left) / box.width) * 2 - 1, -((e.clientY - box.top) / box.height) * 2 + 1);
    // Each creature is picked as an upright segment: no raycast against skinned meshes, however many there are.
    raycaster.setFromCamera(pointer, camera);
    let found = null, best = Infinity;
    for (const m of monsters) {
      const group = m.model.group;
      feet.copy(group.position);
      top.copy(feet).y += m.model.height * MONSTER_SCALE;
      if (raycaster.ray.distanceSqToSegment(feet, top) > 0.8) continue;
      const depth = feet.distanceToSquared(camera.position);
      if (depth < best) { best = depth; found = m; }
    }
    hovered = found;
    canvas.style.cursor = found ? 'pointer' : '';
    onHover(found, e.clientX - box.left, e.clientY - box.top);
  });
  canvas.addEventListener('pointerleave', () => { hovered = null; onHover(null); });

  /* ---------- sizing and the main loop ---------- */
  function resize() {
    const box = canvas.parentElement.getBoundingClientRect();
    size = { w: Math.max(1, box.width), h: Math.max(1, box.height) };
    renderer.setPixelRatio(pixelRatio());
    renderer.setSize(size.w, size.h, false);
    if (composer) {
      composer.setPixelRatio(pixelRatio());
      composer.setSize(size.w, size.h);
    }
    camera.aspect = size.w / size.h;
    camera.fov = size.w < size.h ? 50 : 32;         // narrow screens look from further away
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(canvas.parentElement);
  resize();

  /* Portraits of the creatures for the bestiary, rendered once with the main renderer. */
  function portraits(names) {
    const out = {};
    const studio = new THREE.Scene();
    studio.add(new THREE.HemisphereLight(0xffffff, 0x8a7a99, 4.2));
    const key = new THREE.DirectionalLight(0xffe2b8, 6);
    key.position.set(3, 5, 6);
    studio.add(key);
    const lens = new THREE.PerspectiveCamera(30, 1, 0.1, 50);
    renderer.setPixelRatio(1);
    renderer.setSize(144, 144, false);
    for (const name of names) {
      const model = buildStatue(name);
      animate(model, 0.35, 1);
      model.group.rotation.y = 0.55;
      studio.add(model.group);
      const bounds = new THREE.Box3().setFromObject(model.group);
      const centre = bounds.getCenter(new THREE.Vector3());
      const extent = bounds.getSize(new THREE.Vector3());
      let span = Math.max(extent.x, extent.y, extent.z);
      if (extent.y > 1.4) {                                    // standing: a bust, not a matchstick
        span = 1.15;
        centre.y = bounds.max.y - 0.5;
      }
      lens.position.set(centre.x, centre.y + span * 0.25, centre.z + span * 2.5);
      lens.lookAt(centre);
      renderer.render(studio, lens);
      out[name] = canvas.toDataURL('image/png');
      studio.remove(model.group);
    }
    resize();
    return out;
  }

  let last = performance.now();
  function frame(nowMs) {
    const dt = Math.min(0.05, (nowMs - last) / 1000);
    last = nowMs;
    update(dt, nowMs / 1000);
    if (composer) composer.render(dt); else renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  placeCamera();
  requestAnimationFrame(frame);

  return {
    spawn,
    portraits,
    get count() { return monsters.length; },
    get autoRotate() { return view.auto; },
    set autoRotate(on) { view.auto = Boolean(on); },
    set onHover(fn) { onHover = fn; },
  };
}
