// TitanPlanner browser 3D view.
//
// Mission Planner streams the scene (vehicles, mission, home, ADS-B) over ws://<host>/websocket/3d
// about ten times a second; this page draws it with three.js on satellite imagery draped over
// terrain heights. Positions are kept in a local frame around an origin: x east, y up (metres
// above mean sea level), z south. Add ?ws=<url> to read another stream (for testing).

import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { Line2 } from "./vendor/lines/Line2.js";
import { LineMaterial } from "./vendor/lines/LineMaterial.js";
import { LineGeometry } from "./vendor/lines/LineGeometry.js";

// ---------------------------------------------------------------- settings

const NEAR_ZOOM = 14;        // detailed terrain around the view
const NEAR_RADIUS = 3;       // tiles each side: 7 x 7
const NEAR_SEGMENTS = 48;
const FAR_ZOOM = 11;         // horizon
const FAR_RADIUS = 2;        // 5 x 5
const FAR_SEGMENTS = 24;
const REORIGIN_METRES = 30000;
const TRAIL_POINTS = 3000;
const TRAIL_STEP_METRES = 2;
const STALE_SECONDS = 5;

const IMAGERY_URL = (z, x, y) =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const TERRAIN_URL = (z, x, y) =>
  `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

const COLORS = {
  selected: 0xf5b301,
  vehicle: 0x4fc3f7,
  trailSelected: 0xffd54f,
  trail: 0x81d4fa,
  mission: 0xffeb3b,
  home: 0x34c759,
  adsb: [0xe0e0e0, 0xff9f0a, 0xff453a], // threat level none, low, high
};

// ---------------------------------------------------------------- page elements

const canvas = document.getElementById("view");
const ui = {
  dot: document.getElementById("dot"),
  conn: document.getElementById("conn"),
  details: document.getElementById("details"),
  message: document.getElementById("message"),
  vehicles: document.getElementById("vehicles"),
};

function showMessage(text) {
  ui.message.textContent = text || "";
  ui.message.style.display = text ? "block" : "none";
}

// ---------------------------------------------------------------- renderer, scene, camera

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true, stencil: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const SKY = new THREE.Color(0x9cc6e8);
scene.background = SKY;
scene.fog = new THREE.Fog(SKY, 40000, 140000);

scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2.2));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(-0.5, 1, 0.3);
scene.add(sun);

const camera = new THREE.PerspectiveCamera(55, 1, 0.5, 400000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
controls.maxPolarAngle = Math.PI * 0.495;
controls.minDistance = 3;
controls.maxDistance = 150000;
controls.screenSpacePanning = false;

// Lines a few pixels wide (WebGL's own lines are one pixel). Their materials need the view size.
const lineMaterials = new Set();
function wideLineMaterial(color, width, opacity = 1) {
  const m = new LineMaterial({ color, linewidth: width, transparent: opacity < 1, opacity, worldUnits: false });
  m.resolution.set(window.innerWidth, window.innerHeight);
  lineMaterials.add(m);
  return m;
}
function wideLine(points, material) {
  const geometry = new LineGeometry();
  geometry.setPositions(points.flatMap((p) => [p.x, p.y, p.z]));
  const line = new Line2(geometry, material);
  line.computeLineDistances();
  return line;
}

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  for (const m of lineMaterials) m.resolution.set(w, h);
}
window.addEventListener("resize", resize);
resize();

// ---------------------------------------------------------------- geography

const EARTH = 6378137;
const DEG = Math.PI / 180;
let origin = null; // { lat, lng, cos }

function setOrigin(lat, lng) {
  origin = { lat, lng, cos: Math.cos(lat * DEG) };
}

function toLocal(lat, lng, alt, target = new THREE.Vector3()) {
  const east = (lng - origin.lng) * DEG * EARTH * origin.cos;
  const north = (lat - origin.lat) * DEG * EARTH;
  return target.set(east, alt, -north);
}

function toLatLng(v) {
  return {
    lat: origin.lat + (-v.z / EARTH) / DEG,
    lng: origin.lng + (v.x / (EARTH * origin.cos)) / DEG,
  };
}

function tileOf(lat, lng, z) {
  const n = 2 ** z;
  const x = Math.floor(((lng + 180) / 360) * n);
  const r = lat * DEG;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return { x: Math.min(n - 1, Math.max(0, x)), y: Math.min(n - 1, Math.max(0, y)) };
}

function tileLng(x, z) { return (x / 2 ** z) * 360 - 180; }
function tileLat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return Math.atan(Math.sinh(n)) / DEG;
}

// ---------------------------------------------------------------- terrain

const terrainGroup = new THREE.Group();
scene.add(terrainGroup);

const textureLoader = new THREE.TextureLoader();
textureLoader.setCrossOrigin("anonymous");

let imageryOn = true;
const plainMaterialColor = new THREE.Color(0x8d9a7b);

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("tile " + url));
    img.src = url;
  });
}

// Terrarium PNG: height = R * 256 + G + B / 256 - 32768 metres.
async function loadHeights(z, x, y) {
  const img = await loadImage(TERRAIN_URL(z, x, y));
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const px = g.getImageData(0, 0, img.width, img.height).data;
  const size = img.width;
  const h = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++)
    h[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
  return { size, h };
}

// Bilinear height at u, v in 0..1 across the tile (v down from the north edge).
function sampleHeights(data, u, v) {
  const s = data.size - 1;
  const fx = Math.min(s, Math.max(0, u * s)), fy = Math.min(s, Math.max(0, v * s));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(s, x0 + 1), y1 = Math.min(s, y0 + 1);
  const tx = fx - x0, ty = fy - y0;
  const h = data.h, n = data.size;
  const a = h[y0 * n + x0] * (1 - tx) + h[y0 * n + x1] * tx;
  const b = h[y1 * n + x0] * (1 - tx) + h[y1 * n + x1] * tx;
  return a * (1 - ty) + b * ty;
}

class Tile {
  constructor(z, x, y, segments, far) {
    this.z = z; this.x = x; this.y = y;
    this.segments = segments;
    this.far = far;
    this.key = `${z}/${x}/${y}`;
    this.north = tileLat(y, z); this.south = tileLat(y + 1, z);
    this.west = tileLng(x, z); this.east = tileLng(x + 1, z);
    this.heights = null;
    this.mesh = null;
    this.disposed = false;
    this.material = new THREE.MeshLambertMaterial({ color: plainMaterialColor });
    // The horizon tiles lie under the detailed ones with coarser heights and would poke through
    // them. Detailed tiles are drawn first and mark their pixels in the stencil buffer; horizon
    // tiles are not drawn there.
    this.material.stencilWrite = true;
    this.material.stencilRef = 1;
    if (far) {
      this.material.stencilFunc = THREE.NotEqualStencilFunc;
      this.material.stencilZPass = THREE.KeepStencilOp;
    } else {
      this.material.stencilFunc = THREE.AlwaysStencilFunc;
      this.material.stencilZPass = THREE.ReplaceStencilOp;
    }
    this.load();
  }

  async load() {
    try {
      const heightZoom = Math.min(this.z, 15);
      this.heights = await loadHeights(heightZoom, this.x, this.y);
    } catch (e) {
      this.heights = null; // flat at sea level, still useful for imagery
    }
    if (this.disposed) return;
    this.build();
    this.applyImagery();
    missionDirty = true;
  }

  heightAt(lat, lng) {
    if (!this.heights) return null;
    const u = (lng - this.west) / (this.east - this.west);
    const v = (this.north - lat) / (this.north - this.south);
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    return sampleHeights(this.heights, u, v);
  }

  contains(lat, lng) {
    return lat <= this.north && lat >= this.south && lng >= this.west && lng <= this.east;
  }

  // A grid of (segments + 1)^2 vertices plus a skirt hanging below every edge, which hides the
  // small gaps between neighbouring tiles' edge heights.
  build() {
    const n = this.segments, row = n + 1;
    const skirtDepth = this.far ? 400 : 120;
    const positions = [], uvs = [], indices = [];
    const p = new THREE.Vector3();
    const heightAt = (i, j) => {
      const u = i / n, v = j / n;
      return this.heights ? sampleHeights(this.heights, u, v) : 0;
    };
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const lat = this.north + (this.south - this.north) * (j / n);
        const lng = this.west + (this.east - this.west) * (i / n);
        toLocal(lat, lng, heightAt(i, j), p);
        positions.push(p.x, p.y, p.z);
        uvs.push(i / n, 1 - j / n);
      }
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    // lighting normals from the surface alone: with the skirts in, edges would shade dark
    const surface = new THREE.BufferGeometry();
    surface.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    surface.setIndex(indices.slice());
    surface.computeVertexNormals();
    const normals = Array.from(surface.attributes.normal.array);
    surface.dispose();
    // skirts: walk the border, adding a lowered copy of each edge vertex
    const border = [];
    for (let i = 0; i <= n; i++) border.push(i);                  // north edge
    for (let j = 1; j <= n; j++) border.push(j * row + n);        // east edge
    for (let i = n - 1; i >= 0; i--) border.push(n * row + i);    // south edge
    for (let j = n - 1; j >= 0; j--) border.push(j * row);        // west edge
    const base = positions.length / 3;
    for (const k of border) {
      positions.push(positions[k * 3], positions[k * 3 + 1] - skirtDepth, positions[k * 3 + 2]);
      uvs.push(uvs[k * 2], uvs[k * 2 + 1]);
      normals.push(normals[k * 3], normals[k * 3 + 1], normals[k * 3 + 2]);
    }
    for (let e = 0; e < border.length - 1; e++) {
      const top0 = border[e], top1 = border[e + 1], low0 = base + e, low1 = base + e + 1;
      indices.push(top0, low0, top1, top1, low0, low1);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    geometry.setIndex(indices);
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.renderOrder = this.far ? -1 : -2;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.material.side = THREE.DoubleSide;
    terrainGroup.add(this.mesh);
  }

  applyImagery() {
    if (!this.mesh) return;
    if (!imageryOn) {
      this.material.map = null;
      this.material.color.copy(plainMaterialColor);
      this.material.needsUpdate = true;
      return;
    }
    if (this.texture) {
      this.material.map = this.texture;
      this.material.color.set(0xffffff);
      this.material.needsUpdate = true;
      return;
    }
    textureLoader.load(IMAGERY_URL(this.z, this.x, this.y), (texture) => {
      if (this.disposed) { texture.dispose(); return; }
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
      this.texture = texture;
      if (imageryOn) {
        this.material.map = texture;
        this.material.color.set(0xffffff);
        this.material.needsUpdate = true;
      }
    }, undefined, () => { /* no imagery: keep the plain colour */ });
  }

  dispose() {
    this.disposed = true;
    if (this.mesh) {
      terrainGroup.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    this.material.dispose();
    if (this.texture) this.texture.dispose();
  }
}

class TileRing {
  constructor(zoom, radius, segments, far) {
    this.zoom = zoom; this.radius = radius; this.segments = segments; this.far = far;
    this.tiles = new Map();
    this.center = null;
  }

  update(lat, lng) {
    const c = tileOf(lat, lng, this.zoom);
    if (this.center && this.center.x === c.x && this.center.y === c.y) return;
    this.center = c;
    const n = 2 ** this.zoom, wanted = new Set();
    for (let dy = -this.radius; dy <= this.radius; dy++) {
      for (let dx = -this.radius; dx <= this.radius; dx++) {
        const x = (c.x + dx + n) % n, y = c.y + dy;
        if (y < 0 || y >= n) continue;
        const key = `${this.zoom}/${x}/${y}`;
        wanted.add(key);
        if (!this.tiles.has(key)) this.tiles.set(key, new Tile(this.zoom, x, y, this.segments, this.far));
      }
    }
    for (const [key, tile] of this.tiles) {
      if (!wanted.has(key)) { tile.dispose(); this.tiles.delete(key); }
    }
  }

  heightAt(lat, lng) {
    for (const tile of this.tiles.values()) {
      if (tile.contains(lat, lng)) return tile.heightAt(lat, lng);
    }
    return null;
  }

  clear() {
    for (const tile of this.tiles.values()) tile.dispose();
    this.tiles.clear();
    this.center = null;
  }

  setImagery() {
    for (const tile of this.tiles.values()) tile.applyImagery();
  }
}

const nearRing = new TileRing(NEAR_ZOOM, NEAR_RADIUS, NEAR_SEGMENTS, false);
const farRing = new TileRing(FAR_ZOOM, FAR_RADIUS, FAR_SEGMENTS, true);

function terrainHeight(lat, lng) {
  const h = nearRing.heightAt(lat, lng);
  return h !== null ? h : farRing.heightAt(lat, lng);
}

// ---------------------------------------------------------------- labels

// A text label that keeps its size on screen.
function makeLabel(text, color = "#ffffff") {
  const material = new THREE.SpriteMaterial({ depthTest: false, transparent: true, sizeAttenuation: false });
  const sprite = new THREE.Sprite(material);
  sprite.renderOrder = 10;
  sprite.center.set(0.5, 0);
  sprite.userData.setText = (t, c = color) => {
    if (sprite.userData.text === t && sprite.userData.color === c) return;
    sprite.userData.text = t;
    sprite.userData.color = c;
    const scale = 2, font = 13 * scale;
    // a new canvas and texture each time: resizing a canvas that is already uploaded
    // makes WebGL copy past the old texture's edge
    const canvas = document.createElement("canvas");
    const g = canvas.getContext("2d");
    g.font = `600 ${font}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    const w = Math.ceil(g.measureText(t).width) + 12 * scale, h = font + 10 * scale;
    canvas.width = w; canvas.height = h;
    g.font = `600 ${font}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    g.fillStyle = "rgba(15, 17, 20, 0.78)";
    g.beginPath();
    g.roundRect(0, 0, w, h, 6 * scale);
    g.fill();
    g.fillStyle = c;
    g.textBaseline = "middle";
    g.fillText(t, 6 * scale, h / 2 + scale);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    material.map?.dispose();
    material.map = texture;
    material.needsUpdate = true;
    // sizeAttenuation off: scale is a fraction of the view height
    const px = 1 / window.innerHeight;
    sprite.scale.set((w / scale) * px * 1.15, (h / scale) * px * 1.15, 1);
  };
  sprite.userData.setText(text, color);
  return sprite;
}

function disposeObject(obj) {
  obj.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      if (o.material.map) o.material.map.dispose();
      o.material.dispose();
    }
  });
}

// ---------------------------------------------------------------- vehicle models

// Models point north (-z) with x to the right wing and y up, at about real size (metres).
function vehicleModel(type, color) {
  const g = new THREE.Group();
  const body = new THREE.MeshLambertMaterial({ color });
  const dark = new THREE.MeshLambertMaterial({ color: 0x222222 });
  const t = (type || "").toUpperCase();
  const box = (w, h, d, m, x = 0, y = 0, z = 0) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    mesh.position.set(x, y, z);
    g.add(mesh);
    return mesh;
  };
  if (t.includes("ROTOR") || t.includes("HELICOPTER") || t.includes("COAXIAL")) {
    box(0.35, 0.15, 0.35, body);
    const arms = t.includes("HEXA") ? 6 : t.includes("OCTO") ? 8 : t.includes("TRI") ? 3 : 4;
    for (let k = 0; k < arms; k++) {
      const a = (k / arms) * Math.PI * 2 + Math.PI / arms;
      const arm = box(0.05, 0.04, 0.55, body);
      arm.position.set(Math.sin(a) * 0.27, 0, -Math.cos(a) * 0.27);
      arm.rotation.y = -a;
      const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.02, 20), dark);
      rotor.position.set(Math.sin(a) * 0.55, 0.06, -Math.cos(a) * 0.55);
      g.add(rotor);
    }
    box(0.08, 0.06, 0.12, new THREE.MeshLambertMaterial({ color: 0xff453a }), 0, 0.05, -0.2); // nose
  } else if (t.includes("ROVER") || t.includes("BOAT") || t.includes("SUBMARINE")) {
    box(0.6, 0.3, 1.0, body, 0, 0.15, 0);
    box(0.4, 0.12, 0.2, new THREE.MeshLambertMaterial({ color: 0xff453a }), 0, 0.3, -0.45);
  } else {
    // fixed wing (and the default)
    box(0.18, 0.18, 1.6, body);                 // fuselage
    box(2.2, 0.04, 0.32, body, 0, 0, -0.1);     // wing
    box(0.7, 0.03, 0.2, body, 0, 0, 0.7);       // tailplane
    box(0.03, 0.3, 0.25, body, 0, 0.15, 0.7);   // fin
    box(0.12, 0.12, 0.1, new THREE.MeshLambertMaterial({ color: 0xff453a }), 0, 0, -0.82); // nose
  }
  return g;
}

// ---------------------------------------------------------------- vehicles

let trailsOn = true;
const vehicles = new Map(); // id -> VehicleView
let selectedId = null;
let followId = null; // vehicle the camera follows (the selected one unless the user picked another)

class VehicleView {
  constructor(data) {
    this.id = data.id;
    this.type = data.type;
    this.group = new THREE.Group();
    this.model = vehicleModel(data.type, COLORS.vehicle);
    this.group.add(this.model);
    this.label = makeLabel("");
    this.group.add(this.label);
    scene.add(this.group);

    const dropGeometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    this.drop = new THREE.Line(dropGeometry, new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: 4, gapSize: 3, transparent: true, opacity: 0.6 }));
    scene.add(this.drop);

    this.trailGeo = [];        // lat, lng, alt of points flown
    this.trailMaterial = wideLineMaterial(COLORS.trail, 3, 0.9);
    this.trail = new Line2(new LineGeometry(), this.trailMaterial);
    this.trail.frustumCulled = false;
    this.trail.visible = false;
    this.trailDirty = false;
    this.trailBuilt = 0;
    scene.add(this.trail);

    this.position = null;      // shown, smoothed
    this.quaternion = new THREE.Quaternion();
    this.target = null;        // last reported { pos, quat, vel, time }
    this.seen = performance.now();
    this.update(data);
  }

  update(d) {
    this.data = d;
    this.seen = performance.now();
    const alt = vehicleAltitude(d);
    const pos = toLocal(d.lat, d.lng, alt);
    const euler = new THREE.Euler(d.pitch * DEG, -d.yaw * DEG, -d.roll * DEG, "YXZ");
    const quat = new THREE.Quaternion().setFromEuler(euler);
    // velocity north, east, down -> x east, y up, z south
    const vel = new THREE.Vector3(d.ve || 0, -(d.vd || 0), -(d.vn || 0));
    this.target = { pos, quat, vel, time: performance.now(), lat: d.lat, lng: d.lng, alt };
    if (!this.position) {
      this.position = pos.clone();
      this.quaternion.copy(quat);
    }
    this.addTrailPoint(d.lat, d.lng, alt);
  }

  addTrailPoint(lat, lng, alt) {
    const last = this.trailGeo[this.trailGeo.length - 1];
    if (last) {
      const a = toLocal(last[0], last[1], last[2]), b = toLocal(lat, lng, alt);
      if (a.distanceTo(b) < TRAIL_STEP_METRES) return;
    }
    this.trailGeo.push([lat, lng, alt]);
    if (this.trailGeo.length > TRAIL_POINTS) this.trailGeo.shift();
    this.trailDirty = true;
  }

  rebuildTrail() {
    this.trailDirty = false;
    this.trailBuilt = performance.now();
    if (this.trailGeo.length < 2) { this.trail.visible = false; return; }
    const v = new THREE.Vector3(), flat = [];
    for (const p of this.trailGeo) {
      toLocal(p[0], p[1], p[2], v);
      flat.push(v.x, v.y, v.z);
    }
    this.trail.geometry.dispose();
    this.trail.geometry = new LineGeometry();
    this.trail.geometry.setPositions(flat);
    this.trail.computeLineDistances();
  }

  clearTrail() {
    this.trailGeo = [];
    this.rebuildTrail();
  }

  reorigin() {
    if (this.target) {
      this.target.pos = toLocal(this.target.lat, this.target.lng, this.target.alt);
      this.position = this.target.pos.clone();
    }
    this.rebuildTrail();
  }

  // Dead-reckons from the last report with its velocity, then eases the shown pose towards it.
  animate(dt) {
    if (!this.target) return;
    const since = Math.min(1, (performance.now() - this.target.time) / 1000);
    const predicted = this.target.pos.clone().addScaledVector(this.target.vel, since);
    const k = 1 - Math.exp(-dt * 8);
    if (this.position.distanceTo(predicted) > 500) this.position.copy(predicted);
    else this.position.lerp(predicted, k);
    this.quaternion.slerp(this.target.quat, k);

    this.group.position.copy(this.position);
    this.model.quaternion.copy(this.quaternion);

    // keep the model visible from afar: grow it once it would be smaller than ~36 px
    const distance = camera.position.distanceTo(this.position);
    const metresPerPixel = (2 * distance * Math.tan((camera.fov * DEG) / 2)) / window.innerHeight;
    this.model.scale.setScalar(Math.max(1, (metresPerPixel * 36) / 1.6));
    this.label.position.set(0, 1.2 * this.model.scale.x, 0);

    const selected = this.id === selectedId;
    const color = selected ? COLORS.selected : COLORS.vehicle;
    this.model.children[0].material.color.setHex(color);
    this.trailMaterial.color.setHex(selected ? COLORS.trailSelected : COLORS.trail);
    if (this.trailDirty && performance.now() - this.trailBuilt > 250) this.rebuildTrail();
    this.trail.visible = trailsOn && this.trailGeo.length >= 2;

    const d = this.data;
    const stale = (performance.now() - this.seen) / 1000 > STALE_SECONDS;
    this.label.userData.setText(`${d.sysid} · ${d.mode || "?"}${d.armed ? " · ARMED" : ""}${stale ? " · lost" : ""}`,
      stale ? "#ff9f0a" : selected ? "#f5b301" : "#ffffff");

    // line down to the ground
    const ll = toLatLng(this.position);
    const ground = terrainHeight(ll.lat, ll.lng);
    const pts = this.drop.geometry.attributes.position;
    pts.setXYZ(0, this.position.x, this.position.y, this.position.z);
    pts.setXYZ(1, this.position.x, ground ?? this.position.y, this.position.z);
    pts.needsUpdate = true;
    this.drop.geometry.computeBoundingSphere();
    this.drop.computeLineDistances();
    this.drop.visible = ground !== null && this.position.y - ground > 2;
  }

  dispose() {
    scene.remove(this.group, this.drop, this.trail);
    disposeObject(this.group);
    disposeObject(this.drop);
    this.trail.geometry.dispose();
    lineMaterials.delete(this.trailMaterial);
    this.trailMaterial.dispose();
  }
}

let home = null;

// Above mean sea level. Some links report no AMSL altitude; then use home plus the relative one.
function vehicleAltitude(d) {
  if (d.altasl && Math.abs(d.altasl) > 0.01) return d.altasl;
  if (home) return home.alt + d.alt;
  const ground = terrainHeight(d.lat, d.lng);
  return (ground ?? 0) + d.alt;
}

// ---------------------------------------------------------------- mission and home

let missionOn = true;
let missionDirty = false;
let missionKey = "";
let missionData = [];
const missionGroup = new THREE.Group();
scene.add(missionGroup);
let homeMarker = null;
let missionLineMaterial = null;

// MAV_CMD values below 95 are navigation commands; those with a position are drawn.
function isNavWithPosition(item) {
  return item.command < 95 && item.command !== 20 && (item.lat !== 0 || item.lng !== 0);
}

function waypointAltitude(item) {
  const homeAlt = home ? home.alt : 0;
  switch (item.frame) {
    case 0: case 5:  // global, absolute
      return item.alt;
    case 10: case 11: { // above terrain
      const ground = terrainHeight(item.lat, item.lng);
      return (ground ?? homeAlt) + item.alt;
    }
    default: // relative to home (3, 6) and the rest
      return homeAlt + item.alt;
  }
}

function rebuildMission() {
  missionDirty = false;
  while (missionGroup.children.length) {
    const c = missionGroup.children.pop();
    if (c.userData.sharedMaterial) c.geometry.dispose();
    else disposeObject(c);
  }
  missionGroup.visible = missionOn;
  if (!origin) return;

  const points = [];
  for (const item of missionData) {
    if (item.seq === 0 || !isNavWithPosition(item)) continue;
    const p = toLocal(item.lat, item.lng, waypointAltitude(item));
    points.push(p);

    const marker = new THREE.Mesh(new THREE.SphereGeometry(1.5, 16, 12),
      new THREE.MeshBasicMaterial({ color: COLORS.mission }));
    marker.position.copy(p);
    marker.userData.keepSize = 1.5;
    missionGroup.add(marker);

    const label = makeLabel(String(item.seq), "#ffeb3b");
    label.position.copy(p);
    label.userData.above = marker;
    missionGroup.add(label);

    const ground = terrainHeight(item.lat, item.lng);
    if (ground !== null && p.y - ground > 1) {
      const drop = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([p, new THREE.Vector3(p.x, ground, p.z)]),
        new THREE.LineBasicMaterial({ color: COLORS.mission, transparent: true, opacity: 0.45 }));
      missionGroup.add(drop);
    }
  }
  if (points.length > 1) {
    if (!missionLineMaterial) missionLineMaterial = wideLineMaterial(COLORS.mission, 3);
    const path = wideLine(points, missionLineMaterial);
    path.userData.sharedMaterial = true;
    missionGroup.add(path);
  }
}

function updateHome(h) {
  home = h && (h.lat || h.lng) ? h : null;
  if (!home || !origin) {
    if (homeMarker) homeMarker.visible = false;
    return;
  }
  if (!homeMarker) {
    homeMarker = new THREE.Group();
    const pin = new THREE.Group();
    const cone = new THREE.Mesh(new THREE.ConeGeometry(1.2, 4, 16), new THREE.MeshLambertMaterial({ color: COLORS.home }));
    cone.rotation.x = Math.PI;
    cone.position.y = 2;
    pin.add(cone);
    homeMarker.add(pin);
    const label = makeLabel("H", "#34c759");
    homeMarker.add(label);
    homeMarker.userData = { pin, label, keepSize: 4 };
    scene.add(homeMarker);
  }
  homeMarker.visible = true;
  toLocal(home.lat, home.lng, home.alt, homeMarker.position);
}

// ---------------------------------------------------------------- ADS-B

let trafficOn = true;
const traffic = new Map(); // id -> { group, label, seen }
const trafficGroup = new THREE.Group();
scene.add(trafficGroup);

function updateTraffic(list) {
  const now = performance.now();
  for (const a of list) {
    let t = traffic.get(a.id);
    if (!t) {
      const group = new THREE.Group();
      const arrow = new THREE.Mesh(new THREE.ConeGeometry(6, 22, 12), new THREE.MeshLambertMaterial({ color: COLORS.adsb[0] }));
      arrow.rotation.x = -Math.PI / 2; // point north (-z)
      const body = new THREE.Group();
      body.add(arrow);
      group.add(body);
      const label = makeLabel(a.id);
      label.position.y = 14;
      group.add(label);
      trafficGroup.add(group);
      t = { group, body, arrow, label };
      traffic.set(a.id, t);
    }
    t.seen = now;
    toLocal(a.lat, a.lng, a.alt, t.group.position);
    t.body.rotation.y = -a.heading * DEG;
    const color = COLORS.adsb[Math.max(0, Math.min(2, a.threat | 0))];
    t.arrow.material.color.setHex(color);
    const ground = terrainHeight(a.lat, a.lng);
    const agl = ground !== null ? ` · ${Math.round(a.alt - ground)} m AGL` : "";
    t.label.userData.setText(`${a.id} · ${Math.round(a.alt)} m${agl}`, "#" + color.toString(16).padStart(6, "0"));
  }
  for (const [id, t] of traffic) {
    if (now - t.seen > 15000) {
      trafficGroup.remove(t.group);
      disposeObject(t.group);
      traffic.delete(id);
    }
  }
  trafficGroup.visible = trafficOn;
}

// ---------------------------------------------------------------- re-origin

function reorigin(lat, lng) {
  const before = toLocal(lat, lng, 0);
  setOrigin(lat, lng);
  // everything drawn moves by the same offset; the view stays where it was
  camera.position.sub(before.setY(0));
  controls.target.sub(before);
  nearRing.clear();
  farRing.clear();
  for (const v of vehicles.values()) v.reorigin();
  missionDirty = true;
  updateHome(home);
}

// ---------------------------------------------------------------- camera

let follow = true;
let lastFollowPos = null;

function viewBehind(v, distance = 60) {
  const pos = v.position;
  const yaw = v.data ? v.data.yaw * DEG : 0;
  // behind and above, looking along the heading
  const back = new THREE.Vector3(-Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(distance);
  camera.position.copy(pos).add(back).add(new THREE.Vector3(0, distance * 0.45, 0));
  controls.target.copy(pos);
  lastFollowPos = pos.clone();
}

function viewOver(lat, lng, alt) {
  const p = toLocal(lat, lng, alt);
  controls.target.copy(p);
  camera.position.copy(p).add(new THREE.Vector3(0, 1200, 1600));
}

function followVehicle() {
  const v = vehicles.get(followId) || vehicles.get(selectedId);
  if (!follow || !v || !v.position) return;
  if (lastFollowPos) {
    const delta = v.position.clone().sub(lastFollowPos);
    camera.position.add(delta);
    controls.target.add(delta);
  } else {
    controls.target.copy(v.position);
  }
  lastFollowPos = v.position.clone();
}

// ---------------------------------------------------------------- data stream

let socket = null;
let lastFrame = 0;
let firstView = true;

function streamUrl() {
  const q = new URLSearchParams(location.search).get("ws");
  if (q) return q;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host || "127.0.0.1:56781"}/websocket/3d`;
}

