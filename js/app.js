import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

/* ============================== state ============================== */
const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('aa3_' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('aa3_' + k, JSON.stringify(v)); } catch {} },
};
let DATA = null;                 // structures.json
const structByKey = new Map();   // sys|node -> record
const structBySanKey = new Map(); // sys|sanitizedNode -> record (three.js GLTFLoader renames nodes:
// spaces -> '_', and [ ] . : / are stripped; verified unique for all 2,821 structures)
const sanitizeNodeName = (s) => s.replace(/\s/g, '_').replace(/[\[\].:\/]/g, '');
const structById = [];
const systems = new Map();       // id -> runtime system state
let selected = null;             // selected structure record
let isolatedId = null;
let focusMode = store.get('focus', true);   // v2: selecting a structure ghosts everything else
let fasciaOn = store.get('fascia', false);  // v2: fascia is its own layer, off by default
let soloId = null, soloSysId = null, soloList = [], soloIdx = -1, soloCtx = false; // v2 study-alone mode
let studySeq = 0; // v3.1: sequence guard so a slow system load can't resurrect a superseded study view (last tap wins)
let soloGroupIds = null, soloGroupSys = null, soloGroupLabel = '', soloGroup = null; // v3: whole-organ group solo (e.g. heart)
let demo = null; // v3: active muscle-action demo state
const structState = new Map();   // id -> {hidden, faded}
const sysColors = store.get('colors_sys', {});
const structColors = store.get('colors_struct', {});
const notes = store.get('notes', {});
let marks = store.get('marks', []);
let settings = store.get('settings', { theme: 'classic', labels: false });
let smoothMode = store.get('smooth', false); // v3.2: budget-GPU mode (lower pixel ratio, no label occlusion)

const SYS_COLOR_CAT = { skeletal: 'bone', joints: 'ligament', muscular: 'muscle', cardiovascular: 'artery', nervous: 'nervous', lymphatic: 'lymph', visceral: 'organ' };
const PEEL_ORDER = ['muscular', 'visceral', 'cardiovascular', 'nervous', 'lymphatic', 'joints', 'skeletal'];

/* ============================== three setup ============================== */
const canvas = $('#gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
/* v3.2 interaction performance: the old build rendered at up to 2x device
   pixels AND kept recomputing label targets + occlusion raycasts while the
   user was pinching — on a Helio G81 that made zoom lag. Now: a lower base
   pixel-ratio cap, a further drop DURING any gesture (restored on release),
   and all label/occlusion/verify work pauses while interacting. */
let interacting = false, interactEndTimer = 0;
function basePixelRatio() { return smoothMode ? 1 : Math.min(window.devicePixelRatio || 1, 1.5); }
function gesturePixelRatio() { return smoothMode ? 0.8 : 1.0; }
renderer.setPixelRatio(basePixelRatio());
renderer.localClippingEnabled = true;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.005, 100);
camera.position.set(0.4, 1.25, 3.1);
const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0.92, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 0.04;
controls.maxDistance = 8;
controls.addEventListener('start', () => {
  interacting = true;
  clearTimeout(interactEndTimer);
  renderer.setPixelRatio(gesturePixelRatio());
});
controls.addEventListener('end', () => {
  clearTimeout(interactEndTimer);
  interactEndTimer = setTimeout(() => { interacting = false; renderer.setPixelRatio(basePixelRatio()); refreshLabelsSoon(); }, 200);
});
function setSmoothMode(on) {
  smoothMode = on; store.set('smooth', on);
  renderer.setPixelRatio(basePixelRatio());
  if (on) labelOccl.clear();
  const b = $('#smooth-state'); if (b) b.textContent = on ? 'on' : 'off';
  toast(on ? 'Smooth mode ON — lower render resolution, label occlusion off (easier zooming on budget phones)' : 'Smooth mode OFF — full quality');
}

const hemi = new THREE.HemisphereLight(0xfff4e6, 0x555566, 0.62);
scene.add(hemi);
const key = new THREE.DirectionalLight(0xfff0dd, 1.15); key.position.set(1.6, 2.6, 2.2); scene.add(key);
const fill = new THREE.DirectionalLight(0xdfe8ff, 0.4); fill.position.set(-2, 1, -1.6); scene.add(fill);
const rim = new THREE.DirectionalLight(0xcfe0ff, 0.8); rim.position.set(-1.2, 1.8, -2.4); scene.add(rim);
scene.add(new THREE.AmbientLight(0xffffff, 0.1));

const clipPlanes = {
  x: new THREE.Plane(new THREE.Vector3(-1, 0, 0), 10),
  y: new THREE.Plane(new THREE.Vector3(0, -1, 0), 10),
  z: new THREE.Plane(new THREE.Vector3(0, 0, -1), 10),
};
const allClipPlanes = [clipPlanes.x, clipPlanes.y, clipPlanes.z];

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize); resize();

/* ============================== helpers ============================== */
function toast(msg, ms = 2400) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), ms);
}
function showLoading(txt) { $('#loading-text').textContent = txt; $('#loading').classList.remove('hidden'); }
function hideLoading() { $('#loading').classList.add('hidden'); }
function catColor(cat, sysId) {
  const c = (cat && DATA.categories[cat]) || DATA.categories[SYS_COLOR_CAT[sysId]] || { color: [0.7, 0.7, 0.7] };
  const col = new THREE.Color(c.color[0], c.color[1], c.color[2]);
  if (cat === 'bone') col.multiplyScalar(0.82); // deeper tone so bones read against light backgrounds
  return col;
}
function bboxCenter(rec) { const b = rec.bbox; return new THREE.Vector3((b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2); }
function bboxDiag(rec) { const b = rec.bbox; return Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]); }
function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

/* camera fly-to tween */
let tween = null;
function flyTo(center, dist = 0.7, dur = 0.9) {
  const dir = camera.position.clone().sub(controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(0.35, 0.25, 1);
  dir.normalize();
  tween = { t: 0, dur, fromP: camera.position.clone(), toP: center.clone().add(dir.multiplyScalar(dist)), fromT: controls.target.clone(), toT: center.clone() };
}
canvas.addEventListener('pointerdown', () => { tween = null; }, { passive: true });

/* ============================== model loading ============================== */
const draco = new DRACOLoader();
draco.setDecoderPath('./js/lib/draco/');
draco.setDecoderConfig({ type: 'wasm' });
const loader = new GLTFLoader();
loader.setDRACOLoader(draco);

function hash01(id) { let h = 2166136261; const s = String(id); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return ((h >>> 0) % 1000) / 1000; }
/* v2: Anatomyka-style per-organ colours (checked against name + base name) */
const ORGAN_COLORS = [
  [/liver|hepatic/, '#5a281c'], [/gallbladder|biliary/, '#4e7a3a'], [/spleen|splenic/, '#6e2f45'],
  [/kidney|renal/, '#7a2e2a'], [/adrenal|suprarenal/, '#d9a441'], [/pancreas/, '#d9b380'],
  [/stomach|gastric/, '#c08585'], [/duodenum|jejunum|ileum|small intestine/, '#cf9a86'],
  [/colon|appendix|rectum|anal canal|large intestine|cecum|caecum/, '#bd8563'],
  [/esophagus|oesophagus/, '#c98f7d'], [/lung|pulmon/, '#ab8288'], [/thymus/, '#cbb59e'],
  [/urinary bladder/, '#cfa96a'], [/prostate/, '#b98a6a'], [/uterus|uterine/, '#c47f7f'], [/ovary|ovarian/, '#d3a08c'],
  [/heart|cardiac|atrium|ventricle|myocard/, '#7e2c2c'], [/pericard/, '#d8cfc0'],
  [/tongue|lingual/, '#c26d6d'], [/pharynx|larynx|trachea|bronch/, '#c08570'],
  [/thyroid/, '#a5503c'], [/parotid|salivary|submandibular gland|sublingual gland/, '#d0a172'],
  [/testis|testicle|epididym|penis|scrot/, '#caa186'],
];
/* v3.2: the heart group's great vessels get muted anatomical tones (the raw
   category colours — bright red arteries / bright blue veins — made the
   heart look like a toy). Filled by buildGroups(). */
const HEART_ART_IDS = new Set(), HEART_VEIN_IDS = new Set(), HEART_ALL_IDS = new Set();
function meshBaseColor(rec) {
  const sc = structColors[rec.id];
  if (sc) return new THREE.Color(sc);
  if (HEART_VEIN_IDS.has(rec.id)) return new THREE.Color('#5f6f95');
  if (HEART_ART_IDS.has(rec.id)) return new THREE.Color('#9c2b2e');
  const yc = sysColors[rec.sys];
  if (yc) return new THREE.Color(yc);
  if (rec.cat === 'organ') {
    const nm = (rec.n + ' ' + rec.base).toLowerCase();
    for (const [re, hex] of ORGAN_COLORS) if (re.test(nm)) return new THREE.Color(hex);
  }
  const c = catColor(rec.cat, rec.sys);
  if (rec.cat === 'muscle' && !rec.fas) c.offsetHSL(0.004, 0.07, -0.05); // richer deep red for muscle bellies
  return c;
}
/* v2: per-structure material tuning — slight hue variation so neighbouring
   muscles/organs read as separate 3D forms; fascia stays matte. */
function tuneMaterial(mesh, rec) {
  if (structColors[rec.id]) return;
  if (rec.cat === 'muscle' && !rec.fas) {
    mesh.material.color.offsetHSL((hash01(rec.id) - 0.5) * 0.02, (hash01(rec.id + 's') - 0.5) * 0.10, (hash01(rec.id + 'l') - 0.5) * 0.07);
    mesh.material.roughness = 0.44;
  } else if (rec.cat === 'organ') {
    mesh.material.color.offsetHSL(0, 0, (hash01(rec.id + 'l') - 0.5) * 0.06);
    mesh.material.roughness = 0.6;
  } else if (rec.fas) {
    mesh.material.roughness = 0.72;
  }
}

/* v3.2 organic surface texture: the dataset GLBs carry no UV maps, so flat
   colour + smooth shading made organs read as plastic. We generate a small
   tileable value-noise canvas once and use it as bump + roughness variation;
   because there are no UVs, each organ mesh gets box-projected UVs from its
   own positions/normals at load. Subtle on purpose — study app, not horror. */
let _noiseTex = null;
function noiseTexture() {
  if (_noiseTex) return _noiseTex;
  const S = 256;
  const c = document.createElement('canvas'); c.width = c.height = S;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);
  const octaves = [];
  for (const g of [4, 8, 16, 32]) {
    const arr = new Float32Array(g * g);
    for (let i = 0; i < arr.length; i++) arr[i] = Math.random();
    octaves.push({ g, arr, amp: 0.5 / (g / 4) });
  }
  const sample = (o, x, y) => {
    const fx = x * o.g, fy = y * o.g;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy, sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const w = (i, j) => o.arr[(((j % o.g) + o.g) % o.g) * o.g + (((i % o.g) + o.g) % o.g)];
    return (w(ix, iy) * (1 - sx) + w(ix + 1, iy) * sx) * (1 - sy) + (w(ix, iy + 1) * (1 - sx) + w(ix + 1, iy + 1) * sx) * sy;
  };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let v = 0, tot = 0;
    for (const o of octaves) { v += sample(o, x / S, y / S) * o.amp; tot += o.amp; }
    v /= tot;
    const g8 = Math.round(96 + v * 130); // mid-grey band: bump relief + roughness swing
    const k = (y * S + x) * 4;
    img.data[k] = img.data[k + 1] = img.data[k + 2] = g8; img.data[k + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  _noiseTex = new THREE.CanvasTexture(c);
  _noiseTex.wrapS = _noiseTex.wrapT = THREE.RepeatWrapping;
  return _noiseTex;
}
function ensureBoxUV(geo) {
  if (!geo || !geo.attributes || !geo.attributes.position || !geo.attributes.normal || geo.attributes.uv) return;
  const pos = geo.attributes.position, nor = geo.attributes.normal;
  const uv = new Float32Array(pos.count * 2);
  const S = 16; // one noise tile ≈ every 6 cm of surface
  for (let i = 0; i < pos.count; i++) {
    const nx = Math.abs(nor.getX(i)), ny = Math.abs(nor.getY(i)), nz = Math.abs(nor.getZ(i));
    let u, v;
    if (nx >= ny && nx >= nz) { u = pos.getZ(i); v = pos.getY(i); }
    else if (ny >= nz) { u = pos.getX(i); v = pos.getZ(i); }
    else { u = pos.getX(i); v = pos.getY(i); }
    uv[i * 2] = u * S; uv[i * 2 + 1] = v * S;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}
function surfaceTextureApplies(rec) { return rec.cat === 'organ' || HEART_ALL_IDS.has(rec.id); }
function applySurfaceTexture(mesh, rec) {
  if (!surfaceTextureApplies(rec)) return;
  ensureBoxUV(mesh.geometry);
  const tex = noiseTexture();
  mesh.material.bumpMap = tex;
  mesh.material.bumpScale = 0.5;
  mesh.material.roughnessMap = tex;
  mesh.material.roughness = Math.min(1, mesh.material.roughness * 1.55);
}

function applyMeshState(mesh) {
  const rec = mesh.userData.rec; if (!rec) return;
  const sys = systems.get(rec.sys);
  const st = structState.get(rec.id);
  const isSel = selected && rec.id === selected.id;
  let op = sys.opacity * (sys.peelOp == null ? 1 : sys.peelOp);
  if (st && st.faded && !isSel) op *= 0.13;
  let vis = !(st && st.hidden);
  let ghost = false;
  if (demo) {
    // v3 action demo: moving segment full, joint neighbourhood faint ghost, rest hidden
    if (demo.moving.has(rec.id) || (demo.rec && rec.id === demo.rec.id)) { op = 1; ghost = false; }
    else if (demo.statics.has(rec.id)) { op = 0.38; ghost = true; }
    else vis = false;
  } else if (soloId != null || soloGroupIds != null) {
    // study-alone / organ group: only the studied structure(s) (plus optional faint system context)
    const inSolo = soloGroupIds != null ? soloGroupIds.has(rec.id) : rec.id === soloId;
    if (inSolo) { /* full opacity */ }
    else if (soloCtx && rec.sys === (soloGroupIds != null ? soloGroupSys : soloSysId)) { op = Math.min(op, 0.07); ghost = true; }
    else vis = false;
  } else {
    if (isolatedId != null && rec.id !== isolatedId) vis = false;
    // focus mode: a selection ghosts everything else so it can never be covered
    if (vis && focusMode && selected && !isSel) { op = Math.min(op, 0.10); ghost = true; }
  }
  // fascia layer off by default — but a structure the user explicitly opened
  // (solo study / whole-structure group / selected / isolated) must ALWAYS show
  const inSoloNow = soloGroupIds != null ? soloGroupIds.has(rec.id) : (soloId != null && rec.id === soloId);
  if (rec.fas && !fasciaOn && !inSoloNow && !isSel && isolatedId !== rec.id) vis = false;
  mesh.userData.ghosted = ghost;
  mesh.material.opacity = op;
  mesh.material.transparent = op < 0.999;
  mesh.material.depthWrite = op >= 0.999;
  mesh.visible = vis;
}
function refreshSystem(sys) { if (sys.group) sys.group.traverse(o => { if (o.isMesh) applyMeshState(o); }); }

function loadSystem(id) {
  const sys = systems.get(id);
  if (sys.loaded) return Promise.resolve(sys);
  if (sys.loadPromise) return sys.loadPromise; // v3.1: concurrent callers await the SAME in-flight load
  sys.loadPromise = loadSystemNow(id).finally(() => { sys.loadPromise = null; });
  return sys.loadPromise;
}
async function loadSystemNow(id) {
  const sys = systems.get(id);
  sys.loading = true;
  showLoading('Loading ' + sys.label + '…');
  try {
    const glbBuf = await (await fetch('models/' + id + '.glb')).arrayBuffer();
    const gltf = await loader.parseAsync(glbBuf, '');
    const group = gltf.scene;
    group.traverse(o => {
      if (!o.isMesh) return;
      let n = o, rec = null;
      while (n && !rec) { rec = structBySanKey.get(id + '|' + n.name) || structByKey.get(id + '|' + n.name) || null; n = n.parent; }
      if (!rec) { o.visible = false; return; }
      o.material = o.material.clone();
      // v3.1: anatomical sheets (fascia, septa, membranes, pleura…) are
      // single-layer surfaces — from behind, a FrontSide material renders
      // NOTHING (backface culled), so a soloed septum showed an empty scene.
      if (rec.fas || /fascia|septum|septa|membrane|aponeurosis|pleura|peritoneum|meninx|dura/.test(rec.n.toLowerCase())) o.material.side = THREE.DoubleSide;
      o.material.color.copy(meshBaseColor(rec));
      o.material.roughness = 0.58; o.material.metalness = 0.04;
      tuneMaterial(o, rec);
      applySurfaceTexture(o, rec);
      o.material.clippingPlanes = allClipPlanes;
      o.userData.rec = rec;
      rec.meshes.push(o);
      applyMeshState(o);
    });
    // v3.1 FLATTEN: the GLB node trees nest child structures under parent
    // structures (e.g. popliteal artery under femoral artery). three.js
    // visibility is hierarchical — a hidden parent hides its whole subtree,
    // so soloing a child structure showed an EMPTY scene (its parent was
    // correctly non-solo/invisible). Reparent every claimed mesh to the
    // system root, preserving world transforms, so the flat per-record
    // visibility model is exact.
    group.updateMatrixWorld(true);
    for (const rec of structById) {
      if (!rec || rec.sys !== id) continue;
      for (const m of rec.meshes) group.attach(m);
    }
    group.visible = sys.visible;
    scene.add(group);
    sys.group = group;
    await verifyGeometry(id, glbBuf); // v3.1: self-healing load — see below
    sys.loaded = true;
  } catch (e) {
    console.error('load failed', id, e);
    toast('Could not load ' + sys.label);
  }
  sys.loading = false;
  hideLoading();
  updateChips(); buildSystemsList(); refreshLabelsSoon();
  return sys;
}

/* v3.1 verify-and-repair: the parallel Draco worker pool can hand a mesh the
   WRONG decoded geometry (proven in testing: e.g. the femoral artery mesh
   holding another vessel's geometry — invisible at its own camera target,
   while app state claimed it visible). A single sequential decode is always
   correct, so after each system loads we check every mesh against a
   build-time fingerprint (vertex count + local bbox per primitive, in
   data/geomfp.json) and re-decode any mismatch one-by-one. */
const geomReports = {};
let geomFpPromise = null, repairDraco = null;
function geomFp() {
  if (!geomFpPromise) geomFpPromise = fetch('data/geomfp.json').then(r => r.json()).catch(() => null);
  return geomFpPromise;
}
function geomMatches(geo, f) {
  const p = geo && geo.attributes && geo.attributes.position;
  if (!p || p.count !== f.count) return false;
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  for (let k = 0; k < 3; k++) {
    if (Math.abs(bb.min.getComponent(k) - f.min[k]) > 0.0025) return false;
    if (Math.abs(bb.max.getComponent(k) - f.max[k]) > 0.0025) return false;
  }
  return true;
}
async function verifyGeometry(sysId, glbBuf) {
  const rep = { checked: 0, mismatched: 0, repaired: 0, unrepaired: 0 };
  geomReports[sysId] = rep;
  try {
    const fpAll = await geomFp();
    const fp = fpAll && fpAll[sysId];
    if (!fp) return rep;
    const dv = new DataView(glbBuf);
    const jsonLen = dv.getUint32(12, true);
    const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(glbBuf, 20, jsonLen)));
    const binOff = 20 + jsonLen + 8;
    for (const rec of structById) {
      if (!rec || rec.sys !== sysId) continue;
      while (interacting) await new Promise(r => setTimeout(r, 120)); // v3.2: never steal frames from a gesture
      const exp = fp[rec.id];
      if (!exp) continue;
      if (rec.meshes.length !== exp.length) { rep.mismatched++; console.warn('geom count mismatch', rec.n, rec.meshes.length, '!=', exp.length); }
      const n = Math.min(rec.meshes.length, exp.length);
      for (let i = 0; i < n; i++) {
        const mesh = rec.meshes[i], f = exp[i];
        rep.checked++;
        if (geomMatches(mesh.geometry, f)) continue;
        rep.mismatched++;
        let ok = false;
        for (let attempt = 0; attempt < 2 && !ok; attempt++) {
          try {
            if (!repairDraco) {
              repairDraco = new DRACOLoader();
              repairDraco.setDecoderPath('./js/lib/draco/');
              repairDraco.setDecoderConfig({ type: 'wasm' });
              repairDraco.setWorkerLimit(1);
            }
            const bv = gltf.bufferViews[f.bv];
            const bytes = glbBuf.slice(binOff + (bv.byteOffset || 0), binOff + (bv.byteOffset || 0) + bv.byteLength);
            const geo = await new Promise((res, rej) => repairDraco.decodeDracoFile(bytes, res, f.ids, f.types, THREE.LinearSRGBColorSpace, rej));
            if (geomMatches(geo, f)) { if (surfaceTextureApplies(rec)) ensureBoxUV(geo); mesh.geometry = geo; ok = true; }
          } catch (e) { console.warn('geom repair failed', rec.n, e); }
        }
        if (ok) rep.repaired++; else rep.unrepaired++;
      }
    }
  } catch (e) { console.warn('verifyGeometry failed', sysId, e); }
  if (rep.mismatched) console.warn('geometry verify', sysId, JSON.stringify(rep));
  return rep;
}

