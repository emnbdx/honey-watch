/* The horde: twelve kinds of zombies, one per kind of attack.
   All share one human body (real proportions, knees and elbows, a face, torn and stained clothes);
   each kind differs by its build, its clothes, what it carries and how it moves.
   Bodies are modelled in metres and scaled by K; a model stands on y = 0 and faces +Z.

   A horde of a thousand has to stay cheap. Each kind is modelled once, then baked into a single
   geometry where every vertex follows one bone, with one material and one texture atlas for all.
   createHorde() draws every zombie of a kind in one instanced call: the bones of all of them are
   posed on the CPU, written to a float texture, and the vertex shader reads its own row.
   buildModel() is the light handle of one zombie in the horde ({ group, height, colors, ... });
   buildStatue() is a standalone skinned mesh of a kind, for portraits. */
import * as THREE from './vendor/three.module.min.js';

const K = 1.12;                      // metres to world units: a 1.78 m body stands 2 units tall
const geometries = new Map();
const materials = new Map();

/* ---------- small helpers ---------- */
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const shade = (color, k) => new THREE.Color(color).multiplyScalar(k).getHex();
const catmull = (a, b, c, d, t) =>
  0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t);

/* One atlas for the whole horde: TILE px tiles, COLS across. A material is a colour and a tile. */
const TILE = 256, COLS = 4, ROWS = 2, PAD = 0.03;
const tiles = [];                    // painters, in atlas order
function tile(key, paint) {
  let index = tiles.findIndex((t) => t.key === key);
  if (index < 0) index = tiles.push({ key, paint }) - 1;
  return index;
}
let atlasMaterial = null;
function material() {
  if (atlasMaterial) return atlasMaterial;
  const canvas = document.createElement('canvas');
  canvas.width = TILE * COLS;
  canvas.height = TILE * ROWS;
  const g = canvas.getContext('2d');
  tiles.forEach(({ paint }, i) => {
    const one = document.createElement('canvas');
    one.width = one.height = TILE;
    paint(one.getContext('2d'), TILE);
    g.drawImage(one, (i % COLS) * TILE, Math.floor(i / COLS) * TILE);
  });
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  atlasMaterial = new THREE.MeshStandardMaterial({
    map, vertexColors: true, roughness: 0.88, alphaTest: 0.5, side: THREE.DoubleSide,
  });
  return atlasMaterial;
}
function blotch(g, x, y, r, rgb, alpha) {
  const grad = g.createRadialGradient(x, y, 0, x, y, r);
  grad.addColorStop(0, `rgba(${rgb},${alpha})`);
  grad.addColorStop(0.6, `rgba(${rgb},${alpha * 0.6})`);
  grad.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = grad;
  g.fillRect(x - r, y - r, 2 * r, 2 * r);
}
function speckle(g, s, rand, amount) {
  const img = g.getImageData(0, 0, s, s);
  for (let i = 0; i < img.data.length; i += 4) {
    const k = 1 - rand() * amount;
    img.data[i] *= k; img.data[i + 1] *= k; img.data[i + 2] *= k;
  }
  g.putImageData(img, 0, 0);
}

/* Dead skin: pallid, mottled, bruised, veined. Multiplied by the skin colour of each kind. */
const skinTexture = () => tile('skin', (g, s) => {
  const rand = seeded(11);
  g.fillStyle = '#e9e6dc';
  g.fillRect(0, 0, s, s);
  for (let i = 0; i < 70; i++) blotch(g, rand() * s, rand() * s, 10 + rand() * 30, '70,78,66', 0.10 + rand() * 0.14);
  for (let i = 0; i < 14; i++) blotch(g, rand() * s, rand() * s, 8 + rand() * 18, '62,40,70', 0.16 + rand() * 0.16);   // bruises
  for (let i = 0; i < 7; i++) blotch(g, rand() * s, rand() * s, 4 + rand() * 9, '58,10,12', 0.6);                       // sores
  g.lineWidth = 1;
  for (let i = 0; i < 16; i++) {                                                                                         // veins
    g.strokeStyle = `rgba(48,58,84,${0.18 + rand() * 0.2})`;
    let x = rand() * s, y = rand() * s;
    g.beginPath();
    g.moveTo(x, y);
    for (let k = 0; k < 7; k++) { x += (rand() - 0.5) * 30; y += 8 + rand() * 18; g.lineTo(x, y); }
    g.stroke();
  }
  speckle(g, s, rand, 0.14);
});

/* Worn cloth: weave, grime rising from the hem, stains and blood, a few holes.
   `ragged` tears the hem (the top of the canvas, v = 1); `stripes` paints a sailor jersey. */