function connect() {
  const url = streamUrl();
  try {
    socket = new WebSocket(url);
  } catch (e) {
    setConnection(false, "Cannot open " + url);
    setTimeout(connect, 2000);
    return;
  }
  socket.onopen = () => setConnection(true, "Connected to Mission Planner");
  socket.onmessage = (ev) => {
    try { onSnapshot(JSON.parse(ev.data)); } catch (e) { console.warn(e); }
  };
  socket.onclose = () => {
    setConnection(false, "Waiting for Mission Planner…");
    setTimeout(connect, 2000);
  };
  socket.onerror = () => socket.close();
}

function setConnection(ok, text) {
  ui.dot.className = "dot " + (ok ? "ok" : "bad");
  ui.conn.textContent = text;
  if (!ok) showMessage("Waiting for Mission Planner. Keep it running; this page reconnects by itself.");
}

function onSnapshot(s) {
  lastFrame = performance.now();
  const list = s.vehicles || [];

  // origin: the first position we learn of
  const anchor = list.find((v) => v.selected) || list[0] || (s.home && (s.home.lat || s.home.lng) ? s.home : null) ||
    (s.center && (s.center.lat || s.center.lng) ? s.center : null);
  if (!origin && anchor) setOrigin(anchor.lat, anchor.lng);
  if (!origin) {
    showMessage("Connected. No vehicle position, home or map position yet.");
    return;
  }

  updateHome(s.home);

  // vehicles
  const ids = new Set();
  for (const d of list) {
    ids.add(d.id);
    if (d.selected) selectedId = d.id;
    const v = vehicles.get(d.id);
    if (v) v.update(d);
    else vehicles.set(d.id, new VehicleView(d));
  }
  for (const [id, v] of vehicles) {
    // keep a lost vehicle for a while where it was last seen
    if (!ids.has(id) && (performance.now() - v.seen) / 1000 > 60) { v.dispose(); vehicles.delete(id); }
  }
  if (!followId || !vehicles.has(followId)) followId = selectedId;

  // mission
  const key = JSON.stringify(s.mission || []) + JSON.stringify(s.home || null);
  if (key !== missionKey) {
    missionKey = key;
    missionData = s.mission || [];
    missionDirty = true;
  }

  updateTraffic(s.adsb || []);

  if (list.length === 0) {
    showMessage("Connected. No vehicle with a position yet: showing " + (s.home ? "home" : "the map's position") + ".");
  } else {
    showMessage("");
  }

  if (firstView) {
    firstView = false;
    const v = vehicles.get(followId);
    if (v) viewBehind(v, 80);
    else viewOver(anchor.lat, anchor.lng, (terrainHeight(anchor.lat, anchor.lng) ?? 0) + (anchor.alt || 0));
  } else if (list.length === 0 && !vehicles.size && anchor && follow) {
    // no vehicle: follow the 2D map's centre
    const p = toLocal(anchor.lat, anchor.lng, controls.target.y);
    if (p.distanceTo(controls.target) > 50) {
      const delta = p.sub(controls.target);
      controls.target.add(delta);
      camera.position.add(delta);
    }
  }

  updateStatus(list);
  updateVehicleList(list);
}