async function ensureVisible(id) {
  const sys = systems.get(id);
  await loadSystem(id);
  if (!sys.visible) { sys.visible = true; if (sys.group) sys.group.visible = true; updateChips(); buildSystemsList(); }
}

/* ============================== selection ============================== */
function clearHighlight() {
  if (!selected) return;
  for (const m of selected.meshes) { m.material.emissive.setHex(0x000000); m.material.emissiveIntensity = 1; }
}
function highlight(rec) {
  for (const m of rec.meshes) { m.material.emissive.setHex(0xff8c1a); m.material.emissiveIntensity = 0.55; }
}
function select(rec, openSheetUI = true) {
  clearHighlight();
  selected = rec;
  if (rec) {
    highlight(rec);
    if (rec.bbox) flyTo(bboxCenter(rec), Math.max(0.14, bboxDiag(rec) * 2.1));
    if (openSheetUI) fillSheet(rec);
  }
  // focus ghosting is scene-wide: refresh every loaded system
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);
  updateFocusUI();
  refreshLabelsSoon();
}

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pDown = null;
canvas.addEventListener('pointerdown', e => { pDown = { x: e.clientX, y: e.clientY, t: performance.now() }; });
canvas.addEventListener('pointerup', e => {
  if (!pDown) return;
  const dx = e.clientX - pDown.x, dy = e.clientY - pDown.y;
  const dt = performance.now() - pDown.t;
  pDown = null;
  if (dx * dx + dy * dy > 42 || dt > 450) return;
  if (demo) return; // v3: taps are ignored while a movement demo is playing
  pointer.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(scene.children, true);
  for (const h of hits) {
    if (h.object.isMesh && h.object.visible && !h.object.userData.ghosted && h.object.userData.rec) {
      if (dissectMode) { // v3.2: in dissection mode a tap removes, never selects
        if (soloId != null || soloGroupIds != null) { toast('Exit study mode (✕ Exit) before dissecting the full body'); return; }
        const rec = h.object.userData.rec;
        if (dissectRecords([rec], cap(rec.n))) toast('Dissected: ' + cap(rec.n) + ' — ' + dissectedIds().size + ' removed');
        return;
      }
      if (quiz.active) { /* taps ignored during quiz */ return; }
      select(h.object.userData.rec);
      openSheet('sheet');
      return;
    }
  }
});

/* ============================== structure sheet ============================== */
const PALETTE = ['#e2574c', '#e8862e', '#e8c832', '#5da85f', '#2e8bc7', '#7a5fd0', '#e87ab0', '#f2ede2'];
function fillSheet(rec) {
  $('#sheet-crumb').textContent = rec.crumb.join('  ›  ');
  $('#sheet-name').textContent = rec.n;
  $('#sheet-latin').textContent = rec.la ? 'Latin: ' + rec.la : '';
  const catLabel = rec.cat ? (DATA.categories[rec.cat]?.label || rec.cat) : 'Structure';
  $('#sheet-chips').innerHTML = '';
  for (const t of [systems.get(rec.sys).label, catLabel, rec.region || '', rec.side ? cap(rec.side) + ' side' : 'Midline']) {
    if (!t) continue;
    const s = document.createElement('span'); s.className = 'tag'; s.textContent = t; $('#sheet-chips').appendChild(s);
  }
  $('#sheet-def').textContent = rec.def || 'No description is included in the open dataset for this structure yet. Its name, Latin term and position are shown above.';
  // v3.1: whole-structure context — this record is one part of a bigger whole
  const gBox = $('#sheet-group');
  const grp = groupOf(rec), par = parentOf(rec);
  if (grp || par) {
    gBox.classList.remove('hidden');
    if (grp) {
      const shownWhole = soloGroupIds != null && soloGroupIds.has(rec.id);
      $('#sheet-group-txt').textContent = 'Part of: ' + grp.plain + ' — ' + grp.parts.length + ' parts.' + (shownWhole ? ' The whole ' + (grp.kind || 'structure') + ' is shown above.' : '');
      $('#act-whole').textContent = '🧩 Show whole ' + grp.plain;
      $('#act-whole').onclick = () => studyGroup(grp).then(ok => { if (ok) openPartsSheet(grp); });
      $('#act-partonly').textContent = 'Show this part only';
      $('#act-partonly').onclick = () => studyAlone(rec);
    } else {
      $('#sheet-group-txt').textContent = 'This is one segment of the ' + cap(par.n) + '. The whole organ is a separate structure with its own complete model.';
      $('#act-whole').textContent = '🧩 Show whole ' + cap(par.n);
      $('#act-whole').onclick = () => studyAlone(par);
      $('#act-partonly').textContent = 'Study this segment alone';
      $('#act-partonly').onclick = () => studyAlone(rec);
    }
  } else gBox.classList.add('hidden');
  // v3.2: See inside + internal parts list
  const ib = $('#act-inside');
  if (canSeeInside(rec)) {
    ib.classList.remove('hidden');
    ib.onclick = () => {
      const t = insideTargetsFor(rec);
      const mine = insideView && t && t.recs.every(r => insideView.ids.has(r.id));
      if (mine) exitInside(); else seeInside(rec);
    };
  } else ib.classList.add('hidden');
  updateInsideUI();
  const pBox = $('#sheet-parts'), pList = $('#sheet-parts-list'), pH = $('#sheet-parts-h');
  const grp2 = groupOf(rec), kids = childrenOf(rec);
  let pItems = null, pTitle = '';
  if (grp2) { pItems = [...grp2.core, ...grp2.extras]; pTitle = 'Parts of the ' + grp2.plain; }
  else if (kids.length) { pItems = kids; pTitle = 'Internal parts'; }
  if (pItems && pItems.length) {
    pBox.classList.remove('hidden'); pH.textContent = pTitle; pList.innerHTML = '';
    for (const r of pItems) pList.appendChild(partRow(r, rec.id));
  } else pBox.classList.add('hidden');
  // v2: muscle attachments (origin / insertion / action / nerve) where Wikipedia has them
  const attBox = $('#sheet-att');
  if (rec.att) {
    attBox.classList.remove('hidden');
    const attRows = $('#att-rows'); attRows.innerHTML = '';
    for (const [k, v] of [['Origin', rec.att.o], ['Insertion', rec.att.i], ['Action', rec.att.a], ['Nerve supply', rec.att.n]]) {
      if (!v) continue;
      const d = document.createElement('div'); d.className = 'att-row';
      const sk = document.createElement('span'); sk.textContent = k;
      const pv = document.createElement('p'); pv.textContent = v;
      d.append(sk, pv); attRows.appendChild(d);
    }
    $('#att-src').textContent = 'Attachment data from Wikipedia: “' + (rec.att.src || rec.base) + '” (fetched at build time — the app is fully offline).';
  } else attBox.classList.add('hidden');
  $('#act-focusmode').classList.toggle('active', focusMode);
  const noteEl = $('#sheet-note');
  noteEl.value = notes[rec.id] || '';
  noteEl.oninput = () => { notes[rec.id] = noteEl.value; store.set('notes', notes); };
  const st = structState.get(rec.id) || {};
  $('#act-fade').classList.toggle('active', !!st.faded);
  $('#act-isolate').classList.toggle('active', isolatedId === rec.id);
  // colours
  const row = $('#sheet-colors'); row.innerHTML = '';
  const lt = document.createElement('span'); lt.className = 'lbl-txt'; lt.textContent = 'Colour:'; row.appendChild(lt);
  for (const hex of PALETTE) {
    const b = document.createElement('button'); b.className = 'sw'; b.style.background = hex; b.title = hex;
    b.onclick = () => setStructColor(rec, hex);
    row.appendChild(b);
  }
  const ci = document.createElement('input'); ci.type = 'color'; ci.value = structColors[rec.id] || '#e2574c';
  ci.oninput = () => setStructColor(rec, ci.value);
  row.appendChild(ci);
  const rs = document.createElement('button'); rs.className = 'mini'; rs.textContent = 'Reset';
  rs.onclick = () => setStructColor(rec, null);
  row.appendChild(rs);
  renderMoves(rec); // v3: action chips / joint movement demos
}
function setStructColor(rec, hex) {
  if (hex) structColors[rec.id] = hex; else delete structColors[rec.id];
  store.set('colors_struct', structColors);
  for (const m of rec.meshes) { m.material.color.copy(meshBaseColor(rec)); tuneMaterial(m, rec); }
  if (selected === rec) highlight(rec);
}

/* ============================== v2: focus mode & fascia layer ============================== */
function setFocusMode(on) {
  focusMode = on; store.set('focus', on);
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);
  updateFocusUI();
  toast('Focus mode ' + (on ? 'ON — everything except your selection fades to a faint ghost' : 'OFF — full context shown'));
}
function updateFocusUI() {
  const b = $('#btn-focus');
  if (b) { b.textContent = '◎ Focus: ' + (focusMode ? 'On' : 'Off'); b.classList.toggle('on', focusMode); }
  const s = $('#act-focusmode');
  if (s) s.classList.toggle('active', focusMode);
}
function setFascia(on) {
  fasciaOn = on; store.set('fascia', on);
  const ms = systems.get('muscular');
  if (ms && ms.loaded) refreshSystem(ms);
  updateFasciaUI(); refreshLabelsSoon();
  toast('Fascia layer ' + (on ? 'ON' : 'OFF'));
}
function updateFasciaUI() { const b = $('#fascia-toggle'); if (b) b.textContent = 'Fascia: ' + (fasciaOn ? 'On' : 'Off'); }
$('#btn-focus').onclick = () => setFocusMode(!focusMode);
$('#act-focusmode').onclick = () => setFocusMode(!focusMode);
$('#fascia-toggle').onclick = () => setFascia(!fasciaOn);

$('#act-study').onclick = () => { if (selected) studyAlone(selected); };
$('#act-isolate').onclick = () => {
  if (!selected) return;
  if (soloId != null) { clearSolo(); for (const sys of systems.values()) if (sys.loaded) refreshSystem(sys); }
  isolatedId = isolatedId === selected.id ? null : selected.id;
  for (const sys of systems.values()) refreshSystem(sys);
  $('#act-isolate').classList.toggle('active', isolatedId === selected.id);
  toast(isolatedId != null ? 'Isolated: ' + cap(selected.n) : 'Showing all structures');
  refreshLabelsSoon();
};
$('#act-hide').onclick = () => {
  if (!selected) return;
  const rec = selected;
  const st = structState.get(rec.id) || {}; st.hidden = true; structState.set(rec.id, st);
  for (const m of rec.meshes) applyMeshState(m);
  toast('Hidden: ' + cap(rec.n) + ' — Reset view brings it back');
  select(null); closeSheets(); refreshLabelsSoon();
};
$('#act-fade').onclick = () => {
  if (!selected) return;
  const st = structState.get(selected.id) || {};
  st.faded = !st.faded; structState.set(selected.id, st);
  for (const m of selected.meshes) applyMeshState(m);
  $('#act-fade').classList.toggle('active', st.faded);
  if (selected) highlight(selected);
};
$('#act-speak').onclick = () => { if (selected) speakName(selected.n + (selected.la ? '. Latin: ' + selected.la : '')); };
$('#act-focus').onclick = () => { if (selected) flyTo(bboxCenter(selected), Math.max(0.14, bboxDiag(selected) * 2.4)); };
$('#act-bookmark').onclick = () => {
  if (!selected) return;
  saveView(cap(selected.n) + ' — focused view', selected.id);
};