function clothTexture({ ragged = false, bloody = false, stripes = false } = {}) {
  return tile(`cloth|${ragged}|${bloody}|${stripes}`, (g, s) => {
    const rand = seeded(23 + (ragged ? 1 : 0) + (bloody ? 2 : 0) + (stripes ? 4 : 0));
    g.fillStyle = '#f2efe8';
    g.fillRect(0, 0, s, s);
    if (stripes) {
      g.fillStyle = '#39486a';
      for (let y = 6; y < s; y += 30) g.fillRect(0, y, s, 13);
    }
    const grime = g.createLinearGradient(0, 0, 0, s);          // dirtier towards the hem
    grime.addColorStop(0, 'rgba(52,44,34,0.5)');
    grime.addColorStop(0.45, 'rgba(52,44,34,0.14)');
    grime.addColorStop(1, 'rgba(52,44,34,0.05)');
    g.fillStyle = grime;
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < 26; i++) blotch(g, rand() * s, rand() * s, 10 + rand() * 34, '58,48,36', 0.12 + rand() * 0.2);
    blotch(g, s * 0.43, s * 0.66, 30, '52,8,10', 0.85);        // the bite that did it, on the chest
    blotch(g, s * 0.45, s * 0.52, 16, '52,8,10', 0.7);
    for (let i = 0; i < (bloody ? 22 : 5); i++) {
      const x = rand() * s, y = rand() * s, r = 8 + rand() * (bloody ? 40 : 20);
      blotch(g, x, y, r, '52,8,10', 0.8);
      for (let k = 0; k < 3; k++) {                             // runs
        g.fillStyle = 'rgba(52,8,10,0.6)';
        g.fillRect(x + (rand() - 0.5) * r, y - r * (0.5 + rand()), 2 + rand() * 2, r * (0.6 + rand()));
      }
    }
    g.strokeStyle = 'rgba(30,26,22,0.16)';                      // folds
    for (let i = 0; i < 14; i++) {
      g.lineWidth = 2 + rand() * 5;
      const x = rand() * s;
      g.beginPath();
      g.moveTo(x, 0);
      g.bezierCurveTo(x + (rand() - 0.5) * 50, s * 0.3, x + (rand() - 0.5) * 50, s * 0.7, x + (rand() - 0.5) * 30, s);
      g.stroke();
    }
    speckle(g, s, rand, 0.2);
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = '#000';
    for (let i = 0; i < 3; i++) {                               // holes
      g.beginPath();
      g.ellipse(rand() * s, s * (0.25 + rand() * 0.6), 3 + rand() * 7, 4 + rand() * 10, rand() * 3, 0, 7);
      g.fill();
    }
    if (ragged) {
      g.beginPath();
      g.moveTo(0, 0);
      let x = 0;
      while (x < s) {
        const w = 5 + rand() * 16;
        g.lineTo(x + w * 0.5, rand() < 0.22 ? 20 + rand() * 52 : 4 + rand() * 20);
        x += w;
        g.lineTo(x, rand() * 7);
      }
      g.lineTo(s, 0);
      g.closePath();
      g.fill();
    }
    g.globalCompositeOperation = 'source-over';
  });
}
const woodTexture = () => tile('wood', (g, s) => {
  const rand = seeded(5);
  g.fillStyle = '#b9a58a';
  g.fillRect(0, 0, s, s);
  for (let y = 0; y < s; y += 3) {
    g.fillStyle = `rgba(60,42,26,${rand() * 0.25})`;
    g.fillRect(0, y, s, 1 + rand() * 3);
  }
  g.fillStyle = 'rgba(30,20,12,0.75)';
  for (let y = 0; y < s; y += 64) g.fillRect(0, y, s, 3);       // gaps between planks
  speckle(g, s, rand, 0.2);
});

const whiteTile = () => tile('white', (g, s) => { g.fillStyle = '#fff'; g.fillRect(0, 0, s, s); });
function cached(key, make) {
  if (!materials.has(key)) materials.set(key, make());
  return materials.get(key);
}
/* The textures darken what they cover: lift the base colour so the figures still read from afar. */
const lift = (color, k) => new THREE.Color(color).multiplyScalar(k);
const skinMat = (color) => cached(`skin|${color}`, () => ({ color: lift(color, 1.15), tile: skinTexture() }));
const clothMat = (color, opts = {}) => cached(`cloth|${color}|${JSON.stringify(opts)}`, () => ({ color: lift(color, 1.35), tile: clothTexture(opts) }));
const plain = (color, { wood = false } = {}) => cached(`plain|${color}|${wood}`, () => ({ color: new THREE.Color(color), tile: wood ? woodTexture() : whiteTile() }));

/* A smooth skin stretched over elliptical cross-sections [y, rx, rz, oz, ox], interpolated with
   Catmull-Rom. u runs around (seam at the back), v along. caps = [start, end]. */