function fmt(n, digits = 0) {
  return Number.isFinite(n) ? n.toFixed(digits) : "–";
}

function updateStatus(list) {
  const d = list.find((v) => v.id === followId) || list.find((v) => v.selected);
  if (!d) { ui.details.innerHTML = ""; return; }
  const ground = terrainHeight(d.lat, d.lng);
  const amsl = vehicleAltitude(d);
  const rows = [
    ["Vehicle", `${d.sysid} (${(d.type || "").replace(/_/g, " ").toLowerCase()})`],
    ["Mode", `${d.mode || "–"}${d.armed ? " · armed" : ""}`],
    ["Altitude", `${fmt(d.alt, 1)} m rel · ${fmt(amsl, 0)} m AMSL`],
    ["Above ground", ground !== null ? `${fmt(amsl - ground, 0)} m` : "–"],
    ["Ground speed", `${fmt(d.groundspeed, 1)} m/s`],
    ["Heading", `${fmt((d.yaw + 360) % 360, 0)}°`],
  ];
  ui.details.innerHTML = rows.map(([k, v]) => `<div class="row"><span class="k">${k}</span><span>${v}</span></div>`).join("");
}

function updateVehicleList(list) {
  if (list.length < 2) { ui.vehicles.style.display = "none"; return; }
  ui.vehicles.style.display = "flex";
  const html = list.map((d) =>
    `<button data-id="${d.id}" class="${d.id === followId ? "active" : ""}">${d.sysid} · ${d.mode || "?"}${d.selected ? " (selected)" : ""}</button>`).join("");
  if (ui.vehicles.innerHTML !== html) ui.vehicles.innerHTML = html;
}