function speakName(text) {
  if (window.AndroidBridge && AndroidBridge.speak) { AndroidBridge.speak(text); return; }
  if ('speechSynthesis' in window) {
    speechSynthesis.cancel();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  } else toast('Speech is not available on this device');
}

/* ============================== sheets & nav ============================== */
const SHEETS = ['sheet', 'systems-sheet', 'search-sheet', 'section-sheet', 'quiz-sheet', 'learn-sheet', 'marks-sheet', 'more-sheet', 'browse-sheet', 'parts-sheet', 'dissect-sheet'];
function closeSheets() { for (const id of SHEETS) $('#' + id).classList.add('hidden'); document.querySelectorAll('#bottombar button').forEach(b => b.classList.remove('active')); }
function openSheet(id) {
  const wasOpen = !$('#' + id).classList.contains('hidden');
  closeSheets();
  if (!wasOpen) {
    $('#' + id).classList.remove('hidden');
    if (id === 'browse-sheet') renderBrowse();
    document.querySelectorAll('#bottombar button').forEach(b => b.classList.toggle('active', b.dataset.open === id));
  }
}
document.querySelectorAll('[data-open]').forEach(b => b.onclick = () => openSheet(b.dataset.open));
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => { $('#' + b.dataset.close).classList.add('hidden'); document.querySelectorAll('#bottombar button').forEach(x => x.classList.remove('active')); });
$('#btn-about').onclick = () => $('#about').classList.remove('hidden');

/* ============================== systems UI ============================== */
function sysColorHex(sysId) {
  if (sysColors[sysId]) return sysColors[sysId];
  const c = catColor(null, sysId);
  return '#' + c.getHexString();
}
function updateChips() {
  const wrap = $('#syschips'); wrap.innerHTML = '';
  for (const sys of systems.values()) {
    const chip = document.createElement('button');
    chip.className = 'chip' + (sys.loaded && sys.visible ? ' on' : '');
    chip.innerHTML = '<span class="dot" style="background:' + sysColorHex(sys.id) + '"></span>' + sys.label.replace(' System', '').replace(' & Viscera', '');
    chip.onclick = async () => {
      if (!sys.loaded) { await loadSystem(sys.id); sys.visible = true; if (sys.group) sys.group.visible = true; }
      else { sys.visible = !sys.visible; if (sys.group) sys.group.visible = sys.visible; }
      updateChips(); buildSystemsList(); refreshLabelsSoon();
    };
    wrap.appendChild(chip);
  }
}
function buildSystemsList() {
  const list = $('#systems-list'); list.innerHTML = '';
  for (const sys of systems.values()) {
    const row = document.createElement('div'); row.className = 'sysrow';
    const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = sysColorHex(sys.id);
    dot.title = 'Cycle colour'; dot.style.cursor = 'pointer';
    dot.onclick = () => cycleSysColor(sys);
    const nm = document.createElement('div'); nm.className = 'nm';
    nm.innerHTML = '<b>' + sys.label + '</b><small>' + sys.count + ' structures' + (sys.loaded ? '' : ' · tap 👁 to load') + '</small>';
    const op = document.createElement('input'); op.type = 'range'; op.min = 0; op.max = 100; op.value = Math.round(sys.opacity * 100);
    op.title = 'Opacity';
    op.oninput = async () => { await loadSystem(sys.id); sys.opacity = op.value / 100; refreshSystem(sys); refreshLabelsSoon(); };
    const eye = document.createElement('button'); eye.textContent = sys.visible ? '👁' : '🚫'; eye.className = sys.visible ? '' : 'off';
    eye.onclick = async () => {
      if (!sys.loaded) { await loadSystem(sys.id); sys.visible = true; if (sys.group) sys.group.visible = true; }
      else { sys.visible = !sys.visible; if (sys.group) sys.group.visible = sys.visible; }
      updateChips(); buildSystemsList(); refreshLabelsSoon();
    };
    row.append(dot, nm, op, eye);
    list.appendChild(row);
  }
}
function cycleSysColor(sys) {
  const cur = sysColors[sys.id];
  const i = cur ? PALETTE.indexOf(cur) : -1;
  const next = PALETTE[(i + 1) % PALETTE.length];
  sysColors[sys.id] = next; store.set('colors_sys', sysColors);
  if (sys.group) sys.group.traverse(o => { if (o.isMesh && o.userData.rec) { o.material.color.copy(meshBaseColor(o.userData.rec)); tuneMaterial(o, o.userData.rec); } });
  if (selected) highlight(selected);
  updateChips(); buildSystemsList();
  toast(sys.label + ' colour: ' + next);
}
$('#sys-all-on').onclick = async () => { for (const sys of systems.values()) { await loadSystem(sys.id); sys.visible = true; if (sys.group) sys.group.visible = true; } updateChips(); buildSystemsList(); refreshLabelsSoon(); };
$('#sys-all-off').onclick = () => { for (const sys of systems.values()) { sys.visible = false; if (sys.group) sys.group.visible = false; } updateChips(); buildSystemsList(); refreshLabelsSoon(); };
$('#sys-reset').onclick = () => resetView();
function resetView() {
  clearSolo();
  if (dissectMode) setDissectMode(false);
  dissectStack.length = 0; // Reset view restores everything dissected, too
  isolatedId = null; structState.clear();
  updateDissectUI();
  for (const sys of systems.values()) { sys.opacity = 1; sys.peelOp = null; refreshSystem(sys); }
  $('#peel').value = 0;
  for (const k of ['x', 'y', 'z']) { $('#clip-' + k + '-on').checked = false; $('#clip-' + k).value = 100; updateClip(); }
  select(null);
  camera.position.set(0.4, 1.25, 3.1); controls.target.set(0, 0.92, 0); tween = null;
  toast('View reset');
  refreshLabelsSoon();
}
function setAnatomicalView(view) {
  const target = new THREE.Vector3(0, 0.92, 0);
  const positions = {
    anterior: new THREE.Vector3(0, 0.92, 3.1),
    posterior: new THREE.Vector3(0, 0.92, -3.1),
    lateral: new THREE.Vector3(3.1, 0.92, 0)
  };
  const pos = positions[view]; if (!pos) return;
  tween = null;
  controls.target.copy(target);
  camera.position.copy(pos);
  camera.lookAt(target);
  controls.update();
  toast(view[0].toUpperCase() + view.slice(1) + ' view');
  refreshLabelsSoon();
}
document.querySelectorAll('#viewbar button').forEach(btn => { btn.onclick = () => setAnatomicalView(btn.dataset.view); });
/* layer peel */
$('#peel').addEventListener('input', e => {
  const v = (+e.target.value) / 100 * PEEL_ORDER.length;
  PEEL_ORDER.forEach((id, i) => {
    const sys = systems.get(id); if (!sys) return;
    if (i < Math.floor(v)) sys.peelOp = 0.07;
    else if (i === Math.floor(v)) sys.peelOp = 1 - (v - Math.floor(v)) * 0.93;
    else sys.peelOp = null;
    refreshSystem(sys);
  });
  refreshLabelsSoon();
});
$('#peel-reset').onclick = () => {
  $('#peel').value = 0;
  for (const sys of systems.values()) { sys.peelOp = null; refreshSystem(sys); }
  refreshLabelsSoon();
};

/* ============================== labels ============================== */
const labelLayer = $('#labels');
const labelDivs = [];
for (let i = 0; i < 44; i++) {
  const d = document.createElement('div');
  d.className = 'lbl'; d.style.display = 'none';
  d.onclick = () => {
    const rec = structById[+d.dataset.sid]; if (!rec) return;
    if (dissectMode) { // v3.2: a pin tap dissects in dissection mode, like a canvas tap
      if (soloId != null || soloGroupIds != null) { toast('Exit study mode (✕ Exit) before dissecting the full body'); return; }
      if (dissectRecords([rec], cap(rec.n))) toast('Dissected: ' + cap(rec.n) + ' — ' + dissectedIds().size + ' removed');
      return;
    }
    select(rec); openSheet('sheet');
  };
  labelLayer.appendChild(d); labelDivs.push(d);
}
let labelTargets = [];
let labelTimer = 0;
let occlTimer = 0;
function refreshLabelsSoon() { labelTimer = 0; }
/* v3.2: labels may ONLY name what is actually on screen. The old target
   picker looked at system loaded/visible flags and missed the solo / focus /
   demo / peel state entirely — in a solo Heart view (Context Off) it happily
   labelled the ribs, scapula and intercostal vessels whose meshes were not
   rendered at all (the user's screenshot). effectiveVis() mirrors
   applyMeshState()'s decision exactly ('full' | 'ghost' | 'hidden'); only
   'full' structures may carry a label — ghosts and hidden structures never
   do, in every mode (solo, Context On ghosts, focus ghosts, demos, peel). */
function effectiveVis(rec) {
  const sys = systems.get(rec.sys);
  if (!sys || !sys.loaded || !sys.visible) return 'hidden';
  const st = structState.get(rec.id);
  if (st && st.hidden) return 'hidden';
  const isSel = selected && rec.id === selected.id;
  let op = sys.opacity * (sys.peelOp == null ? 1 : sys.peelOp);
  if (st && st.faded && !isSel) op *= 0.13;
  let vis = true, ghost = false;
  if (demo) {
    if (demo.moving.has(rec.id) || (demo.rec && rec.id === demo.rec.id)) { op = 1; ghost = false; }
    else if (demo.statics.has(rec.id)) { op = 0.38; ghost = true; }
    else vis = false;
  } else if (soloId != null || soloGroupIds != null) {
    const inSolo = soloGroupIds != null ? soloGroupIds.has(rec.id) : rec.id === soloId;
    if (inSolo) { /* full */ }
    else if (soloCtx && rec.sys === (soloGroupIds != null ? soloGroupSys : soloSysId)) { op = Math.min(op, 0.07); ghost = true; }
    else vis = false;
  } else {
    if (isolatedId != null && rec.id !== isolatedId) vis = false;
    if (vis && focusMode && selected && !isSel) { op = Math.min(op, 0.10); ghost = true; }
  }
  const inSoloNow = soloGroupIds != null ? soloGroupIds.has(rec.id) : (soloId != null && rec.id === soloId);
  if (rec.fas && !fasciaOn && !inSoloNow && !isSel && isolatedId !== rec.id) vis = false;
  if (!vis) return 'hidden';
  return (ghost || op < 0.5) ? 'ghost' : 'full';
}
let occluderCache = [];
function computeLabelTargets() {
  if (!settings.labels) { labelTargets = []; occluderCache = []; return; }
  const cand = [];
  occluderCache = [];
  for (const rec of structById) {
    if (!rec || !rec.meshes || !rec.meshes.length) continue;
    const ev = effectiveVis(rec);
    if (ev === 'hidden') continue;
    for (const m of rec.meshes) if (m.visible && !m.userData.ghosted) occluderCache.push(m);
    if (ev !== 'full' || !rec.bbox) continue;
    const b = rec.bbox;
    cand.push({ rec, vol: (b[3] - b[0]) * (b[4] - b[1]) * (b[5] - b[2]), c: bboxCenter(rec) });
  }
  cand.sort((a, b) => b.vol - a.vol);
  labelTargets = cand.slice(0, 44);
}
const _v = new THREE.Vector3();
/* v2: label occlusion — a label is hidden when a DIFFERENT structure sits
   between the camera and the label's anchor. Tested in small round-robin
   batches (10 labels per sweep) so it stays cheap on a phone GPU/CPU. */