let LOW = false;                     // true while baking the far-away version of a kind
function loft(sections, { around = 10, sub = 2, caps = [true, true], flipV = false } = {}) {
  if (LOW) { around = Math.max(5, Math.round(around * 0.55)); sub = 1; }
  const key = JSON.stringify([sections, around, sub, caps, flipV]);
  if (geometries.has(key)) return geometries.get(key);
  const at = (i) => sections[Math.max(0, Math.min(sections.length - 1, i))];
  const rings = [];
  for (let i = 0; i < sections.length - 1; i++) {
    const steps = i === sections.length - 2 ? sub + 1 : sub;
    for (let s = 0; s < steps; s++) {
      rings.push([0, 1, 2, 3, 4].map((k) =>
        catmull(at(i - 1)[k] || 0, at(i)[k] || 0, at(i + 1)[k] || 0, at(i + 2)[k] || 0, s / sub)));
    }
  }
  const pos = [], uv = [], index = [];
  rings.forEach(([y, rx, rz, oz, ox], j) => {
    const v = j / (rings.length - 1);
    for (let i = 0; i <= around; i++) {
      const a = (i / around) * Math.PI * 2;
      pos.push(ox + Math.max(rx, 0.002) * Math.sin(a), y, oz - Math.max(rz, 0.002) * Math.cos(a));
      uv.push(i / around, flipV ? 1 - v : v);
    }
  });
  const up = sections[sections.length - 1][0] > sections[0][0];
  const tri = (a, b, c) => (up ? index.push(a, b, c) : index.push(a, c, b));
  const row = around + 1;
  for (let j = 0; j < rings.length - 1; j++) {
    for (let i = 0; i < around; i++) {
      const a = j * row + i, b = a + row;
      tri(a, b, a + 1);
      tri(a + 1, b, b + 1);
    }
  }
  [0, rings.length - 1].forEach((j, end) => {
    if (!caps[end]) return;
    const [y, , , oz, ox] = rings[j];
    const centre = pos.length / 3;
    pos.push(ox, y, oz);
    uv.push(0.5, flipV ? 1 - end : end);
    for (let i = 0; i < around; i++) {
      if (end) tri(j * row + i, centre, j * row + i + 1); else tri(j * row + i, j * row + i + 1, centre);
    }
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(index);
  geo.computeVertexNormals();
  const n = geo.attributes.normal;                              // weld the seam's shading
  for (let j = 0; j < rings.length; j++) {
    const a = j * row, b = a + around;
    const v = new THREE.Vector3(n.getX(a) + n.getX(b), n.getY(a) + n.getY(b), n.getZ(a) + n.getZ(b)).normalize();
    n.setXYZ(a, v.x, v.y, v.z);
    n.setXYZ(b, v.x, v.y, v.z);
  }
  geometries.set(key, geo);
  return geo;
}

function geometry(key, make) {
  if (!geometries.has(key)) geometries.set(key, make());
  return geometries.get(key);
}
function part(parent, geo, mat, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geo);                  // never drawn: only a transform, until baked
  m.userData.mat = mat;
  m.position.set(x, y, z);
  parent.add(m);
  return m;
}
function ball(parent, mat, x, y, z, sx, sy = sx, sz = sx) {
  const m = part(parent, geometry(LOW ? 'ball-low' : 'ball', () => (LOW ? new THREE.SphereGeometry(1, 6, 4) : new THREE.SphereGeometry(1, 10, 7))), mat, x, y, z);
  m.scale.set(sx, sy, sz);
  return m;
}
function box(parent, mat, x, y, z, w, h, d) {
  const m = part(parent, geometry('box', () => new THREE.BoxGeometry(1, 1, 1)), mat, x, y, z);
  m.scale.set(w, h, d);
  return m;
}
function joint(parent, x, y, z) {
  const pivot = new THREE.Group();
  pivot.position.set(x, y, z);
  parent.add(pivot);
  return pivot;
}

/* Every tile has to be known before the atlas is painted (COLS x ROWS at most). */
whiteTile(); skinTexture(); woodTexture();
for (const opts of [{}, { ragged: true }, { ragged: true, bloody: true }, { ragged: true, stripes: true }]) clothTexture(opts);

const BLOOD = 0x3c0b0e;

/* The common body. Options:
   skin, shirt, pants, shoes, eyes   colours
   size, bulk, belly                 height factor, width factor, extra paunch (metres)
   hunch, tilt                       forward lean of the torso and sideways lean of the head (radians)
   arms                              'forward' | 'down' | 'up'
   sleeves                           'short' | 'long'
   hair (colour or null), oneArm, oneEye, bareChest, bloody, stripes */
function zombie(o) {
  const skin = o.skin ?? 0x9a9c86, shirt = o.shirt ?? 0x6f7d8c, pants = o.pants ?? 0x565a66;
  const b = o.bulk ?? 1, belly = o.belly ?? 0, size = o.size ?? 1;
  const flesh = skinMat(skin), dead = skinMat(shade(skin, 0.72));
  const cloth = { bloody: !!o.bloody, stripes: !!o.stripes };
  const top = o.bareChest ? flesh : clothMat(shirt, { ...cloth, ragged: true });
  const sleeveMat = clothMat(shirt, { ...cloth, ragged: true });
  const legMat = clothMat(pants, {}), hemMat = clothMat(pants, { ragged: true });
  const shoeMat = plain(o.shoes ?? 0x25211d);

  const group = new THREE.Group();
  const rig = new THREE.Group();
  rig.scale.setScalar(K * size);
  group.add(rig);

  /* pelvis and legs */
  part(rig, loft([[0.80, 0.07 * b, 0.07 * b], [0.88, 0.158 * b, 0.112 * b], [0.99, 0.158 * b, 0.11 * b + belly * 0.5, belly * 0.4], [1.09, 0.148 * b, 0.1 * b + belly * 0.6, belly * 0.5]]), legMat);
  const knees = [];
  const legs = [-1, 1].map((side) => {
    const leg = joint(rig, side * 0.09 * b, 0.93, 0);
    part(leg, loft([[0.05, 0.08 * b, 0.088 * b], [-0.10, 0.086 * b, 0.092 * b], [-0.30, 0.068 * b, 0.072 * b], [-0.44, 0.058 * b, 0.06 * b]]), legMat);
    const knee = joint(leg, 0, -0.43, 0);
    part(knee, loft([[0.03, 0.056 * b, 0.058 * b], [-0.10, 0.058 * b, 0.064 * b, -0.006], [-0.26, 0.05 * b, 0.052 * b], [-0.38, 0.05 * b, 0.052 * b]], { caps: [true, false] }), hemMat);
    part(knee, loft([[-0.24, 0.036, 0.04], [-0.43, 0.031, 0.035]]), dead);                          // ankle
    const shoe = part(knee, loft([[-0.075, 0.028, 0.03, 0.015], [-0.04, 0.042, 0.044, 0.001], [0.04, 0.046, 0.042, 0.003],
      [0.12, 0.05, 0.03, 0.015], [0.175, 0.042, 0.023, 0.022], [0.195, 0.02, 0.014, 0.031]], { around: 10 }), shoeMat, 0, -0.455, 0);
    shoe.rotation.x = Math.PI / 2;
    knees.push(knee);
    return leg;
  });

  /* torso */
  const body = joint(rig, 0, 1.04, 0);
  const torso = [
    [o.bareChest ? -0.05 : -0.15, 0.166 * b, 0.116 * b + belly * 0.7, belly * 0.6],
    [-0.02, 0.16 * b, 0.11 * b + belly, belly * 0.9],
    [0.10, 0.152 * b, 0.105 * b + belly, 0.008 + belly * 0.9],
    [0.24, 0.17 * b, 0.12 * b + belly * 0.4, 0.014 + belly * 0.3],
    [0.34, 0.184 * b, 0.118 * b, 0.008],
    [0.405, 0.176 * b, 0.102 * b, -0.002],
    [0.445, 0.14 * b, 0.086 * b, -0.006],
    [0.48, 0.082 * b, 0.068 * b, -0.008],
    [0.505, 0.056, 0.056, -0.004],
  ];
  part(body, loft(torso, { around: 12, caps: [!!o.bareChest, true], flipV: true }), top);
  if (o.bareChest) part(body, loft([[-0.07, 0.17 * b, 0.12 * b + belly * 0.8, belly * 0.6], [-0.02, 0.166 * b, 0.116 * b + belly, belly * 0.8]], { sub: 1, caps: [false, false] }), plain(0x2b2018));
  part(body, loft([[0.44, 0.056, 0.056, -0.004], [0.50, 0.048, 0.05, 0.004], [0.59, 0.046, 0.05, 0.016]], { caps: [false, false] }), flesh);

  /* arms */
  const elbows = [];
  const arms = [-1, 1].map((side) => {
    const arm = joint(body, side * (0.172 * b + 0.02), 0.385, -0.004);
    const short = o.sleeves !== 'long';
    if (!o.bareChest) {
      part(arm, loft(short
        ? [[0.05, 0.03 * b, 0.04 * b], [0.0, 0.055 * b, 0.058 * b], [-0.1, 0.054 * b, 0.055 * b], [-0.19, 0.054 * b, 0.054 * b]]
        : [[0.05, 0.03 * b, 0.04 * b], [0.0, 0.055 * b, 0.058 * b], [-0.16, 0.052 * b, 0.052 * b], [-0.30, 0.048 * b, 0.048 * b]],
      { caps: [true, false] }), sleeveMat);
    }
    const stump = side > 0 && o.oneArm;
    part(arm, loft(stump
      ? [[0.04, 0.03 * b, 0.036 * b], [0.0, 0.05 * b, 0.052 * b], [-0.08, 0.048 * b, 0.047 * b], [-0.15, 0.042 * b, 0.042 * b]]
      : [[0.04, 0.03 * b, 0.036 * b], [0.0, 0.05 * b, 0.052 * b], [-0.12, 0.047 * b, 0.047 * b], [-0.30, 0.038 * b, 0.038 * b]]), flesh);
    const elbow = joint(arm, 0, -0.29, 0);
    elbows.push(elbow);
    if (stump) {
      ball(arm, plain(BLOOD), 0, -0.16, 0, 0.04 * b, 0.022, 0.04 * b);
      part(arm, loft([[-0.14, 0.012, 0.012], [-0.21, 0.009, 0.009]], { around: 6, sub: 1 }), plain(0xcfc6b0));   // bone
      return arm;
    }
    part(elbow, loft([[0.025, 0.038 * b, 0.038 * b], [-0.06, 0.042 * b, 0.041 * b], [-0.18, 0.033 * b, 0.032 * b], [-0.265, 0.022, 0.027]]), flesh);
    if (!short && !o.bareChest) {
      part(elbow, loft([[0.03, 0.047 * b, 0.047 * b], [-0.08, 0.048 * b, 0.048 * b], [-0.24, 0.04 * b, 0.04 * b]], { caps: [true, false] }), sleeveMat);
    }
    const handMat = o.bloody ? skinMat(shade(BLOOD, 1.6)) : dead;
    const hand = part(elbow, loft([[-0.25, 0.017, 0.026], [-0.30, 0.015, 0.042], [-0.355, 0.013, 0.04, 0.004], [-0.415, 0.011, 0.03, 0.01], [-0.44, 0.006, 0.012, 0.014]], { around: 8 }), handMat);
    hand.rotation.y = side * 0.25;
    ball(elbow, handMat, 0, -0.325, 0.045, 0.011, 0.034, 0.012).rotation.x = -0.5;                    // thumb
    return arm;
  });

  /* head */
  const head = joint(body, 0, 0.555, 0.014);
  part(head, loft([[-0.005, 0.026, 0.03, 0.05], [0.03, 0.052, 0.062, 0.026], [0.07, 0.066, 0.08, 0.012], [0.12, 0.074, 0.09, 0.004],
    [0.16, 0.077, 0.096, 0], [0.20, 0.073, 0.092, -0.004], [0.238, 0.052, 0.068, -0.008], [0.252, 0.014, 0.02, -0.01]], { around: 12 }), flesh);
  part(head, loft([[0.098, 0.016, 0.013, 0.094], [0.122, 0.012, 0.016, 0.096], [0.168, 0.008, 0.01, 0.088]], { around: 8, sub: 2 }), dead);   // nose
  ball(head, dead, 0, 0.176, 0.082, 0.062, 0.012, 0.02);                                              // brow
  for (const side of [-1, 1]) ball(head, dead, side * 0.078, 0.132, -0.004, 0.011, 0.028, 0.018);     // ears
  const pit = plain(0x120d0c);
  const eyeMat = plain(o.eyes ?? 0xcfcbb8);
  for (const side of [-1, 1]) {
    ball(head, pit, side * 0.031, 0.15, 0.078, 0.021, 0.016, 0.014);
    if (!(o.oneEye && side < 0)) ball(head, eyeMat, side * 0.031, 0.149, 0.083, 0.0105);
  }
  ball(head, plain(0x1c0a0a), 0, 0.058, 0.074, 0.03, 0.019, 0.02);                    // slack mouth
  ball(head, plain(0xc9c2ac), 0, 0.067, 0.082, 0.021, 0.005, 0.012);                  // teeth
  if (o.bloody) ball(head, plain(BLOOD), 0, 0.03, 0.07, 0.04, 0.036, 0.024);
  if (o.hair !== null) {
    part(head, loft([[0.10, 0.08, 0.094, -0.022], [0.16, 0.082, 0.098, -0.018], [0.21, 0.075, 0.094, -0.012], [0.244, 0.054, 0.07, -0.012], [0.258, 0.014, 0.02, -0.012]],
      { around: 12, caps: [false, true], flipV: true }), clothMat(o.hair ?? 0x2a231d, { ragged: true }));
  }

  return {
    group,
    parts: { rig, body, head, legL: legs[0], legR: legs[1], kneeL: knees[0], kneeR: knees[1], armL: arms[0], armR: arms[1], elbowL: elbows[0], elbowR: elbows[1] },
    pose: { hunch: o.hunch ?? 0.2, tilt: o.tilt ?? 0.16, arms: o.arms ?? 'forward', size },
    anim: o.anim ?? 'shamble',
    height: 1.82 * K * size,
    colors: [skin, o.bareChest ? shade(skin, 0.6) : shirt, BLOOD],
  };
}

const KINDS = {
  /* SSH brute force: the plain walker, and the most common one. */
  walker: () => zombie({ skin: 0x9a9c86, shirt: 0x6f7d8c, pants: 0x565a66 }),

  /* Shell obtained: the one that got in. Dark hood, a knife, moves with purpose. */
  infiltrator() {
    const m = zombie({ skin: 0xa6a39c, shirt: 0x3d3747, pants: 0x34323c, eyes: 0xc9b6e8, eyeGlow: 0.5, hair: null, sleeves: 'long', hunch: 0.12, tilt: 0.05, arms: 'down' });
    part(m.parts.head, loft([[-0.03, 0.085, 0.07, -0.03], [0.06, 0.09, 0.094, -0.018], [0.17, 0.088, 0.103, -0.012], [0.235, 0.062, 0.08, -0.02], [0.265, 0.012, 0.02, -0.04]],
      { around: 12, caps: [false, true] }), plain(0x29242f));
    const steel = plain(0xaab0b6);
    box(m.parts.elbowR, plain(0x1b1816), 0, -0.35, 0.02, 0.026, 0.03, 0.1);
    box(m.parts.elbowR, steel, 0, -0.35, 0.15, 0.006, 0.028, 0.17);
    m.colors = [0x4a3d5e, 0xc9b6e8, 0x1f1e24];
    return m;
  },

  /* Telnet (IoT botnets): drowned sailor, bloated, draped in seaweed. */
  drowned() {
    const m = zombie({ skin: 0x8a9692, shirt: 0xd2d5cf, pants: 0x3d4a5e, eyes: 0xbfd6d8, bulk: 1.2, belly: 0.045, hunch: 0.14, hair: 0x1b2620, stripes: true, arms: 'down' });
    const weed = plain(0x24402a);
    box(m.parts.body, weed, -0.1, 0.25, 0.185, 0.03, 0.36, 0.004).rotation.z = 0.3;
    box(m.parts.body, weed, 0.09, 0.3, -0.135, 0.035, 0.3, 0.004).rotation.z = -0.25;
    box(m.parts.head, weed, 0.07, 0.12, 0.04, 0.02, 0.2, 0.004).rotation.z = -0.2;
    box(m.parts.armL, weed, -0.065, -0.2, 0, 0.004, 0.26, 0.03);
    m.colors = [0x7f9394, 0xc9cdc8, 0x39486a];
    return m;
  },

  /* FTP: the carrier, bent under a crate strapped to its back. */
  carrier() {
    const m = zombie({ skin: 0x9c9a84, shirt: 0x8a7b66, pants: 0x5e5345, hunch: 0.5, arms: 'down' });
    const wood = plain(0x9a7a50, { wood: true });
    box(m.parts.body, wood, 0, 0.27, -0.27, 0.38, 0.36, 0.27);
    const strap = plain(0x2c231b);
    for (const x of [-0.19, 0.19]) for (const y of [0.12, 0.42]) box(m.parts.body, strap, x * 1.01, y, -0.27, 0.012, 0.03, 0.29);
    for (const x of [-0.1, 0.1]) part(m.parts.body, loft([[0.1, 0.03, 0.135, 0.004, x], [0.3, 0.03, 0.14, 0.006, x], [0.455, 0.03, 0.11, -0.01, x]], { around: 10, sub: 2, caps: [false, false] }), strap);
    m.colors = [0x9c9a84, 0x9a7a50, 0x6e6252];
    return m;
  },

  /* Secrets hunt (.env, .git): the crawler, dragging itself along the ground. */
  crawler() {
    const m = zombie({ skin: 0x9d9882, shirt: 0x7a6e80, pants: 0x4b4853, eyes: 0xe6d6a8, hunch: 0, tilt: 0, anim: 'crawl', bloody: true });
    m.parts.rig.rotation.x = 1.42;
    m.parts.rig.position.set(0, -0.06, -1.0);
    m.parts.head.rotation.x = -1.05;
    m.height = 0.75;
    m.colors = [0x9d9882, 0x5d5363, BLOOD];
    return m;
  },

  /* CMS scans: the scavenger, small, quick, a sack of loot on its shoulder. */
  scavenger() {
    const m = zombie({ skin: 0xa3a184, shirt: 0x8c6a4c, pants: 0x5a4a3b, size: 0.86, hunch: 0.34, arms: 'down', anim: 'run' });
    part(m.parts.body, loft([[0.02, 0.05, 0.05, -0.2, -0.1], [0.14, 0.14, 0.12, -0.21, -0.1], [0.3, 0.13, 0.11, -0.19, -0.1], [0.43, 0.05, 0.05, -0.1, -0.11], [0.47, 0.03, 0.03, 0.02, -0.12]]),
      clothMat(0x8d7a56, {}));
    m.colors = [0xa3a184, 0x6f5038, 0x8d7a56];
    return m;
  },

  /* Exploits: the enraged one. Bigger, soaked in blood, arms out, running. */
  enraged() {
    const m = zombie({ skin: 0xa58a7c, shirt: 0x9a8a84, pants: 0x3f3536, eyes: 0xd9503f, eyeGlow: 0.5, size: 1.08, bulk: 1.1, hunch: 0.32, tilt: 0, arms: 'up', anim: 'run', hair: 0x17110f, bloody: true });
    m.colors = [0xa5564c, 0x7c1b1f, 0x241c1d];
    return m;
  },

  /* Generic HTTP scans: the straggler. One arm gone, one leg dragging, never in a hurry. */
  straggler: () => zombie({ skin: 0x9ea596, shirt: 0x9aa6ab, pants: 0x5d636b, oneArm: true, hunch: 0.3, tilt: 0.34, arms: 'down', anim: 'drag' }),

  /* Databases: the brute. Enormous, slow, bare-chested. */
  brute() {
    const m = zombie({ skin: 0x8f927f, pants: 0x54504a, size: 1.2, bulk: 1.42, belly: 0.07, bareChest: true, hunch: 0.14, tilt: 0.06, arms: 'down', anim: 'heavy', hair: null });
    m.colors = [0x8f927f, 0x5a4632, 0x35322d];
    return m;
  },

  /* Remote desktop (RDP, VNC): the watcher. Tall, gaunt, one eye left and it never blinks. */
  watcher: () => zombie({ skin: 0xc2beb0, shirt: 0x3a3941, pants: 0x2f2e35, eyes: 0xffb347, eyeGlow: 1.2, oneEye: true, size: 1.13, bulk: 0.84, hunch: 0.08, tilt: 0, arms: 'down', sleeves: 'long', hair: null }),

  /* IoT, cameras, industrial: the mechanic, still in overalls and hard hat. */
  mechanic() {
    const m = zombie({ skin: 0x94998a, shirt: 0xb86a2c, pants: 0xa55d26, hair: null, arms: 'down', sleeves: 'long' });
    const helmet = plain(0xd9ae2a);
    part(m.parts.head, loft([[0.196, 0.1, 0.125, 0.012], [0.205, 0.084, 0.102, -0.004], [0.25, 0.074, 0.09, -0.006], [0.282, 0.04, 0.05, -0.008], [0.29, 0.006, 0.008, -0.008]], { around: 12 }), helmet);
    part(m.parts.body, loft([[0.2, 0.172, 0.124, 0.013], [0.245, 0.176, 0.124, 0.013]], { around: 12, sub: 1, caps: [false, false] }), plain(0xc9cdd0));
    const steel = plain(0x8d949b);
    box(m.parts.elbowR, steel, 0, -0.35, 0.1, 0.012, 0.03, 0.26);
    box(m.parts.elbowR, steel, 0, -0.35, 0.24, 0.014, 0.06, 0.05);
    m.colors = [0xb86a2c, 0xd9ae2a, 0x94998a];
    return m;
  },

  /* Port probes: the scout. Wiry, fast, a cap and a small pack: it only comes to look. */
  scout() {
    const m = zombie({ skin: 0xa5a894, shirt: 0x76825f, pants: 0x565b48, size: 0.94, bulk: 0.9, hunch: 0.26, arms: 'down', anim: 'run', hair: null });
    const cap = plain(0x7a2c2c);
    part(m.parts.head, loft([[0.185, 0.08, 0.099, -0.003], [0.215, 0.076, 0.095, -0.004], [0.247, 0.054, 0.07, -0.008], [0.26, 0.012, 0.02, -0.01]], { around: 12 }), cap);
    ball(m.parts.head, cap, 0, 0.188, 0.11, 0.062, 0.006, 0.06);
    part(m.parts.body, loft([[0.1, 0.07, 0.04, -0.14], [0.2, 0.12, 0.075, -0.165], [0.34, 0.115, 0.07, -0.16], [0.42, 0.07, 0.04, -0.13]]), clothMat(0x4a3f34, {}));
    m.colors = [0x5d684c, 0x7a2c2c, 0xa5a894];
    return m;
  },
};

/* Bake a kind: merge every piece into one geometry, each vertex bound to the joint it hangs from. */
const baked = new Map();
function bake(name, low = false) {
  const id = low ? `${name}|low` : name;
  if (baked.has(id)) return baked.get(id);
  LOW = low;
  const model = (KINDS[name] || KINDS.walker)();
  LOW = false;
  model.group.updateMatrixWorld(true);
  const names = Object.keys(model.parts);
  const joints = names.map((n) => model.parts[n]);
  const bones = joints.map((j, i) => ({
    name: names[i], parent: joints.indexOf(j.parent), position: j.position.clone(), quaternion: j.quaternion.clone(), scale: j.scale.clone(),
  }));
  material();                                                   // every tile is known by now
  const pos = [], nor = [], uv = [], col = [], skin = [], index = [];
  const v = new THREE.Vector3(), normalMatrix = new THREE.Matrix3();
  model.group.traverse((mesh) => {
    if (!mesh.isMesh) return;
    let bone = mesh.parent;
    while (!joints.includes(bone)) bone = bone.parent;
    const { color, tile: t } = mesh.userData.mat;
    const g = mesh.geometry, base = pos.length / 3;
    const cx = t % COLS, cy = ROWS - 1 - Math.floor(t / COLS);
    normalMatrix.getNormalMatrix(mesh.matrixWorld);
    for (let i = 0; i < g.attributes.position.count; i++) {
      v.fromBufferAttribute(g.attributes.position, i).applyMatrix4(mesh.matrixWorld);
      pos.push(v.x, v.y, v.z);
      v.fromBufferAttribute(g.attributes.normal, i).applyMatrix3(normalMatrix).normalize();
      nor.push(v.x, v.y, v.z);
      uv.push((cx + PAD + g.attributes.uv.getX(i) * (1 - 2 * PAD)) / COLS, (cy + PAD + g.attributes.uv.getY(i) * (1 - 2 * PAD)) / ROWS);
      col.push(color.r, color.g, color.b);
      skin.push(joints.indexOf(bone), 0, 0, 0);
    }
    for (let i = 0; i < g.index.count; i++) index.push(base + g.index.getX(i));
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skin, 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skin.map((_, i) => (i % 4 ? 0 : 1)), 4));
  geometry.setIndex(index);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.boundingSphere.radius *= 1.35;                       // room for the limbs to swing
  const kind = { geometry, bones, pose: model.pose, anim: model.anim, height: model.height, colors: model.colors };
  baked.set(id, kind);
  return kind;
}

export function buildStatue(name, low = false) {
  const kind = bake(name, low);
  const bones = kind.bones.map((d) => {
    const bone = new THREE.Bone();
    bone.position.copy(d.position);
    bone.quaternion.copy(d.quaternion);
    bone.scale.copy(d.scale);
    return bone;
  });
  kind.bones.forEach((d, i) => { if (d.parent >= 0) bones[d.parent].add(bones[i]); });
  const mesh = new THREE.SkinnedMesh(kind.geometry, material());
  mesh.castShadow = true;
  mesh.add(bones[0]);
  mesh.bind(new THREE.Skeleton(bones));
  mesh.boundingSphere = kind.geometry.boundingSphere.clone();   // bind-pose bounds: no per-vertex skinning on the CPU
  mesh.boundingBox = kind.geometry.boundingBox.clone();
  const group = new THREE.Group();
  group.add(mesh);
  return {
    group,
    parts: Object.fromEntries(kind.bones.map((d, i) => [d.name, bones[i]])),
    pose: kind.pose, anim: kind.anim, height: kind.height, colors: kind.colors,
  };
}
export const vertexCount = (name) => `${bake(name).geometry.attributes.position.count}/${bake(name, true).geometry.attributes.position.count}`;

/* One zombie of the horde: a transform (group, never added to the scene), and what to play. */
export function buildModel(name) {
  const kind = bake(KINDS[name] ? name : 'walker');
  const group = new THREE.Object3D();
  group.rotation.order = 'YXZ';                                 // turn, then fall over
  return { kind: KINDS[name] ? name : 'walker', group, time: 0, stride: 1, height: kind.height, colors: kind.colors };
}

const BONES = 11;
const HORDE_GLSL = /* glsl */`
  uniform sampler2D uBones;
  attribute float aBone;
  attribute float aRow;
  mat4 hwBone() {
    int x = int(aBone) * 4, y = int(aRow);
    return mat4(texelFetch(uBones, ivec2(x, y), 0), texelFetch(uBones, ivec2(x + 1, y), 0),
                texelFetch(uBones, ivec2(x + 2, y), 0), texelFetch(uBones, ivec2(x + 3, y), 0));
  }`;

/* The whole horde, drawn in one instanced call per kind. update(monsters) takes the list of
   { model } built by buildModel(), with model.group placed and model.time / model.stride set. */
export function createHorde(scene, capacity = 1024) {
  const data = new Float32Array(capacity * BONES * 16);         // one row of bone matrices per zombie
  const bonesTexture = new THREE.DataTexture(data, BONES * 4, capacity, THREE.RGBAFormat, THREE.FloatType);
  const skinned = (mat) => {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uBones = { value: bonesTexture };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${HORDE_GLSL}`)
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal = mat3(hwBone()) * objectNormal;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (hwBone() * vec4(transformed, 1.0)).xyz;');
    };
    mat.customProgramCacheKey = () => 'horde';
    return mat;
  };
  const base = material();
  const surface = skinned(base.clone());
  const depth = skinned(new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking, map: base.map, alphaTest: 0.5, side: THREE.DoubleSide,
  }));
  const identity = new THREE.Matrix4();
  const entries = new Map();
  function entry(name, low) {
    const id = low ? `${name}|low` : name;
    if (entries.has(id)) return entries.get(id);
    const kind = bake(name, low);
    const nodes = kind.bones.map((d) => {
      const node = new THREE.Object3D();
      node.position.copy(d.position);
      node.quaternion.copy(d.quaternion);
      node.scale.copy(d.scale);
      return node;
    });
    kind.bones.forEach((d, i) => { if (d.parent >= 0) nodes[d.parent].add(nodes[i]); });
    nodes[0].updateMatrixWorld(true);
    const geometry = new THREE.BufferGeometry();
    for (const key of ['position', 'normal', 'uv', 'color']) geometry.setAttribute(key, kind.geometry.attributes[key]);
    geometry.setIndex(kind.geometry.index);
    const skin = kind.geometry.attributes.skinIndex;
    geometry.setAttribute('aBone', new THREE.Float32BufferAttribute(Float32Array.from({ length: skin.count }, (_, i) => skin.getX(i)), 1));
    const rows = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
    rows.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aRow', rows);
    const mesh = new THREE.InstancedMesh(geometry, surface, capacity);
    for (let i = 0; i < capacity; i++) mesh.setMatrixAt(i, identity);     // placement lives in the bone matrices
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.customDepthMaterial = depth;
    scene.add(mesh);
    const made = {
      mesh, rows, nodes, count: 0,
      inverse: nodes.map((n) => n.matrixWorld.clone().invert()),
      parts: Object.fromEntries(kind.bones.map((d, i) => [d.name, nodes[i]])),
      pose: kind.pose, anim: kind.anim,
    };
    entries.set(id, made);
    return made;
  }
  const m4 = new THREE.Matrix4();
  return {
    /* Beyond `near` (world units from the camera) a zombie is a few dozen pixels tall and gets
       the light version of its body: a third of the triangles, the same silhouette. */
    update(monsters, camera, near = 60) {
      let row = 0;
      const eye = camera.position, near2 = near * near;
      for (const e of entries.values()) e.count = 0;
      for (const { model } of monsters) {
        if (row >= capacity) break;
        const e = entry(model.kind, model.group.position.distanceToSquared(eye) > near2);
        animate(e, model.time, model.stride);
        e.nodes[0].updateMatrixWorld(true);
        model.group.updateMatrix();
        for (let b = 0; b < BONES; b++) {
          m4.multiplyMatrices(model.group.matrix, e.nodes[b].matrixWorld).multiply(e.inverse[b]).toArray(data, (row * BONES + b) * 16);
        }
        e.rows.array[e.count++] = row++;
      }
      for (const e of entries.values()) {
        e.mesh.count = e.count;
        e.rows.needsUpdate = true;
      }
      bonesTexture.needsUpdate = true;
      return row;
    },
  };
}

/* Pose a rig ({ parts, pose, anim }) at time t (seconds). `stride` scales the gait with the walking speed.
   Rotations about x: negative swings a limb forward; knees bend positive, elbows negative. */
export function animate(model, t, stride = 1) {
  const { rig, body, head, legL, legR, kneeL, kneeR, armL, armR, elbowL, elbowR } = model.parts;
  const { hunch, tilt, arms } = model.pose;
  const anim = model.anim;
  const phase = t * { shamble: 4.2, drag: 3.4, heavy: 3.1, run: 7.6, crawl: 4.6 }[anim] * stride;
  const step = Math.sin(phase), lift = Math.cos(phase);
  const lurch = Math.sin(phase * 0.5);

  if (anim === 'crawl') {                                       // hauling itself forward, one arm after the other
    armL.rotation.x = -2.75 + step * 0.45;
    armR.rotation.x = -2.75 - step * 0.45;
    elbowL.rotation.x = -0.55 - step * 0.4;
    elbowR.rotation.x = -0.55 + step * 0.4;
    armL.rotation.z = -0.25;
    armR.rotation.z = 0.25;
    legL.rotation.x = 0.1 - step * 0.1;
    legR.rotation.x = 0.12 + step * 0.06;
    legL.rotation.z = -0.08;
    legR.rotation.z = 0.14;
    kneeL.rotation.x = 0.2 + Math.max(0, step) * 0.35;
    kneeR.rotation.x = 0.08;
    body.rotation.z = step * 0.07;
    body.rotation.y = step * 0.1;
    head.rotation.z = lurch * 0.18;
    return;
  }

  const reach = { shamble: 0.42, drag: 0.36, heavy: 0.34, run: 0.8 }[anim];
  const bend = { shamble: 0.75, drag: 0.6, heavy: 0.55, run: 1.35 }[anim];
  legL.rotation.x = step * reach - 0.06;
  kneeL.rotation.x = 0.1 + Math.max(0, -lift) * bend;
  if (anim === 'drag') {                                        // the dead leg trails, stiff and turned out
    legR.rotation.x = 0.26 + step * 0.07;
    legR.rotation.z = 0.1;
    kneeR.rotation.x = 0.05;
  } else {
    legR.rotation.x = -step * reach - 0.06;
    kneeR.rotation.x = 0.1 + Math.max(0, lift) * bend;
  }
  const lean = hunch + (anim === 'run' ? 0.12 : 0);
  body.rotation.x = lean + Math.sin(phase * 2 + 1) * 0.025;
  body.rotation.y = step * 0.09;
  body.rotation.z = lurch * (anim === 'heavy' ? 0.1 : 0.06) + (anim === 'drag' ? 0.12 : 0);
  head.rotation.x = 0.16 - lean * 0.35 + Math.sin(t * 1.3) * 0.06;
  head.rotation.y = Math.sin(t * 0.7) * 0.14;
  head.rotation.z = tilt + Math.sin(t * 1.7) * 0.07;

  if (arms === 'forward') {                                     // groping: one arm high, the other half raised
    armL.rotation.x = -1.18 - lean + Math.sin(t * 2.2) * 0.1;
    armR.rotation.x = -0.72 - lean + Math.sin(t * 2.6 + 1) * 0.12;
    elbowL.rotation.x = -0.3 + Math.sin(t * 1.9) * 0.08;
    elbowR.rotation.x = -0.75 + Math.sin(t * 2.3) * 0.1;
    armL.rotation.z = 0.06;
    armR.rotation.z = -0.1;
  } else if (arms === 'up') {                                   // clawing at whatever is ahead
    armL.rotation.x = -1.75 - lean + step * 0.3;
    armR.rotation.x = -1.75 - lean - step * 0.3;
    elbowL.rotation.x = -0.6 - step * 0.25;
    elbowR.rotation.x = -0.6 + step * 0.25;
    armL.rotation.z = -0.12;
    armR.rotation.z = 0.12;
  } else {                                                      // hanging dead, swinging with the walk
    const swing = anim === 'run' ? 0.75 : 0.4;
    armL.rotation.x = -step * reach * swing - lean * 0.75;
    armR.rotation.x = step * reach * swing - lean * 0.75;
    elbowL.rotation.x = -0.2 - Math.max(0, -step) * swing * 0.5 - (anim === 'run' ? 0.5 : 0);
    elbowR.rotation.x = -0.2 - Math.max(0, step) * swing * 0.5 - (anim === 'run' ? 0.5 : 0);
    armL.rotation.z = -0.07;
    armR.rotation.z = 0.07;
  }
  rig.position.y = Math.abs(lift) * 0.035 * model.pose.size - 0.02;
}