ui.vehicles.addEventListener("click", (e) => {
  const id = e.target?.dataset?.id;
  if (!id) return;
  followId = id;
  setFollow(true);
  const v = vehicles.get(id);
  if (v) viewBehind(v, camera.position.distanceTo(controls.target));
});

// ---------------------------------------------------------------- toolbar

function toggle(id, initial, onChange) {
  const b = document.getElementById(id);
  let state = initial;
  b.setAttribute("aria-pressed", String(state));
  b.addEventListener("click", () => {
    state = !state;
    b.setAttribute("aria-pressed", String(state));
    onChange(state);
  });
  return (s) => { state = s; b.setAttribute("aria-pressed", String(s)); };
}

const setFollow = toggle("follow", true, (on) => { follow = on; lastFollowPos = null; });
// dragging the view to the side stops following
controls.addEventListener("start", () => { controls.userData = { dragging: true }; });
canvas.addEventListener("pointerdown", (e) => { if (e.button === 2 || e.shiftKey) { follow = false; setFollow(false); } });

toggle("imagery", true, (on) => { imageryOn = on; nearRing.setImagery(); farRing.setImagery(); });
toggle("mission", true, (on) => { missionOn = on; missionGroup.visible = on; if (homeMarker) homeMarker.visible = on && !!home; });
toggle("traffic", true, (on) => { trafficOn = on; trafficGroup.visible = on; });
toggle("trails", true, (on) => { trailsOn = on; });
document.getElementById("clear").addEventListener("click", () => { for (const v of vehicles.values()) v.clearTrail(); });
document.getElementById("top").addEventListener("click", () => {
  const d = Math.max(150, camera.position.distanceTo(controls.target));
  camera.position.copy(controls.target).add(new THREE.Vector3(0, d, 0.01));
});
document.getElementById("reset").addEventListener("click", () => {
  const v = vehicles.get(followId) || vehicles.get(selectedId);
  if (v) { setFollow(true); follow = true; viewBehind(v, 80); }
});