const labelOccl = new Map();
let occlCursor = 0;
const occlRay = new THREE.Raycaster();
const _od = new THREE.Vector3();
function updateOcclusionBatch() {
  if (!labelTargets.length) return;
  const meshes = occluderCache; // v3.2: cached by computeLabelTargets — no full scene traverse per sweep
  if (!meshes.length) return;
  const n = Math.min(10, labelTargets.length);
  for (let k = 0; k < n; k++) {
    const t = labelTargets[occlCursor % labelTargets.length]; occlCursor++;
    _od.copy(t.c).sub(camera.position);
    const dist = _od.length(); if (dist < 1e-4) continue;
    _od.normalize();
    occlRay.set(camera.position, _od); occlRay.far = dist;
    const hits = occlRay.intersectObjects(meshes, false);
    let occluded = false;
    for (const h of hits) {
      const hr = h.object.userData.rec;
      if (hr && hr.id === t.rec.id) continue;   // its own surface never occludes it
      if (h.distance < dist - Math.max(0.03, dist * 0.06)) { occluded = true; break; }
    }
    labelOccl.set(t.rec.id, occluded);
  }
}
function updateLabels() {
  for (let i = 0; i < labelDivs.length; i++) {
    const d = labelDivs[i];
    const t = labelTargets[i];
    if (!t) { d.style.display = 'none'; continue; }
    if (labelOccl.get(t.rec.id)) { d.style.display = 'none'; continue; }
    _v.copy(t.c).project(camera);
    if (_v.z > 1 || _v.x < -1.02 || _v.x > 1.02 || _v.y < -1.02 || _v.y > 1.02) { d.style.display = 'none'; continue; }
    const px = (_v.x * 0.5 + 0.5) * window.innerWidth, py = (-_v.y * 0.5 + 0.5) * window.innerHeight;
    if (py < 108 || py > window.innerHeight - 92) { d.style.display = 'none'; continue; }
    d.style.display = 'block';
    d.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) translate(-50%,-130%)`;
    if (d.dataset.sid !== String(t.rec.id)) { d.dataset.sid = t.rec.id; d.textContent = cap(t.rec.base); }
  }
}
$('#more-labels').onclick = () => {
  settings.labels = !settings.labels;
  store.set('settings', settings);
  $('#labels-state').textContent = settings.labels ? 'on' : 'off';
  refreshLabelsSoon();
  toast('Labels ' + (settings.labels ? 'on (largest visible structures)' : 'off'));
};

/* ============================== v2: study alone & browse explorer ============================== */
const REGION_ORDER = ['Head & Neck', 'Thorax', 'Abdomen', 'Pelvis & Perineum', 'Back & Spine', 'Upper Limb', 'Lower Limb', 'General'];
function regionListOf(rec) {
  return structById.filter(s => s && s.sys === rec.sys && (s.region || 'General') === (rec.region || 'General'))
    .sort((a, b) => a.n.localeCompare(b.n));
}
function clearSolo() {
  stopDemo();
  exitInside();
  studySeq++; // cancel any study load still in flight
  if (soloId == null && soloGroupIds == null) return;
  soloId = null; soloSysId = null; soloList = []; soloIdx = -1; soloCtx = false;
  soloGroupIds = null; soloGroupSys = null; soloGroupLabel = ''; soloGroup = null;
  if (isolatedId != null) isolatedId = null;
  $('#studybar').classList.add('hidden');
}
async function studyAlone(rec, list) {
  stopDemo();
  exitInside();
  const mySeq = ++studySeq;
  soloGroupIds = null; soloGroupSys = null; soloGroupLabel = ''; soloGroup = null;
  await ensureVisible(rec.sys);
  if (mySeq !== studySeq) return false; // superseded by a newer study request while loading
  soloId = rec.id; soloSysId = rec.sys; isolatedId = rec.id; soloCtx = false;
  soloList = (list && list.length) ? list.slice() : regionListOf(rec);
  soloIdx = Math.max(0, soloList.findIndex(s => s.id === rec.id));
  closeSheets();
  select(rec, false);
  updateStudyBar();
  $('#studybar').classList.remove('hidden');
  return true;
}
/* v3: show a whole organ that the dataset stores as several parts (e.g. the
   heart = chambers + valves + papillary muscles) together, solo, with the
   same Context On/Off ghost as study-alone. */
async function studyGroup(def) {
  stopDemo();
  exitInside();
  const mySeq = ++studySeq;
  const parts = (def.parts && def.parts.length) ? def.parts : structById.filter(r => r && r.sys === def.sys && def.test(r));
  if (!parts.length) { toast('No parts found for ' + (def.label || def.plain)); return false; }
  await ensureVisible(def.sys);
  if (mySeq !== studySeq) return false; // superseded while loading
  soloId = null; soloSysId = null; isolatedId = null; soloCtx = false;
  soloList = []; soloIdx = -1;
  soloGroupIds = new Set(parts.map(r => r.id)); soloGroupSys = def.sys;
  soloGroup = GROUPS.find(x => x.id === def.id) || def;
  soloGroupLabel = def.plain + ' — whole ' + (def.kind || 'organ');
  closeSheets();
  select(null);
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const r of parts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], r.bbox[i]); hi[i] = Math.max(hi[i], r.bbox[i + 3]); }
  const ctr = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2);
  const dg = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  flyTo(ctr, Math.max(0.22, dg * 2.2));
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);
  updateStudyBar();
  $('#studybar').classList.remove('hidden');
  toast(def.plain + ': all ' + parts.length + ' parts shown together — Context adds a faint ghost of the rest');
  return true;
}
function updateStudyBar() {
  const c = $('#study-ctx');
  c.textContent = 'Context: ' + (soloCtx ? 'On' : 'Off');
  c.classList.toggle('on', soloCtx);
  const prev = $('#study-prev'), next = $('#study-next');
  if (soloGroupIds != null) {
    $('#study-name').textContent = soloGroupLabel;
    $('#study-pos').textContent = soloGroupIds.size + ' parts shown together · ' + systems.get(soloGroupSys).label;
    prev.disabled = true; next.disabled = true;
    return;
  }
  prev.disabled = false; next.disabled = false;
  const rec = soloId != null ? structById[soloId] : null;
  $('#study-name').textContent = rec ? cap(rec.n) : '—';
  $('#study-pos').textContent = (rec && soloList.length)
    ? (soloIdx + 1) + ' of ' + soloList.length + ' · ' + (rec.region || '') + ' · ' + systems.get(rec.sys).label : '';
}
function studyStep(d) {
  if (!soloList.length || soloGroupIds != null) return;
  closeSheets();
  soloIdx = (soloIdx + d + soloList.length) % soloList.length;
  const rec = soloList[soloIdx];
  soloId = rec.id; isolatedId = rec.id;
  select(rec, false);
  updateStudyBar();
}
function exitStudy() {
  clearSolo();
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);
  select(null);
  toast('Study mode off — full view restored');
}
$('#study-prev').onclick = () => studyStep(-1);
$('#study-next').onclick = () => studyStep(1);
$('#study-exit').onclick = exitStudy;
$('#study-ctx').onclick = () => {
  soloCtx = !soloCtx;
  const ms = systems.get(soloGroupIds != null ? soloGroupSys : soloSysId);
  if (ms && ms.loaded) refreshSystem(ms);
  updateStudyBar();
};

/* ============================== v3.2: inside view & organ parts ==============================
   "🔪 See inside": a one-tap clipping preset on the existing Section engine.
   The organ (or organ group) is shown solo, its front ~45% is clipped away
   on the Z plane, and its meshes turn DoubleSide while inside — a hollow
   shell's inner wall would otherwise be backface-culled into invisibility.
   "Whole view" (or leaving study mode) restores sides + clip exactly. */
let insideView = null; // { ids:Set, sides:Map(mesh -> side) }
function insideTargetsFor(rec) {
  if (!rec) return null;
  const g = groupOf(rec);
  if (g && g.kind === 'organ') return { recs: g.parts, group: g };
  const par = parentOf(rec);
  if (par) return { recs: [par], group: null };
  if (rec.cat === 'organ') return { recs: [rec], group: null };
  return null;
}
function canSeeInside(rec) { return !!insideTargetsFor(rec); }
async function seeInside(rec) {
  const t = insideTargetsFor(rec); if (!t) return;
  if (t.group) {
    const active = soloGroupIds && t.group.parts.every(r => soloGroupIds.has(r.id));
    if (!active && !(await studyGroup(t.group))) return;
  } else if (soloId !== t.recs[0].id) {
    if (!(await studyAlone(t.recs[0]))) return;
  }
  enterInside(t.recs);
  fillSheet(rec); openSheet('sheet');
}
function enterInside(recs) {
  exitInside();
  const sides = new Map(); const ids = new Set();
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const r of recs) {
    ids.add(r.id);
    for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], r.bbox[i]); hi[i] = Math.max(hi[i], r.bbox[i + 3]); }
    for (const m of r.meshes) if (!sides.has(m)) { sides.set(m, m.material.side); m.material.side = THREE.DoubleSide; }
  }
  clipPlanes.z.constant = lo[2] + (hi[2] - lo[2]) * 0.55; // keep the back 55%, clip the front away
  insideView = { ids, sides };
  const ctr = new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2);
  const dg = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  camera.position.copy(ctr).add(new THREE.Vector3(0.35, 0.15, 1).normalize().multiplyScalar(Math.max(0.3, dg * 2.6)));
  flyTo(ctr, Math.max(0.2, dg * 1.9));
  updateInsideUI();
  toast('Inside view — the front is clipped away. “Whole view” restores the organ.');
}
function exitInside() {
  if (!insideView) { updateInsideUI(); return; }
  for (const [m, s] of insideView.sides) m.material.side = s;
  insideView = null;
  updateClip(); // restore the Section sliders' own clip state
  updateInsideUI();
}
function updateInsideUI() {
  const on = !!insideView;
  for (const id of ['act-inside', 'parts-inside']) {
    const b = document.getElementById(id); if (!b) continue;
    b.textContent = on ? '🧩 Whole view' : '🔪 See inside';
    b.classList.toggle('active', on);
  }
}
/* ---- organ group parts panel: every internal part, tappable ---- */
function groupSectionTitles(g) {
  if (g.id === 'heart') return { core: 'Internal parts — chambers, valves & papillary muscles', extra: 'Surface anatomy — great vessels & coronary vessels' };
  if (g.id === 'lung-l' || g.id === 'lung-r') return { core: 'Lobes', extra: 'Inside — the bronchial tree' };
  if (g.id === 'brain-deep') return { core: 'Deep structures & ventricles', extra: '' };
  return { core: 'Parts', extra: 'Related parts' };
}
function partRow(r, currentId) {
  const row = document.createElement('div'); row.className = 'prow';
  const nm = document.createElement('button'); nm.className = 'prow-nm';
  nm.textContent = cap(r.n) + (r.id === currentId ? ' • shown' : '');
  nm.onclick = () => { select(r); fillSheet(r); openSheet('sheet'); };
  const solo = document.createElement('button'); solo.className = 'mini'; solo.textContent = 'Solo';
  solo.onclick = () => studyAlone(r);
  row.append(nm, solo);
  return row;
}
function openPartsSheet(g) {
  if (!g) return;
  $('#parts-title').textContent = '🧩 ' + g.plain + ' — whole ' + (g.kind || 'structure');
  $('#parts-sub').textContent = g.parts.length + ' parts shown together. Tap a part to highlight it in the model and read its description; “Solo” studies that part on its own.';
  const titles = groupSectionTitles(g);
  const ch = $('#parts-core-h'), cl = $('#parts-core'), eh = $('#parts-extra-h'), el = $('#parts-extra');
  ch.textContent = titles.core; cl.innerHTML = '';
  for (const r of g.core) cl.appendChild(partRow(r, -1));
  if (g.extras && g.extras.length) {
    eh.textContent = titles.extra; eh.classList.remove('hidden'); el.innerHTML = '';
    for (const r of g.extras) el.appendChild(partRow(r, -1));
  } else { eh.classList.add('hidden'); el.innerHTML = ''; }
  const ib = $('#parts-inside');
  if (g.kind === 'organ') { ib.classList.remove('hidden'); ib.onclick = () => { if (insideView) exitInside(); else if (g.core[0]) seeInside(g.core[0]); }; }
  else ib.classList.add('hidden');
  updateInsideUI();
  openSheet('parts-sheet');
}
$('#study-name').onclick = () => { if (soloGroup) openPartsSheet(soloGroup); };

/* ============================== v3.2: dissection mode ==============================
   The classic digital-dissection interaction: in dissection mode a tap
   REMOVES the tapped structure instead of selecting it. Removed structures
   use the same hidden flag as "Hide", so labels, focus ghosting and study
   mode all treat them as gone. They stay removed after leaving the mode
   (least surprising: nothing silently reappears) until restored from the
   panel, undone, or via Reset view. "Peel layer" removes one whole layer at
   a time in surface->deep system order — fascia first, skeleton last. The
   order is by system/layer, not per-structure depth (the dataset carries no
   depth ranking inside a system), and each peel is one undoable batch. */
let dissectMode = false;
const dissectStack = []; // [{ids:[...], label, stage}]
const PEEL_STAGES = [
  { label: 'Fascia layer', test: r => !!r.fas },
  { label: 'Muscles', test: r => r.sys === 'muscular' && !r.fas },
  { label: 'Organs & viscera', test: r => r.sys === 'visceral' },
  { label: 'Blood vessels (cardiovascular)', test: r => r.sys === 'cardiovascular' },
  { label: 'Nerves (nervous)', test: r => r.sys === 'nervous' },
  { label: 'Lymphatics', test: r => r.sys === 'lymphatic' },
  { label: 'Joints & ligaments', test: r => r.sys === 'joints' },
  { label: 'Skeleton', test: r => r.sys === 'skeletal' },
];
function dissectedIds() { const s = new Set(); for (const b of dissectStack) for (const id of b.ids) s.add(id); return s; }
function dissectable(r) {
  return r && r.meshes && r.meshes.length && !(structState.get(r.id) || {}).hidden
    && systems.get(r.sys) && systems.get(r.sys).loaded && systems.get(r.sys).visible;
}
function dissectRecords(recs, label, stage = -1) {
  const ids = [];
  for (const r of recs) {
    if (!dissectable(r)) continue;
    const st = structState.get(r.id) || {}; st.hidden = true; structState.set(r.id, st);
    for (const m of r.meshes) applyMeshState(m);
    ids.push(r.id);
  }
  if (!ids.length) return 0;
  dissectStack.push({ ids, label, stage });
  if (selected && ids.includes(selected.id)) select(null);
  updateDissectUI(); refreshLabelsSoon();
  return ids.length;
}
function restoreIds(ids) {
  const want = new Set(ids);
  for (let i = dissectStack.length - 1; i >= 0; i--) {
    dissectStack[i].ids = dissectStack[i].ids.filter(id => !want.has(id));
    if (!dissectStack[i].ids.length) dissectStack.splice(i, 1);
  }
  for (const id of ids) {
    const r = structById[id]; if (!r) continue;
    const st = structState.get(id);
    if (st && st.hidden) { st.hidden = false; structState.set(id, st); }
    for (const m of r.meshes) applyMeshState(m);
  }
  updateDissectUI(); refreshLabelsSoon();
}
function undoDissect() {
  const b = dissectStack[dissectStack.length - 1];
  if (!b) { toast('Nothing to undo'); return; }
  restoreIds(b.ids.slice());
  toast('Restored: ' + b.label);
}
function restoreAllDissected() {
  if (!dissectStack.length) { toast('Nothing is dissected'); return; }
  restoreIds([...dissectedIds()]);
  toast('All dissected structures restored');
}
function peelLayer() {
  for (let i = 0; i < PEEL_STAGES.length; i++) {
    const cands = structById.filter(r => r && PEEL_STAGES[i].test(r) && dissectable(r));
    if (cands.length) {
      const n = dissectRecords(cands, PEEL_STAGES[i].label, i);
      toast('Peeled away: ' + PEEL_STAGES[i].label + ' — ' + n + ' structures removed (' + dissectedIds().size + ' total)');
      return;
    }
  }
  toast('Nothing left to peel — everything removable is already dissected (load more systems to go deeper)');
}
function setDissectMode(on) {
  dissectMode = on;
  if (on && demo) stopDemo();
  $('#dissect-bar').classList.toggle('hidden', !on);
  const s = $('#dissect-state'); if (s) s.textContent = on ? 'on' : 'off';
  const hint = $('#hint');
  if (hint) hint.textContent = on ? '🔬 Dissection mode: tap a structure to remove it' : 'Drag to rotate · pinch to zoom · tap any structure';
  updateDissectUI();
  if (on) toast('Dissection mode — tap any structure to dissect it away. Removed structures stay removed until you restore them.');
}
function updateDissectUI() {
  const n = dissectedIds().size;
  const c = $('#dissect-count'); if (c) c.textContent = n + ' removed';
  const c2 = $('#dissect-count2'); if (c2) c2.textContent = String(n);
  const lb = $('#dissect-list-btn'); if (lb) lb.textContent = '🗂 List (' + n + ')';
  renderDissectList();
}
function renderDissectList() {
  const host = $('#dissect-list-el'); if (!host) return;
  host.innerHTML = '';
  const n = dissectedIds().size;
  const sc = $('#dissect-sheet-count'); if (sc) sc.textContent = n ? n + ' structures dissected' : 'Nothing dissected yet';
  if (!n) { host.innerHTML = '<div class="sr-empty">Structures you dissect away will be listed here, ready to restore one by one.</div>'; return; }
  for (let bi = dissectStack.length - 1; bi >= 0; bi--) {
    const b = dissectStack[bi];
    const hd = document.createElement('div'); hd.className = 'sr-group'; hd.textContent = b.label + ' (' + b.ids.length + ')';
    host.appendChild(hd);
    for (const id of b.ids) {
      const r = structById[id]; if (!r) continue;
      const row = document.createElement('div'); row.className = 'prow';
      const nm = document.createElement('div'); nm.className = 'prow-nm-txt';
      const bb = document.createElement('b'); bb.textContent = cap(r.n);
      const sm = document.createElement('small'); sm.textContent = systems.get(r.sys).label;
      nm.append(bb, sm);
      const rs = document.createElement('button'); rs.className = 'mini'; rs.textContent = 'Restore';
      rs.onclick = () => { restoreIds([id]); toast('Restored: ' + cap(r.n)); };
      row.append(nm, rs); host.appendChild(row);
    }
  }
}
$('#more-dissect').onclick = () => { setDissectMode(!dissectMode); closeSheets(); };
$('#more-dissect-open').onclick = () => openSheet('dissect-sheet');
$('#more-smooth').onclick = () => setSmoothMode(!smoothMode);
$('#dissect-exit').onclick = () => { setDissectMode(false); toast('Dissection mode off — ' + dissectedIds().size + ' dissected structures stay removed until restored'); };
$('#dissect-peel').onclick = () => peelLayer();
$('#dissect-undo').onclick = () => undoDissect();
$('#dissect-list-btn').onclick = () => openSheet('dissect-sheet');
$('#dissect-undo2').onclick = () => undoDissect();
$('#dissect-restore-all').onclick = () => restoreAllDissected();

/* ============================== v3.1: whole-structure groups ==============================
   Some anatomical structures are stored as several part records (deltoid =
   clavicular + acromial + spinal parts; lungs = lobes; eyeball = segments).
   Opening ANY part — from search or browse — shows the WHOLE structure for
   that side, solo, with the Context On/Off control. The tapped part's sheet
   still opens and offers "this part only". Families whose parent record has
   its own complete mesh (liver segments -> the Liver record) are NOT grouped;
   their sheets link to the parent instead (see parentOf). */
let GROUPS = [];
const groupByRecId = new Map();
/* v3.2: the brain has no single "cerebrum" record — its surface is ~121
   separate gyrus/sulcus records — but its INTERNAL structures exist as real
   records (ventricles, corpus callosum, basal ganglia, thalamus, hippocampus,
   the white-matter mass of the hemispheres). They form an honest group:
   "Brain — deep structures", not a fake whole-brain shell. */
const BRAIN_DEEP_RE = /ventricle|aqueduct of midbrain|corpus callosum|fornix|thalamus|caudate nucleus|putamen|globus pallidus|lentiform nucleus|hippocampus|insula \(|white matter of telencephalon/;
function buildGroups() {
  GROUPS = []; groupByRecId.clear();
  HEART_ART_IDS.clear(); HEART_VEIN_IDS.clear(); HEART_ALL_IDS.clear();
  const grp = (id, plain, sys, kind, core, extras = []) => ({ id, plain, sys, kind, core, extras, parts: [...core, ...extras] });
  const add = (g) => {
    if (!g.parts || g.parts.length < 2) return;
    if (!g.core) g.core = g.parts.slice();
    if (!g.extras) g.extras = [];
    g.parts.sort((a, b) => a.n.localeCompare(b.n));
    GROUPS.push(g);
    for (const r of g.parts) {
      if (r.n === 'trachea') continue; // shared airway root of both lung groups — opening it stays solo
      if (!groupByRecId.has(r.id)) groupByRecId.set(r.id, g);
    }
  };
  const inSys = (sys, test) => structById.filter(r => r && r.sys === sys && test(r));
  for (const def of ORGAN_GROUPS) { // heart (v3) + v3.2 great/coronary vessels as extras
    const core = inSys(def.sys, def.test);
    let extras = def.extraTest ? inSys(def.sys, def.extraTest) : [];
    if (extras.length && core.length) {
      // proximity guard: a vessel joins only if its centre sits inside the
      // core's bounding box, generously expanded — distant namesakes stay out.
      const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
      for (const r of core) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], r.bbox[i]); hi[i] = Math.max(hi[i], r.bbox[i + 3]); }
      extras = extras.filter(r => { const c = bboxCenter(r); return c.x > lo[0] - 0.11 && c.x < hi[0] + 0.11 && c.y > lo[1] - 0.11 && c.y < hi[1] + 0.11 && c.z > lo[2] - 0.11 && c.z < hi[2] + 0.11; });
    }
    if (def.id === 'heart') {
      for (const r of core) HEART_ALL_IDS.add(r.id);
      for (const r of extras) { HEART_ALL_IDS.add(r.id); (HEART_VEIN_NAMES.has(r.n) ? HEART_VEIN_IDS : HEART_ART_IDS).add(r.id); }
    }
    add(grp(def.id, def.plain, def.sys, 'organ', core, extras));
  }
  // v3.2: each lung group also carries its bronchial tree (the lung's inside)
  const lungExtras = (side) => inSys('visceral', r => r.n === 'trachea' || (/bronchus/.test(r.n) && (r.n.startsWith(side + ' ') || r.n.includes('of ' + side + ' lung'))));
  add(grp('lung-l', 'Left lung', 'visceral', 'organ', inSys('visceral', r => /lobe of left lung/.test(r.n)), lungExtras('left')));
  add(grp('lung-r', 'Right lung', 'visceral', 'organ', inSys('visceral', r => /lobe of right lung/.test(r.n)), lungExtras('right')));
  add(grp('thymus', 'Thymus', 'lymphatic', 'organ', inSys('lymphatic', r => /lobe of thymus/.test(r.n))));
  add(grp('brain-deep', 'Brain — deep structures', 'nervous', 'organ', inSys('nervous', r => BRAIN_DEEP_RE.test(r.n))));
  for (const side of ['left', 'right'])
    add(grp('eyeball-' + side, 'Eyeball (' + side + ')', 'nervous', 'organ',
          inSys('nervous', r => r.side === side && /(segment|chamber) of eyeball/.test(r.n))));
  // "X part of Y" families, side-aware (deltoid, trapezius, masseter, ...)
  const fams = new Map();
  for (const r of structById) {
    if (!r) continue;
    const m = r.n.match(/^(?:(left|right) )?.*? part of (.+)$/);
    if (!m) continue;
    const parent = m[2].trim();
    const key = r.sys + '|' + (r.side || '') + '|' + parent;
    if (!fams.has(key)) fams.set(key, { id: 'partof:' + key, plain: cap(parent) + (r.side ? ' (' + r.side + ')' : ''), sys: r.sys, kind: r.sys === 'muscular' ? 'muscle' : 'structure', parts: [] });
    fams.get(key).parts.push(r);
  }
  for (const g of fams.values()) add(g);
}
function groupOf(rec) { return rec ? groupByRecId.get(rec.id) || null : null; }
/* Parent-record families: the parent has its own complete mesh, so members
   study individually but link up to the whole (liver segments -> Liver). */
function parentOf(rec) {
  if (!rec) return null;
  if (rec.sys === 'visceral' && /segment of liver/.test(rec.n))
    return structById.find(r => r && r.sys === 'visceral' && r.n === 'liver') || null;
  return null;
}
/* v3.2: records that are internal parts of this one (liver segments -> liver) */
function childrenOf(rec) {
  if (!rec) return [];
  return structById.filter(r => r && parentOf(r) === rec);
}
/* Open a structure the way search/browse do: whole group when it has parts,
   otherwise solo. Resolves to the group, 'solo', or null if superseded. */
async function openStructure(rec, list) {
  const g = groupOf(rec);
  if (g) return (await studyGroup(g)) ? g : null;
  return (await studyAlone(rec, list)) ? 'solo' : null;
}

/* browse: Systems -> Regions -> alphabetical structures */
let browseSys = null, browseRegion;   // browseRegion: undefined = region level, 'ALL', or a region name
function sysRegions(sysId) {
  const m = new Map();
  for (const s of DATA.structures) {
    if (s.sys !== sysId) continue;
    const r = s.region || 'General';
    if (!m.has(r)) m.set(r, []);
    m.get(r).push(s);
  }
  for (const arr of m.values()) arr.sort((a, b) => a.n.localeCompare(b.n));
  return m;
}
function browseRow(title, sub) {
  const row = document.createElement('div'); row.className = 'brow';
  const nm = document.createElement('div'); nm.className = 'brow-nm';
  const b = document.createElement('b'); b.textContent = title;
  nm.appendChild(b);
  if (sub) { const sm = document.createElement('small'); sm.textContent = sub; nm.appendChild(sm); }
  row.appendChild(nm);
  return { row, nm };
}
function renderBrowse() {
  const host = $('#browse-list'); host.innerHTML = '';
  const crumbs = $('#browse-crumbs');
  const back = $('#browse-back');
  if (!browseSys) {
    back.classList.add('hidden');
    crumbs.textContent = 'Pick a system — every structure in it is listed by body region.';
    for (const sys of systems.values()) {
      const { row, nm } = browseRow(sys.label, sys.count + ' structures');
      const go = document.createElement('button'); go.className = 'mini'; go.textContent = 'Browse →';
      const open = () => { browseSys = sys.id; browseRegion = undefined; renderBrowse(); };
      go.onclick = open; nm.style.cursor = 'pointer'; nm.onclick = open;
      row.appendChild(go); host.appendChild(row);
    }
    return;
  }
  const sys = systems.get(browseSys);
  back.classList.remove('hidden');
  const regions = sysRegions(browseSys);
  if (browseRegion === undefined) {
    crumbs.textContent = sys.label + ' — pick a body region, or browse all structures A–Z.';
    const total = DATA.structures.filter(s => s.sys === browseSys).length;
    const all = browseRow('★ All structures A–Z', total + ' structures');
    const goAll = document.createElement('button'); goAll.className = 'mini'; goAll.textContent = 'Open →';
    goAll.onclick = () => { browseRegion = 'ALL'; renderBrowse(); };
    all.row.appendChild(goAll); host.appendChild(all.row);
    for (const r of REGION_ORDER) {
      if (!regions.has(r)) continue;
      const { row } = browseRow(r, regions.get(r).length + ' structures');
      const go = document.createElement('button'); go.className = 'mini'; go.textContent = 'Open →';
      go.onclick = () => { browseRegion = r; renderBrowse(); };
      row.appendChild(go); host.appendChild(row);
    }
    return;
  }
  const list = browseRegion === 'ALL'
    ? DATA.structures.filter(s => s.sys === browseSys).sort((a, b) => a.n.localeCompare(b.n))
    : (regions.get(browseRegion) || []);
  crumbs.textContent = sys.label + ' › ' + (browseRegion === 'ALL' ? 'All structures' : browseRegion) + ' — ' + list.length + ' structures. “Study” = on its own; “View” = inside the system.';
  for (const rec of list) {
    const g = groupOf(rec);
    const { row } = browseRow(cap(rec.n), (rec.la || '') + (g ? (rec.la ? ' · ' : '') + 'part of ' + g.plain + ' — Study opens the whole ' + (g.kind || 'structure') : ''));
    const st = document.createElement('button'); st.className = 'mini'; st.textContent = '🎓 Study';
    st.onclick = () => openStructure(rec, list);
    const vw = document.createElement('button'); vw.className = 'mini'; vw.textContent = '👁 View';
    vw.onclick = () => gotoStructure(rec);
    row.append(st, vw); host.appendChild(row);
  }
}
$('#browse-back').onclick = () => {
  if (browseRegion !== undefined) browseRegion = undefined;
  else browseSys = null;
  renderBrowse();
};

/* ============================== search ============================== */
let searchDeb = null;
$('#search-input').addEventListener('input', e => {
  clearTimeout(searchDeb);
  searchDeb = setTimeout(() => runSearch(e.target.value.trim().toLowerCase()), 130);
});
/* v3: whole-organ groups. The dataset stores some organs as several part
   structures (the heart is chambers + valves + papillary muscles, with no
   single "heart" record), so common organ names get a group entry whose
   parts are shown together, solo, with the Context On/Off control. */
const HEART_PART_RE = /^(left|right) (atrium|ventricle)$|papillary muscle of|leaflet of (left|right) atrioventricular valve|semilunar leaflet of pulmonary valve|^(left coronary|right coronary|non-coronary) leaflet$/;
/* v3.2: the heart's own surface anatomy. In v3.1 the "whole heart" was only
   the 17 chamber/valve parts, which read as a smooth blob — the great vessels
   and coronary vessels are separate cardiovascular records. They join the
   group as "extras" (buildGroups also applies a proximity guard, so a
   distant namesake like the marginal artery of the colon can never join). */
const HEART_VEIN_NAMES = new Set(['superior vena cava', 'inferior vena cava (thoracic part)',
  'left superior pulmonary vein', 'left inferior pulmonary vein', 'right superior pulmonary vein', 'right inferior pulmonary vein',
  'coronary sinus', 'great cardiac vein', 'middle cardiac vein']);
const HEART_ART_NAMES = new Set(['ascending aorta', 'aortic arch', 'thoracic aorta',
  'pulmonary trunk', 'bifurcation of pulmonary trunk', 'left pulmonary artery', 'right pulmonary artery',
  'left coronary artery', 'right coronary artery', 'anterior interventricular artery', 'circumflex artery of heart',
  'septal branches of anterior interventricular artery', 'right inferolateral branch of right coronary artery']);
const HEART_VESSEL_NAMES = new Set([...HEART_VEIN_NAMES, ...HEART_ART_NAMES]);
const ORGAN_GROUPS = [
  { id: 'heart', label: '❤ Heart \u2014 whole organ', plain: 'Heart', sys: 'cardiovascular',
    desc: 'Chambers, valves & papillary muscles, shown together',
    test: r => HEART_PART_RE.test(r.n),
    extraTest: r => HEART_VESSEL_NAMES.has(r.n),
    match: q => q === 'heart' || 'heart'.startsWith(q) || q === 'cor' },
];
function runSearch(q) {
  q = q.replace(/\s+/g, ' ');
  const box = $('#search-results'); box.innerHTML = '';
  const cnt = $('#search-count');
  const note = $('#search-note'); note.classList.add('hidden'); note.textContent = '';
  if (q.length < 2) {
    cnt.textContent = 'All 2,821 structures are searchable \u2014 English and Latin names.';
    box.innerHTML = '<div class="sr-empty">Type at least 2 letters. You can search English or Latin names.</div>';
    return;
  }
  const gHits = GROUPS.filter(g => g.plain.toLowerCase().includes(q) || (g.id === 'heart' && ORGAN_GROUPS[0].match(q)));
  const all = [];
  const seen = new Set();
  for (const rec of structById) {
    if (rec._n.includes(q) || rec.base.toLowerCase().includes(q) || (rec.la && rec.la.toLowerCase().includes(q))) { all.push(rec); seen.add(rec.id); }
  }
  for (const g of gHits) for (const r of g.parts) if (!seen.has(r.id)) { all.push(r); seen.add(r.id); }
  // v3.1 ranking: exact name first, then base-name matches, then the real
  // structure before its fascia/bursa/nerve clutter ("piriformis" used to
  // surface the fascia — a layer that is OFF by default — above the muscle).
  const CAT_PRI = { organ: 0, muscle: 0, bone: 0, artery: 1, vein: 1, lymph: 1, nervous: 2, ligament: 2, cartilage: 2, skin: 3 };
  const pri = (r) => r.fas ? 5 : (/bursa/.test(r.n) ? 4 : (CAT_PRI[r.cat] != null ? CAT_PRI[r.cat] : 2));
  const tier = (r) => (r._n === q || r.base.toLowerCase() === q) ? 0 : (r.base.toLowerCase().startsWith(q) ? 1 : (r._n.startsWith(q) ? 2 : 3));
  all.sort((a, b) => tier(a) - tier(b) || pri(a) - pri(b) || a.n.localeCompare(b.n));
  cnt.textContent = all.length + ' of 2,821 structures match \u201C' + q + '\u201D' + (all.length > 200 ? ' \u2014 showing the first 200' : '') + '.';
  if (/kidney/.test(q)) {
    note.textContent = 'Honest note: the kidney organ itself is not in this open dataset \u2014 its 3D model carried a non-commercial licence, so it was removed. What does exist: the kidney blood vessels below, and the renal pelvis (Organs & Viscera).';
    note.classList.remove('hidden');
  }
  for (const g of gHits.slice(0, 4)) {
    const gb = document.createElement('button'); gb.className = 'sr-item sr-groupitem';
    const ttl = g.id === 'heart' ? '❤ Heart — whole organ' : '🧩 ' + g.plain + ' — whole ' + (g.kind || 'structure');
    const dsc = g.id === 'heart' ? 'Chambers, valves, great vessels & coronary vessels, shown together' : 'All parts shown together, on their own';
    gb.innerHTML = '<span><b>' + ttl + '</b> (' + g.parts.length + ' parts)</span><small>' + dsc + '</small>';
    gb.onclick = () => { closeSheets(); studyGroup(g).then(ok => { if (ok) openPartsSheet(g); }); };
    box.appendChild(gb);
  }
  if (!all.length) { box.innerHTML = '<div class="sr-empty">No structures match \u201C' + q + '\u201D.</div>'; return; }
  let lastSys = null;
  for (const rec of all.slice(0, 200)) {
    if (rec.sys !== lastSys) {
      lastSys = rec.sys;
      const g = document.createElement('div'); g.className = 'sr-group'; g.textContent = systems.get(rec.sys).label;
      box.appendChild(g);
    }
    const b = document.createElement('button'); b.className = 'sr-item';
    b.innerHTML = '<span>' + cap(rec.n) + '</span>' + (rec.la ? '<small>' + rec.la + '</small>' : '');
    b.onclick = () => searchGo(rec, all);
    box.appendChild(b);
  }
}
/* v3: a search tap shows the structure ON ITS OWN (solo) with the Context
   On/Off control, not buried inside its whole system. */
function searchGo(rec, list) {
  closeSheets();
  openStructure(rec, list).then(applied => { if (applied) { fillSheet(rec); openSheet('sheet'); } });
}
async function gotoStructure(rec) {
  clearSolo();
  await ensureVisible(rec.sys);
  const st = structState.get(rec.id) || {};
  if (st.hidden || st.faded) { st.hidden = false; st.faded = false; structState.set(rec.id, st); }
  if (isolatedId != null && isolatedId !== rec.id) { isolatedId = null; for (const s of systems.values()) refreshSystem(s); }
  for (const m of rec.meshes) applyMeshState(m);
  select(rec);
  openSheet('sheet');
  flyTo(bboxCenter(rec), Math.max(0.13, bboxDiag(rec) * 2.3));
  refreshLabelsSoon();
}

/* ============================== cross-section ============================== */
const CLIP_RANGE = { x: [-0.55, 0.55], y: [-0.05, 1.95], z: [-0.45, 0.45] };
function updateClip() {
  for (const ax of ['x', 'y', 'z']) {
    const on = $('#clip-' + ax + '-on').checked;
    const v = (+$('#clip-' + ax).value) / 100;
    const [lo, hi] = CLIP_RANGE[ax];
    clipPlanes[ax].constant = on ? lo + (hi - lo) * ((v + 1) / 2) : 10;
  }
}
for (const ax of ['x', 'y', 'z']) {
  $('#clip-' + ax + '-on').addEventListener('change', updateClip);
  $('#clip-' + ax).addEventListener('input', updateClip);
}

/* ============================== quiz ============================== */
const quiz = { active: false, current: null, stats: store.get('quiz', { score: 0, total: 0, streak: 0, best: 0 }) };
$('#nav-quiz').onclick = () => { if (!quiz.active) startQuiz(); else openSheet('quiz-sheet'); };
function quizPool() {
  const pool = [];
  for (const sys of systems.values()) if (sys.loaded) for (const rec of structById) if (rec.sys === sys.id) pool.push(rec);
  return pool;
}
async function startQuiz() {
  stopDemo(); clearSolo();
  if (![...systems.values()].some(s => s.loaded)) await loadSystem('skeletal');
  quiz.active = true;
  openSheet('quiz-sheet');
  nextQuestion();
}
function nextQuestion() {
  const pool = quizPool();
  if (pool.length < 4) { toast('Load a system first, then start the quiz'); quiz.active = false; return; }
  clearHighlight();
  const rec = pool[Math.floor(Math.random() * pool.length)];
  quiz.current = rec;
  ensureVisible(rec.sys).then(() => {
    const st = structState.get(rec.id) || {};
    if (st.hidden || st.faded) { st.hidden = false; st.faded = false; structState.set(rec.id, st); for (const m of rec.meshes) applyMeshState(m); }
    highlight(rec);
    flyTo(bboxCenter(rec), Math.max(0.5, bboxDiag(rec) * 3.2));
  });
  selected = null;
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);   // clear any focus ghosting
  highlight(rec);
  const distract = new Set();
  const sameCat = pool.filter(r => r.id !== rec.id && r.cat === rec.cat);
  const sameSys = pool.filter(r => r.id !== rec.id);
  while (distract.size < 3) {
    const src = (sameCat.length && Math.random() < 0.7) ? sameCat : sameSys;
    distract.add(src[Math.floor(Math.random() * src.length)]);
  }
  const opts = [...distract, rec].sort(() => Math.random() - 0.5);
  $('#quiz-stats').textContent = `Score ${quiz.stats.score} / ${quiz.stats.total} · Streak ${quiz.stats.streak} · Best ${quiz.stats.best}`;
  $('#quiz-q').textContent = 'Which structure is highlighted in orange?';
  $('#quiz-next').classList.add('hidden');
  const box = $('#quiz-options'); box.innerHTML = '';
  for (const o of opts) {
    const b = document.createElement('button'); b.className = 'qopt'; b.textContent = o.n;
    b.onclick = () => answerQuiz(b, o, rec);
    box.appendChild(b);
  }
}
function answerQuiz(btn, opt, rec) {
  const ok = opt.id === rec.id;
  quiz.stats.total++;
  if (ok) { quiz.stats.score++; quiz.stats.streak++; quiz.stats.best = Math.max(quiz.stats.best, quiz.stats.streak); btn.classList.add('right'); }
  else {
    quiz.stats.streak = 0; btn.classList.add('wrong');
    for (const b of $('#quiz-options').children) if (b.textContent === rec.n) b.classList.add('right');
    $('#quiz-q').textContent = 'That was the ' + rec.n + (rec.la ? ' (Latin: ' + rec.la + ')' : '') + '.';
  }
  store.set('quiz', quiz.stats);
  for (const b of $('#quiz-options').children) b.disabled = true;
  $('#quiz-stats').textContent = `Score ${quiz.stats.score} / ${quiz.stats.total} · Streak ${quiz.stats.streak} · Best ${quiz.stats.best}`;
  $('#quiz-next').classList.remove('hidden');
}
$('#quiz-next').onclick = nextQuestion;
$('#quiz-exit').onclick = () => { quiz.active = false; clearHighlight(); closeSheets(); toast('Quiz ended. Score ' + quiz.stats.score + ' / ' + quiz.stats.total); };

/* ============================== learn sheet ============================== */
function buildLearn() {
  const lg = $('#learn-legend'); lg.innerHTML = '';
  for (const [k, v] of Object.entries(DATA.categories)) {
    const s = document.createElement('span'); s.className = 'legend-item';
    s.innerHTML = '<span class="dot" style="background:rgb(' + v.color.map(c => Math.round(c * 255)).join(',') + ')"></span>' + v.label;
    lg.appendChild(s);
  }
  const list = $('#learn-list'); list.innerHTML = '';
  for (const sys of systems.values()) {
    const card = document.createElement('div'); card.className = 'learn-card';
    card.innerHTML = '<b>' + sys.label + '</b><p>' + sys.desc + '</p>';
    const b = document.createElement('button'); b.className = 'mini'; b.textContent = 'Study this system →';
    b.onclick = async () => {
      for (const s of systems.values()) { s.visible = s.id === sys.id; if (s.group) s.group.visible = s.visible; }
      await ensureVisible(sys.id);
      closeSheets(); updateChips(); buildSystemsList(); refreshLabelsSoon();
      toast('Studying: ' + sys.label + ' — tap any structure');
    };
    card.appendChild(b);
    list.appendChild(card);
  }
}
$('#more-learn').onclick = () => openSheet('learn-sheet');

/* ============================== bookmarks & saved views ============================== */
function saveView(name, selId = null) {
  const sysState = {};
  for (const sys of systems.values()) sysState[sys.id] = { v: sys.visible, o: sys.opacity };
  marks.push({ name, ts: Date.now(), cam: camera.position.toArray(), tgt: controls.target.toArray(), sys: sysState, sel: selId != null ? selId : (selected ? selected.id : null) });
  store.set('marks', marks);
  buildMarks();
  toast('Saved: ' + name);
}
function buildMarks() {
  const list = $('#marks-list'); list.innerHTML = '';
  if (!marks.length) { list.innerHTML = '<div class="sr-empty">No saved views yet. Open a structure and tap “Bookmark view”, or use More → Save current view.</div>'; return; }
  marks.forEach((m, i) => {
    const row = document.createElement('div'); row.className = 'mark-row';
    const nm = document.createElement('div'); nm.className = 'nm';
    nm.innerHTML = m.name + '<small>' + new Date(m.ts).toLocaleString() + '</small>';
    const go = document.createElement('button'); go.textContent = 'Open';
    go.onclick = async () => {
      for (const [id, st] of Object.entries(m.sys)) {
        const sys = systems.get(id); if (!sys) continue;
        await loadSystem(id);
        sys.visible = st.v; sys.opacity = st.o;
        if (sys.group) sys.group.visible = st.v;
        refreshSystem(sys);
      }
      camera.position.fromArray(m.cam); controls.target.fromArray(m.tgt); tween = null;
      if (m.sel != null && structById[m.sel]) { select(structById[m.sel]); }
      updateChips(); buildSystemsList(); closeSheets(); refreshLabelsSoon();
    };
    const del = document.createElement('button'); del.textContent = '🗑';
    del.onclick = () => { marks.splice(i, 1); store.set('marks', marks); buildMarks(); };
    row.append(nm, go, del);
    list.appendChild(row);
  });
}
$('#more-marks').onclick = () => openSheet('marks-sheet');
let nameDlgCb = null;
$('#more-saveview').onclick = () => {
  nameDlgCb = (name) => saveView(name || 'My view');
  $('#namedlg-title').textContent = 'Name this view';
  $('#namedlg-input').value = '';
  $('#namedlg').classList.remove('hidden');
};
$('#namedlg-ok').onclick = () => { const v = $('#namedlg-input').value.trim(); $('#namedlg').classList.add('hidden'); if (nameDlgCb) nameDlgCb(v); nameDlgCb = null; };
$('#namedlg-cancel').onclick = () => { $('#namedlg').classList.add('hidden'); nameDlgCb = null; };

/* ============================== themes ============================== */
const THEMES = {
  classic: { bg: 0xdcd4c0, hemi: 0.62, key: 1.15 },
  dark: { bg: 0x14171c, hemi: 0.55, key: 1.05 },
  space: { bg: 0x04060d, hemi: 0.45, key: 0.95 },
};
function setTheme(name) {
  settings.theme = name; store.set('settings', settings);
  document.documentElement.dataset.theme = name;
  const t = THEMES[name] || THEMES.classic;
  scene.background = new THREE.Color(t.bg);
  hemi.intensity = t.hemi; key.intensity = t.key;
  document.querySelectorAll('#theme-row button').forEach(b => b.classList.toggle('sel', b.dataset.themeBtn === name));
}
document.querySelectorAll('#theme-row button').forEach(b => b.onclick = () => setTheme(b.dataset.themeBtn));

/* ============================== poster ============================== */
$('#btn-poster').onclick = () => {
  renderer.render(scene, camera);
  canvas.toBlob(async (blob) => {
    if (!blob) { toast('Poster failed'); return; }
    const b64 = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
    if (window.AndroidBridge && AndroidBridge.savePoster) {
      AndroidBridge.savePoster(b64, 'anatomy-poster-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png');
      toast('Poster saved — check your gallery');
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'anatomy-poster.png'; a.click();
      toast('Poster downloaded');
    }
  }, 'image/png');
};

/* ============================== v3: muscle action demos ==============================
   The meshes are static and unrigged, so a demo rotates the whole body segment
   rigidly around the joint centre — a labelled simplification ("Simplified
   movement — rigid model"). Joint centres/axes were calibrated from the
   dataset's own bone bounding boxes (world: Y up, left = +X, front = +Z). */
const bcOf = (r) => { const b = r.bbox; return { x: (b[0] + b[3]) / 2, y: (b[1] + b[4]) / 2, z: (b[2] + b[5]) / 2 }; };
const escH = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DEMO_SYS = ['skeletal', 'muscular', 'joints'];
const ALL_SYS = ['skeletal', 'muscular', 'joints', 'cardiovascular', 'nervous', 'lymphatic', 'visceral'];
const SGN = (side) => side === 'left' ? 1 : -1;
function demoSideOK(r, side) {
  if (r.side) return r.side === side;
  const x = bcOf(r).x;
  return side === 'left' ? x >= -0.004 : x <= 0.004;
}
function segBase(r, side) { return DEMO_SYS.includes(r.sys) && !r.fas && demoSideOK(r, side); }
const SEGS = {
  arm: side => r => segBase(r, side) && Math.abs(bcOf(r).x) > 0.125 && bcOf(r).y < 1.405 && bcOf(r).y > 0.55,
  forearm: side => { const a = SEGS.arm(side); return r => a(r) && bcOf(r).y < 1.095; },
  hand: side => { const f = SEGS.forearm(side); return r => f(r) && bcOf(r).y < 0.855; },
  fingers: side => r => (r.sys === 'skeletal' && demoSideOK(r, side) && /phalanx of .* finger of hand/.test(r.n) && !/first finger/.test(r.n))
    || (r.sys === 'muscular' && demoSideOK(r, side) && !r.fas && bcOf(r).y < 0.845 && bcOf(r).y > 0.66 && Math.abs(bcOf(r).x) > 0.19),
  thumb: side => r => r.sys === 'skeletal' && demoSideOK(r, side) && (/first finger of hand/.test(r.n) || /first metacarpal/.test(r.n)),
  thigh: side => r => segBase(r, side) && bcOf(r).y < 0.875 && Math.abs(bcOf(r).x) > 0.028 && !/gluteus|piriformis|obturator|gemell|quadratus femoris|psoas/.test(r.n),
  shank: side => { const t = SEGS.thigh(side); return r => t(r) && bcOf(r).y < 0.445; },
  foot: side => r => segBase(r, side) && bcOf(r).y < 0.072 && Math.abs(bcOf(r).x) > 0.03,
  toes: side => r => r.sys === 'skeletal' && demoSideOK(r, side) && /phalanx of .* finger of foot/.test(r.n),
  head: () => r => !r.fas && bcOf(r).y > 1.505,
  trunk: () => r => !r.fas && bcOf(r).y > 1.03 && Math.abs(bcOf(r).x) < 0.145,
  jaw: () => r => r.base === 'Mandible',
};
const DEMOS = {
  'shoulder-flex': { label: 'Shoulder flexion–extension', sided: true, systems: DEMO_SYS, seg: 'arm', R: 0.17, dist: 0.95, center: s => [0.155 * SGN(s), 1.385, -0.030], axis: () => [1, 0, 0], range: [-105, 12], phase: a => a <= -12 ? 'Flexion' : a >= 6 ? 'Extension' : '' },
  'shoulder-abd': { label: 'Shoulder abduction–adduction', sided: true, systems: DEMO_SYS, seg: 'arm', R: 0.17, dist: 0.95, center: s => [0.155 * SGN(s), 1.385, -0.030], axis: s => [0, 0, SGN(s)], range: [0, 82], phase: a => a >= 45 ? 'Abduction' : a <= 8 ? 'Adduction (arm at side)' : '' },
  'shoulder-rot': { label: 'Shoulder rotation', sided: true, systems: DEMO_SYS, seg: 'arm', R: 0.17, dist: 0.95, center: s => [0.155 * SGN(s), 1.385, -0.030], axis: () => [0, 1, 0], range: [-40, 40], phase: a => Math.abs(a) >= 14 ? 'Rotation' : '' },
  'elbow-flex': { label: 'Elbow flexion–extension', sided: true, systems: DEMO_SYS, seg: 'forearm', R: 0.13, dist: 0.8, center: s => [0.232 * SGN(s), 1.088, -0.020], axis: () => [1, 0, 0], range: [-128, 0], phase: a => a <= -16 ? 'Flexion' : a >= -4 ? 'Extension (straight arm)' : '' },
  'forearm-rot': { label: 'Forearm pronation–supination', sided: true, systems: DEMO_SYS, seg: 'forearm', R: 0.13, dist: 0.8, center: s => [0.232 * SGN(s), 1.088, -0.020], axis: s => [0.026 * SGN(s), -0.238, 0.015], range: [-80, 80], phase: a => Math.abs(a) >= 20 ? 'Rotating' : '' },
  'wrist-flex': { label: 'Wrist flexion–extension', sided: true, systems: DEMO_SYS, seg: 'hand', R: 0.10, dist: 0.6, center: s => [0.258 * SGN(s), 0.850, -0.005], axis: () => [1, 0, 0], range: [-58, 52], phase: a => a <= -14 ? 'Flexion' : a >= 14 ? 'Extension' : '' },
  'wrist-dev': { label: 'Wrist deviation (radial–ulnar)', sided: true, systems: DEMO_SYS, seg: 'hand', R: 0.10, dist: 0.6, center: s => [0.258 * SGN(s), 0.850, -0.005], axis: s => [0, 0, SGN(s)], range: [-20, 30], phase: a => a >= 8 ? 'Radial deviation' : a <= -8 ? 'Ulnar deviation' : '' },
  'finger-flex': { label: 'Finger flexion–extension', sided: true, systems: DEMO_SYS, seg: 'fingers', R: 0.07, dist: 0.5, center: s => [0.297 * SGN(s), 0.786, 0.040], axis: () => [1, 0, 0], range: [0, 72], phase: a => a >= 30 ? 'Flexion (curling)' : a <= 6 ? 'Extension (straight)' : '' },
  'thumb-flex': { label: 'Thumb flexion–extension', sided: true, systems: DEMO_SYS, seg: 'thumb', R: 0.07, dist: 0.5, center: s => [0.288 * SGN(s), 0.842, 0.030], axis: s => [0, 0, SGN(s)], range: [-38, 0], phase: a => a <= -16 ? 'Flexion' : a >= -4 ? 'Extension' : '' },
  'hip-flex': { label: 'Hip flexion–extension', sided: true, systems: DEMO_SYS, seg: 'thigh', R: 0.16, dist: 1.15, center: s => [0.055 * SGN(s), 0.862, -0.020], axis: () => [1, 0, 0], range: [-100, 14], phase: a => a <= -14 ? 'Flexion' : a >= 8 ? 'Extension' : '' },
  'hip-abd': { label: 'Hip abduction–adduction', sided: true, systems: DEMO_SYS, seg: 'thigh', R: 0.16, dist: 1.15, center: s => [0.055 * SGN(s), 0.862, -0.020], axis: s => [0, 0, SGN(s)], range: [0, 44], phase: a => a >= 22 ? 'Abduction' : a <= 5 ? 'Adduction (leg at side)' : '' },
  'hip-rot': { label: 'Hip rotation', sided: true, systems: DEMO_SYS, seg: 'thigh', R: 0.16, dist: 1.15, center: s => [0.055 * SGN(s), 0.862, -0.020], axis: () => [0, 1, 0], range: [-34, 34], phase: a => Math.abs(a) >= 12 ? 'Rotation' : '' },
  'knee-flex': { label: 'Knee flexion–extension', sided: true, systems: DEMO_SYS, seg: 'shank', R: 0.15, dist: 0.95, center: s => [0.086 * SGN(s), 0.432, -0.028], axis: () => [1, 0, 0], range: [0, 118], phase: a => a >= 20 ? 'Flexion' : a <= 5 ? 'Extension (straight leg)' : '' },
  'knee-rot': { label: 'Knee rotation (tibia on femur)', sided: true, systems: DEMO_SYS, seg: 'shank', R: 0.15, dist: 0.95, center: s => [0.086 * SGN(s), 0.432, -0.028], axis: () => [0, 1, 0], range: [-24, 24], phase: a => Math.abs(a) >= 9 ? 'Rotation' : '' },
  'ankle-flex': { label: 'Ankle dorsiflexion–plantarflexion', sided: true, systems: DEMO_SYS, seg: 'foot', R: 0.11, dist: 0.55, center: s => [0.076 * SGN(s), 0.066, -0.038], axis: () => [1, 0, 0], range: [-24, 38], phase: a => a <= -9 ? 'Dorsiflexion' : a >= 12 ? 'Plantarflexion' : '' },
  'toe-flex': { label: 'Toe flexion–extension', sided: true, systems: DEMO_SYS, seg: 'toes', R: 0.07, dist: 0.45, center: s => [0.082 * SGN(s), 0.042, 0.048], axis: () => [1, 0, 0], range: [0, 38], phase: a => a >= 16 ? 'Flexion' : a <= 4 ? 'Extension' : '' },
  'neck-flex': { label: 'Neck flexion–extension', sided: false, systems: ALL_SYS, seg: 'head', R: 0.17, dist: 0.6, center: () => [0, 1.502, -0.028], axis: () => [1, 0, 0], range: [-24, 32], phase: a => a >= 10 ? 'Flexion' : a <= -8 ? 'Extension' : '' },
  'neck-rot': { label: 'Head rotation', sided: false, systems: ALL_SYS, seg: 'head', R: 0.17, dist: 0.6, center: () => [0, 1.502, -0.028], axis: () => [0, 1, 0], range: [-36, 36], phase: a => Math.abs(a) >= 12 ? 'Rotation' : '' },
  'neck-lat': { label: 'Neck lateral flexion', sided: false, systems: ALL_SYS, seg: 'head', R: 0.17, dist: 0.6, center: () => [0, 1.502, -0.028], axis: () => [0, 0, 1], range: [-20, 20], phase: a => Math.abs(a) >= 8 ? 'Lateral flexion' : '' },
  'trunk-flex': { label: 'Trunk flexion–extension', sided: false, systems: ALL_SYS, seg: 'trunk', R: 0.30, dist: 1.5, center: () => [0, 1.028, -0.030], axis: () => [1, 0, 0], range: [-14, 34], phase: a => a >= 10 ? 'Flexion' : a <= -6 ? 'Extension' : '' },
  'trunk-lat': { label: 'Trunk lateral flexion', sided: false, systems: ALL_SYS, seg: 'trunk', R: 0.30, dist: 1.5, center: () => [0, 1.028, -0.030], axis: () => [0, 0, 1], range: [-20, 20], phase: a => Math.abs(a) >= 8 ? 'Lateral flexion' : '' },
  'trunk-rot': { label: 'Trunk rotation', sided: false, systems: ALL_SYS, seg: 'trunk', R: 0.30, dist: 1.5, center: () => [0, 1.028, -0.030], axis: () => [0, 1, 0], range: [-24, 24], phase: a => Math.abs(a) >= 9 ? 'Rotation' : '' },
  'jaw-open': { label: 'Jaw opening–closing (TMJ)', sided: false, systems: DEMO_SYS, seg: 'jaw', R: 0.10, dist: 0.5, center: () => [0, 1.560, -0.002], axis: () => [1, 0, 0], range: [0, 23], phase: a => a >= 8 ? 'Opening' : a <= 2 ? 'Closed' : '' },
};
async function startDemo(demoId, opts = {}) {
  const def = DEMOS[demoId]; if (!def) return;
  stopDemo();
  clearSolo();
  const rec = opts.rec || null;
  const side = (opts.side === 'left' || opts.side === 'right') ? opts.side : (rec && rec.side) || 'left';
  closeSheets();
  if (selected) select(null);
  if (rec) { const st = structState.get(rec.id); if (st && (st.hidden || st.faded)) { st.hidden = false; st.faded = false; structState.set(rec.id, st); } }
  for (const sid of def.systems) await ensureVisible(sid);
  const center = new THREE.Vector3(...def.center(side));
  const axis = new THREE.Vector3(...def.axis(side)).normalize();
  const segFn = SEGS[def.seg](side);
  const R = def.R || 0.17;
  const moving = new Set(), statics = new Set();
  for (const r of structById) {
    if (!r || !r.meshes || !r.meshes.length) continue;
    if (segFn(r)) { moving.add(r.id); continue; }
    if (!def.systems.includes(r.sys) || r.fas) continue;
    const c = bcOf(r);
    const d2 = (c.x - center.x) ** 2 + (c.y - center.y) ** 2 + (c.z - center.z) ** 2;
    if (d2 < R * R) statics.add(r.id);
  }
  if (rec && !moving.has(rec.id) && !statics.has(rec.id)) statics.add(rec.id);
  const hiddenSys = [];
  systems.forEach((s, id) => { if (!def.systems.includes(id) && s.group && s.group.visible) { s.group.visible = false; hiddenSys.push(id); } });
  const pivot = new THREE.Group(); pivot.position.copy(center); scene.add(pivot);
  demo = { id: demoId, def, side, center, axis, moving, statics, rec, pivot, playing: true, elapsed: 0, angle: 0, meshes: [], hiddenSys, _phase: null };
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);
  for (const r of structById) {
    if (r && moving.has(r.id)) for (const m of r.meshes) {
      // snapshot the EXACT original local transform: attach() back would keep the
      // rotated world pose, so exit must restore these values verbatim.
      m.userData.demoHome = { parent: m.parent, pos: m.position.clone(), quat: m.quaternion.clone(), scale: m.scale.clone() };
      pivot.attach(m); demo.meshes.push(m);
    }
  }
  if (rec) highlight(rec);
  flyTo(center, def.dist || 0.8);
  $('#demo-title').textContent = def.label + (def.sided ? ' · ' + cap(side) + ' side' : '') + (rec ? ' · ' + cap(rec.base) : '');
  $('#demo-phase').textContent = '';
  $('#demo-play').textContent = '⏸ Pause';
  $('#demo-bar').classList.remove('hidden');
  refreshLabelsSoon();
}
function stopDemo() {
  if (!demo) return;
  const d = demo; demo = null;
  for (const m of d.meshes) {
    const h = m.userData.demoHome; if (!h) continue;
    h.parent.add(m);
    m.position.copy(h.pos); m.quaternion.copy(h.quat); m.scale.copy(h.scale);
    delete m.userData.demoHome;
  }
  if (d.rec) for (const m of d.rec.meshes) { m.material.emissive.setHex(0x000000); m.material.emissiveIntensity = 1; }
  scene.remove(d.pivot);
  for (const id of d.hiddenSys) { const s = systems.get(id); if (s && s.group) s.group.visible = s.visible; }
  $('#demo-bar').classList.add('hidden');
  for (const s of systems.values()) if (s.loaded) refreshSystem(s);
  refreshLabelsSoon();
}
function updateDemo(dt) {
  if (demo.playing) demo.elapsed += dt * 1000;
  const T = 4400, u = (demo.elapsed % T) / T;
  let k;
  if (u < 0.36) { const x = u / 0.36; k = x * x * (3 - 2 * x); }
  else if (u < 0.52) k = 1;
  else if (u < 0.88) { const x = (u - 0.52) / 0.36; k = 1 - x * x * (3 - 2 * x); }
  else k = 0;
  const ang = demo.def.range[0] + (demo.def.range[1] - demo.def.range[0]) * k;
  demo.angle = ang;
  demo.pivot.quaternion.setFromAxisAngle(demo.axis, ang * Math.PI / 180);
  const ph = demo.def.phase ? demo.def.phase(ang) : '';
  if (ph !== demo._phase) { demo._phase = ph; $('#demo-phase').textContent = ph ? '● ' + ph : ''; }
}
$('#demo-play').onclick = () => { if (!demo) return; demo.playing = !demo.playing; $('#demo-play').textContent = demo.playing ? '⏸ Pause' : '▶ Play'; };
$('#demo-exit').onclick = () => stopDemo();

/* ---- action phrases: every listed action becomes a chip; playable where a
   joint-movement demo exists, honestly labelled (with a reason) where not. ---- */
const REASON_TEXT = {
  eyeball: 'No demo — the eyeball rotates inside its socket; there is no body segment to rotate.',
  facial: 'No demo — facial-expression movement is skin and soft tissue, not a joint rotation.',
  airway: 'No demo — vocal-fold and airway adjustment is soft-tissue movement.',
  swallow: 'No demo — swallowing and tongue/pharynx movement is soft tissue, not a joint rotation.',
  hyoid: 'No demo — the hyoid bone floats in soft tissue; it has no joint to rotate around.',
  scapula: 'No demo — the scapula glides over the rib cage; it has no hinge axis in this model.',
  respiratory: 'No demo — breathing moves the ribs and diaphragm as a pump, not as one joint rotation.',
  sphincter: 'No demo — a sphincter closes by squeezing, not by joint rotation.',
  stabilize: 'No demo — this action stabilises a joint rather than moving it.',
  subtalar: 'No demo — inversion/eversion happens at the subtalar joint, a complex gliding joint.',
  translation: 'No demo — this is a sliding (translation) movement, not a rotation.',
  combined: 'No demo — this is a combined movement of several joints at once, not a single rotation.',
  spread: 'No demo — spreading rotates each digit around its own knuckle; not modelled.',
  soft: 'No joint-movement demo for this action (soft-tissue / support action).',
};
function actionPhrases(text) {
  if (!text) return [];
  const parts = []; let depth = 0, cur = '';
  const push = () => { const s = cur.replace(/\s+/g, ' ').trim(); cur = ''; if (s) parts.push(s); };
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ';' || ch === ',')) { push(); continue; }
    if (depth === 0 && ch === '.' && cur.trim().length > 3) { push(); continue; }
    cur += ch;
  }
  push();
  const out = [];
  for (let s of parts) {
    // split "flexion ... and rotation ..." into two actions when both halves move something
    const halves = s.split(/\s+and\s+(?=[a-z ]*(flex|extend|extens|rotat|abduct|adduct|pronat|supinat|dorsiflex|plantar))/i);
    for (let h of halves) {
      h = h.replace(/^(alone|together|unilaterally|bilaterally|both|also|and)\b\s*(\([^)]*\))?\s*:?\s*/i, '').trim();
      if (h.length > 2 && !/antagonist/i.test(h) && !/blood\s*=/i.test(h) && !/^[\s\|\=\*\.\-]+$/.test(h)) out.push(h);
    }
  }
  const seen = new Set();
  return out.filter(h => { const k = h.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
function jointForMuscle(rec) {
  if (!rec) return null;
  const b = ' ' + (rec.base || '').toLowerCase() + ' ';
  const has = re => re.test(b);
  if (has(/masseter|temporalis|pterygoid|digastric|mylohyoid|geniohyoid|stylohyoid/)) return 'jaw';
  if (has(/deltoid|supraspinatus|infraspinatus|subscapularis|teres|pectoralis|latissimus|coracobrachialis/)) return 'shoulder';
  if (has(/pronator|supinator/)) return 'forearm';
  if (has(/biceps brachii|brachialis|brachioradialis|triceps|anconeus/)) return 'elbow';
  if (has(/carpi/)) return 'wrist';
  if (has(/pollicis|thenar/)) return 'thumb';
  if (has(/hallucis/)) return 'toe';
  if (has(/digitorum|digiti minimi|interossei|lumbrical|indicis/)) return rec.region === 'Lower Limb' ? 'toe' : 'finger';
  if (has(/gluteus|iliopsoas|psoas|piriformis|obturator|gemell|quadratus femoris|tensor fasciae latae|pectineus|sartorius/)) return 'hip';
  if (has(/femoris|vastus|semitendinosus|semimembranosus|gracilis|popliteus/)) return 'knee';
  if (has(/gastrocnemius|soleus|tibialis|peroneus|fibularis|plantaris/)) return 'ankle';
  if (has(/sternocleidomastoid|scalen|longus colli|longus capitis|splenius|semispinalis|capitis|trapezius/)) return 'neck';
  if (has(/abdominis|obliquus|oblique|quadratus lumborum|erector|multifidus|rotatores|spinalis|iliocostalis|longissimus/)) return 'trunk';
  const oi = ((rec.att && rec.att.o) || '') + ' ' + ((rec.att && rec.att.i) || '');
  if (/humerus/i.test(oi)) return 'shoulder';
  if (/femur/i.test(oi)) return 'hip';
  if (/tibia|fibula/i.test(oi)) return 'knee';
  if (/mandible/i.test(oi)) return 'jaw';
  return null;
}
const JOINT_DEMOS = { shoulder: ['shoulder-flex', 'shoulder-abd', 'shoulder-rot'], elbow: ['elbow-flex'], forearm: ['forearm-rot'], wrist: ['wrist-flex', 'wrist-dev'], finger: ['finger-flex'], thumb: ['thumb-flex'], hip: ['hip-flex', 'hip-abd', 'hip-rot'], knee: ['knee-flex', 'knee-rot'], ankle: ['ankle-flex'], toe: ['toe-flex'], neck: ['neck-flex', 'neck-rot', 'neck-lat'], trunk: ['trunk-flex', 'trunk-lat', 'trunk-rot'], jaw: ['jaw-open'] };
function muscleJointDemos(rec) { const j = jointForMuscle(rec); return j ? (JOINT_DEMOS[j] || []) : []; }
function classifyPhrase(p, rec) {
  const t = ' ' + p.toLowerCase().replace(/[()]/g, ' ') + ' ';
  const R = re => re.test(t);
  if (R(/mandible|temporomandibular|\bjaw\b|closing of the mouth|opening of the mouth/)) return { demo: 'jaw-open' };
  const rb = rec ? ' ' + rec.base.toLowerCase() + ' ' : '';
  if (/^(superior|inferior|medial|lateral) (rectus|oblique) muscle$/.test(rec ? rec.base.toLowerCase() : '') || /levator palpebrae|orbicularis oculi/.test(rb)) return { reason: 'eyeball' };
  if (/crico-arytenoid|cricothyroid|thyro-arytenoid|vocalis|aryepiglottic|thyroepiglottic/.test(rb)) return { reason: 'airway' };
  if (/glossus/.test(rb)) return { reason: 'swallow' };
  if (R(/eyeball|eyelid|intorsion|extorsion/)) return { reason: 'eyeball' };
  if (R(/vocal|rima glottidis|arytenoid cartilage|thyroid cartilage/)) return { reason: 'airway' };
  if (R(/corner of the mouth|angle of mouth|smile|nostril|cheek|\blips?\b|forehead|scalp|\bnose\b|facial|eyebrow|draws the skin|mastication|chewing|suckle|nasal septum/)) return { reason: 'facial' };
  if (R(/hyoid/)) return { reason: 'hyoid' };
  if (R(/larynx|pharynx|swallow|deglutition|tongue|palate|uvula|oral cavity/)) return { reason: 'swallow' };
  if (R(/stabilis|stabiliz/)) return { reason: 'stabilize' };
  if (R(/scapula/)) return { reason: 'scapula' };
  if (R(/\bribs?\b|rib cage|respirat|inspirat|expirat|diaphragm|breath/)) return { reason: 'respiratory' };
  if (R(/sphincter|constrict/)) return { reason: 'sphincter' };
  if (R(/propriocept/)) return { reason: 'soft' };
  let mv = null;
  if (R(/pronat/)) mv = 'pron'; else if (R(/supinat/)) mv = 'sup';
  else if (R(/dorsiflex/)) mv = 'dorsi'; else if (R(/plantar/)) mv = 'plantar';
  else if (R(/abduct/)) mv = 'abd'; else if (R(/adduct/)) mv = 'add';
  else if (R(/rotat/)) mv = 'rot';
  else if (R(/flex/)) mv = 'flex'; else if (R(/extend|extens/)) mv = 'ext';
  else if (R(/invert|inversion|evert|eversion/)) return { reason: 'subtalar' };
  else if (R(/oppos/)) return { reason: 'combined' };
  else if (R(/circumduct/)) return { reason: 'combined' };
  else if (R(/protrud|protract|retract/)) return { reason: 'translation' };
  else if (R(/elevat|depress/)) return { reason: 'soft' };
  if (!mv) return { reason: 'soft' };
  let j = null;
  if (rec && /triceps/.test(rec.base.toLowerCase()) && R(/long head/)) j = 'shoulder';
  else if (R(/shoulder|humerus|\barm\b/)) j = 'shoulder';
  else if (R(/elbow/)) j = 'elbow';
  else if (R(/forearm/)) j = (mv === 'pron' || mv === 'sup') ? 'forearm' : 'elbow';
  else if (R(/wrist/)) j = 'wrist';
  else if (R(/thumb|pollicis|pollex/)) j = 'thumb';
  else if (R(/hallux|great toe|\btoe/)) j = 'toe';
  else if (R(/finger|digitorum|interphalangeal|metacarpophalangeal|digiti|\bdigit/)) j = 'finger';
  else if (R(/\bhip\b|thigh/)) j = 'hip';
  else if (R(/knee|tibia/)) j = 'knee';
  else if (R(/ankle|\bfoot\b|\bfeet\b/)) j = 'ankle';
  else if (R(/neck|\bhead\b|atlanto|cervical/)) j = 'neck';
  else if (R(/trunk|torso|vertebral|lumbar|\bspine\b/)) j = 'trunk';
  if (!j) j = jointForMuscle(rec);
  if (!j) return { reason: 'soft' };
  const lat = R(/lateral/);
  switch (j) {
    case 'shoulder': return { demo: mv === 'abd' || mv === 'add' ? 'shoulder-abd' : mv === 'rot' ? 'shoulder-rot' : 'shoulder-flex' };
    case 'elbow': return { demo: (mv === 'pron' || mv === 'sup') ? 'forearm-rot' : 'elbow-flex' };
    case 'forearm': return { demo: 'forearm-rot' };
    case 'wrist': return { demo: (mv === 'abd' || mv === 'add') ? 'wrist-dev' : 'wrist-flex' };
    case 'finger': return (mv === 'abd' || mv === 'add') ? { reason: 'spread' } : { demo: 'finger-flex' };
    case 'thumb': return (mv === 'flex' || mv === 'ext') ? { demo: 'thumb-flex' } : { reason: 'combined' };
    case 'toe': return (mv === 'abd' || mv === 'add') ? { reason: 'spread' } : { demo: 'toe-flex' };
    case 'hip': return { demo: mv === 'abd' || mv === 'add' ? 'hip-abd' : mv === 'rot' ? 'hip-rot' : 'hip-flex' };
    case 'knee': return { demo: mv === 'rot' ? 'knee-rot' : 'knee-flex' };
    case 'ankle': return { demo: 'ankle-flex' };
    case 'neck': return { demo: mv === 'rot' ? 'neck-rot' : lat ? 'neck-lat' : 'neck-flex' };
    case 'trunk': return { demo: mv === 'rot' ? 'trunk-rot' : lat ? 'trunk-lat' : 'trunk-flex' };
    case 'jaw': return { demo: 'jaw-open' };
  }
  return { reason: 'soft' };
}
/* bones & joint structures expose the movements of the joints they form */
function jointDemosFor(rec) {
  const out = new Set(); const add = (...ids) => ids.forEach(i => out.add(i));
  const n = ' ' + rec.n.toLowerCase() + ' '; const b = rec.base;
  if (rec.sys === 'joints') {
    if (/glenohumeral|shoulder joint/.test(n)) add('shoulder-flex', 'shoulder-abd', 'shoulder-rot');
    if (/elbow joint/.test(n)) add('elbow-flex');
    if (/radio-ulnar|radioulnar/.test(n)) add('forearm-rot');
    if (/radiocarpal|wrist joint/.test(n)) add('wrist-flex', 'wrist-dev');
    if (/hip joint/.test(n)) add('hip-flex', 'hip-abd', 'hip-rot');
    if (/knee joint|cruciate|meniscus/.test(n)) add('knee-flex', 'knee-rot');
    if (/temporomandibular/.test(n)) add('jaw-open');
    if (/atlanto/.test(n)) add('neck-flex', 'neck-rot', 'neck-lat');
    if (/tibiofibular/.test(n)) add('knee-flex');
    if (/acromioclavicular|sternoclavicular/.test(n)) add('shoulder-abd', 'shoulder-flex');
    if (/metacarpophalangeal|interphalangeal/.test(n) && !/foot/.test(n)) add('finger-flex');
    if (/metatarsophalangeal/.test(n) || (/interphalangeal/.test(n) && /foot/.test(n))) add('toe-flex');
    if (/ankle joint|talocrural/.test(n)) add('ankle-flex');
    if (/coracohumeral|transverse humeral|glenoid labrum|conoid ligament|trapezoid ligament|interclavicular/.test(n)) add('shoulder-flex', 'shoulder-abd', 'shoulder-rot');
    if (/annular ligament of radius/.test(n)) add('elbow-flex', 'forearm-rot');
    if (/interosseous membrane of forearm/.test(n)) add('forearm-rot', 'elbow-flex');
    if (/radial collateral ligament|ulnar collateral ligament/.test(n) && !/wrist/.test(n)) add('elbow-flex');
    if (/carpometacarpal|intercarpal|metacarpal|scaphotriquetral|ulnocarpal|radiate carpal|radioscaphocapitate|pisotriquetral|scaphotrapeziotrapezoid|triquetrocapitate|ulnocapitate|ulnolunate|ulnotriquetral/.test(n)) { add('wrist-flex', 'wrist-dev'); if (/metacarpal/.test(n)) add('finger-flex'); }
    if (/iliofemoral|ischiofemoral|pubofemoral|transverse acetabular|ligament of head of femur|acetabular labrum/.test(n)) add('hip-flex', 'hip-abd', 'hip-rot');
    if (/sacro-iliac|sacrospinous|sacrotuberous|iliolumbar|pubic ligament|pubic symphysis|interpubic|sacrococcygeal|obturator membrane/.test(n)) add('trunk-flex', 'trunk-lat', 'trunk-rot');
    if (/popliteal|fibular collateral|tibial collateral|meniscopatellar|transverse ligament of knee|infrapatellar|ligament of fibular head/.test(n)) add('knee-flex', 'knee-rot');
    if (/interosseous membrane of leg/.test(n)) add('knee-flex', 'ankle-flex');
    if (/talocalcaneal|calcaneocuboid|calcaneonavicular|cuneonavicular|tarsometatarsal|cuneometatarsal|metatarsal|talonavicular|tibiotalar|tibiocalcaneal|tibionavicular|long plantar|plantar calcaneo|plantar cuneo|intercuneiform|cuneocuboid|intersesamoid/.test(n)) { add('ankle-flex'); if (/metatarsal|tarsometatarsal|intersesamoid/.test(n)) add('toe-flex'); }
    if (/intervertebral disc|nucleus pulposus/.test(n)) { add('trunk-flex', 'trunk-lat', 'trunk-rot'); if (/disc c|pulposus c/.test(n)) add('neck-flex', 'neck-rot', 'neck-lat'); }
    if (/longitudinal ligament|ligamenta flava|interspinous|supraspinous|costotransverse|radiate ligament of head of rib|intra-articular ligament of head of rib|intercostal membrane/.test(n)) add('trunk-flex', 'trunk-lat', 'trunk-rot');
    if (/nuchal ligament/.test(n)) add('neck-flex', 'neck-rot', 'neck-lat', 'trunk-flex');
    if (/sphenomandibular|stylomandibular/.test(n)) add('jaw-open');
  }
  if (rec.sys === 'skeletal') {
    if (b === 'Humerus') add('shoulder-flex', 'shoulder-abd', 'shoulder-rot', 'elbow-flex');
    else if (b === 'Scapula' || b === 'Clavicle') add('shoulder-flex', 'shoulder-abd', 'shoulder-rot');
    else if (b === 'Radius' || b === 'Ulna') add('elbow-flex', 'forearm-rot', 'wrist-flex', 'wrist-dev');
    else if (b === 'Femur') add('hip-flex', 'hip-abd', 'hip-rot', 'knee-flex');
    else if (b === 'Patella') add('knee-flex');
    else if (b === 'Tibia' || b === 'Fibula') add('knee-flex', 'knee-rot', 'ankle-flex');
    else if (b === 'Hip bone' || b === 'Sacrum') add('hip-flex', 'hip-abd', 'hip-rot');
    else if (b === 'Mandible') add('jaw-open');
    else if (/metacarpal|phalanx of .* of hand|Scaphoid|Lunate|Triquetrum|Pisiform|Trapezium|Trapezoid|Capitate|Hamate/.test(b)) { add('wrist-flex', 'wrist-dev', 'finger-flex'); if (/first/i.test(b)) add('thumb-flex'); }
    else if (/metatarsal|phalanx of .* of foot|Calcaneus|Talus|Navicular|Cuboid|Cuneiform|cuneiform|Sesamoid bones of foot/.test(b)) add('ankle-flex', 'toe-flex');
    else if (/^Vertebra /.test(b) || b === 'Atlas (C1)' || b === 'Axis (C2)') { add('trunk-flex', 'trunk-lat', 'trunk-rot'); if (/Vertebra C|Atlas|Axis/.test(b)) add('neck-flex', 'neck-rot', 'neck-lat'); }
    else if (/sternum|rib|xiphoid/i.test(b) || b === 'Coccyx') add('trunk-flex', 'trunk-lat', 'trunk-rot');
    else if (rec.cat === 'bone' && bcOf(rec).y > 1.5) add('neck-flex', 'neck-rot');
  }
  return [...out].filter(id => DEMOS[id]);
}
function renderMoves(rec) {
  const box = $('#sheet-moves');
  box.innerHTML = '';
  let html = '';
  const hasAtt = !!(rec.att && rec.att.a);
  if (hasAtt) {
    const chips = actionPhrases(rec.att.a).map(p => Object.assign({ text: p }, classifyPhrase(p, rec)));
    const playable = chips.filter(c => c.demo);
    if (chips.length) {
      html += '<div class="moves-h">⚙ Muscle actions <span class="moves-sub">Tap a ▶ action to watch that movement. Actions without ▶ are not joint rotations \\u2014 tap one to see why.</span></div>';
      if (playable.length) html += '<button class="big-act" data-demo="' + playable[0].demo + '">▶ Show Action \\u2014 ' + DEMOS[playable[0].demo].label + '</button>';
      html += '<div class="chipwrap">' + chips.map(c => c.demo
        ? '<button class="achip play" data-demo="' + c.demo + '">▶ ' + escH(c.text) + '</button>'
        : '<button class="achip" data-reason="' + (c.reason || 'soft') + '">' + escH(c.text) + '</button>').join('') + '</div>';
    }
  }
  if (!hasAtt) {
    const jd = rec.sys === 'muscular' ? muscleJointDemos(rec) : jointDemosFor(rec);
    if (jd.length) {
      html += '<div class="moves-h">🦴 Joint movements <span class="moves-sub">This structure takes part in these joint movements \\u2014 tap to watch.</span></div><div class="chipwrap">' +
        jd.map(id => '<button class="achip play" data-demo="' + id + '">▶ ' + DEMOS[id].label + '</button>').join('') + '</div>';
    }
  }
  if (!html) { box.classList.add('hidden'); return; }
  box.innerHTML = html;
  box.classList.remove('hidden');
}
$('#sheet-moves').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.demo) {
    const rec = selected;
    closeSheets();
    startDemo(b.dataset.demo, { side: rec ? rec.side : null, rec });
  } else if (b.dataset.reason) {
    toast(REASON_TEXT[b.dataset.reason] || REASON_TEXT.soft, 3400);
  }
});

/* ============================== render loop ============================== */
const clock = new THREE.Clock();
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  if (tween) {
    tween.t += dt / tween.dur;
    const k = tween.t >= 1 ? 1 : (tween.t < 0.5 ? 2 * tween.t * tween.t : 1 - Math.pow(-2 * tween.t + 2, 2) / 2);
    camera.position.lerpVectors(tween.fromP, tween.toP, k);
    controls.target.lerpVectors(tween.fromT, tween.toT, k);
    if (tween.t >= 1) tween = null;
  }
  if (demo) updateDemo(dt);
  controls.update();
  if (settings.labels) {
    // v3.2: while the user is pinching/dragging, spend the frame budget on
    // rendering only — label targets and occlusion sweeps resume on release.
    if (!interacting) {
      labelTimer -= dt;
      if (labelTimer <= 0) { computeLabelTargets(); labelTimer = 0.25; }
      if (!smoothMode) { // Smooth mode: label occlusion is disabled entirely
        occlTimer -= dt;
        if (occlTimer <= 0) { updateOcclusionBatch(); occlTimer = 0.3; }
      }
    }
    updateLabels();
  } else if (labelTargets.length) { labelTargets = []; labelOccl.clear(); updateLabels(); }
  renderer.render(scene, camera);
}

window.__atlas = {
  scene, systems, structById, THREE, camera, controls,
  get selected() { return selected; },
  get DATA() { return DATA; },
  get focusMode() { return focusMode; },
  get fasciaOn() { return fasciaOn; },
  get soloId() { return soloId; },
  studyAlone, gotoStructure, setFocusMode, setFascia, select, runSearch,
  // v3
  studyGroup, startDemo, stopDemo, classifyPhrase, actionPhrases, jointDemosFor, muscleJointDemos, DEMOS, ORGAN_GROUPS,
  // v3.1
  get GROUPS() { return GROUPS; }, groupOf, parentOf, openStructure,
  geomReports, verifyGeometry,
  // v3.2
  effectiveVis, setSmoothMode, get smoothMode() { return smoothMode; },
  get pixelRatio() { return renderer.getPixelRatio(); },
  get labelTargetNames() { return labelTargets.map(t => t.rec.n); },
  get labelOcclSize() { return labelOccl.size; },
  seeInside, exitInside, get insideView() { return insideView ? { ids: [...insideView.ids], clipZ: clipPlanes.z.constant } : null; },
  setDissectMode, dissectRecords, restoreIds, undoDissect, restoreAllDissected, peelLayer,
  get dissectMode() { return dissectMode; },
  get dissectStack() { return dissectStack.map(b => ({ label: b.label, ids: b.ids.slice(), stage: b.stage })); },
  dissectedIds, childrenOf, openPartsSheet,
  get soloGroupIds() { return soloGroupIds; },
  get demo() { return demo ? { id: demo.id, playing: demo.playing, moving: demo.moving.size, statics: demo.statics.size, angle: demo.angle } : null; },
};

/* ============================== init ============================== */
(async function init() {
  showLoading('Loading atlas data…');
  try {
    DATA = await (await fetch('data/structures.json')).json();
  } catch (e) { $('#loading-text').textContent = 'Failed to load data: ' + e.message; return; }
  for (const s of DATA.structures) {
    s.meshes = [];
    s._n = s.n.toLowerCase().replace(/\s+/g, ' '); // v3.1: search must be case-insensitive — some names carry capitals ('vagus nerve (X)', '(M3 segment)')
    structById[s.id] = s;
    structByKey.set(s.sys + '|' + s.node, s);
    structBySanKey.set(s.sys + '|' + sanitizeNodeName(s.node), s);
  }
  for (const s of DATA.systems) {
    systems.set(s.id, { id: s.id, label: s.label, desc: s.desc, count: s.count, loaded: false, loading: false, visible: true, opacity: 1, peelOp: null, group: null });
  }
  buildGroups(); // v3.1: whole-structure groups (deltoid parts, lung lobes, heart, ...)
  setTheme(settings.theme || 'classic');
  $('#labels-state').textContent = settings.labels ? 'on' : 'off';
  $('#smooth-state').textContent = smoothMode ? 'on' : 'off';
  updateDissectUI();
  updateFocusUI(); updateFasciaUI();
  updateChips(); buildSystemsList(); buildLearn(); buildMarks();
  updateClip();
  animate();
  setTimeout(() => $('#hint').classList.add('fade'), 6000);
  await loadSystem('skeletal');
  hideLoading();
})();