// ---------------------------------------------------------------- frame loop

const clock = new THREE.Clock();
let missionTimer = 0;

// Markers that should not vanish when far away: grow them past a minimum on-screen size.
function keepVisible(obj, metres, pixels = 14) {
  const distance = camera.position.distanceTo(obj.getWorldPosition(new THREE.Vector3()));
  const metresPerPixel = (2 * distance * Math.tan((camera.fov * DEG) / 2)) / window.innerHeight;
  const s = Math.max(1, (metresPerPixel * pixels) / metres);
  obj.scale.setScalar(s);
  return s;
}

function frame() {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, clock.getDelta());

  if (origin) {
    for (const v of vehicles.values()) v.animate(dt);
    followVehicle();

    // terrain follows the view
    const here = toLatLng(controls.target);
    nearRing.update(here.lat, here.lng);
    farRing.update(here.lat, here.lng);
    if (Math.hypot(controls.target.x, controls.target.z) > REORIGIN_METRES) reorigin(here.lat, here.lng);

    // terrain-relative waypoints settle as tiles load
    missionTimer += dt;
    if (missionDirty && missionTimer > 0.5) { missionTimer = 0; rebuildMission(); }

    for (const m of missionGroup.children) {
      if (m.userData.keepSize) keepVisible(m, m.userData.keepSize, 5);
      else if (m.userData.above) m.position.y = m.userData.above.position.y + 2.2 * m.userData.above.scale.y;
    }
    if (homeMarker) {
      const s = keepVisible(homeMarker.userData.pin, homeMarker.userData.keepSize);
      homeMarker.userData.label.position.y = 5 * s;
    }
    for (const t of traffic.values()) {
      const s = keepVisible(t.body, 22);
      t.label.position.y = 14 * s;
    }

    // the stream stopped although the socket is open
    if (lastFrame && performance.now() - lastFrame > 3000 && socket && socket.readyState === WebSocket.OPEN)
      setConnection(false, "No data from Mission Planner");
  }

  controls.update();
  renderer.render(scene, camera);
}

setConnection(false, "Connecting…");
connect();
frame();

// for debugging from the browser console
window.web3d = { THREE, scene, camera, controls, vehicles, nearRing, farRing, terrainHeight, toLatLng };
