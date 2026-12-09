/* Scan SP — 3D OSM2World (modo 3D padrão).
 *
 * A cidade é gerada pelo OSM2World 0.4.0 (CLI Java, dados reais do
 * OpenStreetMap) em QUADRANTES (tiles) de ~0,83 x 1,58 km, otimizados
 * com gltf-transform (Draco + texturas 512px): o quadrante da
 * Regente Feijó saiu de 63 MB para 3,5 MB. O manifesto
 * data/tiles.json lista os quadrantes gerados (id, bbox, arquivo,
 * tamanho); a cena carrega só os 3x3 quadrantes ao redor do ônibus
 * seguido e descarrega os distantes. São Paulo inteira num GLB só é
 * impossível (projeção: ~1.150 quadrantes, ~2-4 GB) — por isso o
 * modelo é por quadrante e cresce aos poucos (ver README).
 *
 * Alinhamento (verificado numericamente, não assumido):
 * cada GLB sai em metros, origem no CENTRO do <bounds> do seu .osm
 * (x leste, y cima, z sul, R=6378137). A cena usa UMA origem global
 * (LAT0/LON0 = centro do quadrante protótipo) e posiciona cada
 * quadrante carregado no deslocamento do seu centro em relação a
 * ela, com a mesma projeção. O ônibus usa a mesma projeção sobre o
 * shape GTFS da linha, por isso anda em cima da rua do modelo 3D.
 * Conferido no protótipo com prédios de calibração e com o prédio
 * de 93,81 m do OSM: erro de ~2 m.
 *
 * Sem quadrante gerado na área, o ônibus aparece mesmo assim sobre
 * o trajeto desenhado (chão plano) e a página avisa, com um botão
 * para o "3D clássico" (MapLibre, que cobre a cidade toda).
 */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

// --- projeção local (metros), origem global = centro do quadrante protótipo ---
const LAT0 = -23.55975, LON0 = -46.56775, R = 6378137;
const COS_LAT0 = Math.cos((LAT0 * Math.PI) / 180);
function toLocal(lat, lon) {
  return {
    x: ((lon - LON0) * Math.PI / 180) * R * COS_LAT0,
    z: -((lat - LAT0) * Math.PI / 180) * R,
  };
}

// --- motor de horários (mínimo necessário, igual ao app.js) ---
let LINES = null, STOPS = null, PATTERNS = null, SHAPES = null;
const shapeCumCache = new Map();
function haversineKm(aLat, aLon, bLat, bLon) {
  const Rk = 6371, dLa = ((bLat - aLat) * Math.PI) / 180, dLo = ((bLon - aLon) * Math.PI) / 180;
  const la1 = (aLat * Math.PI) / 180, la2 = (bLat * Math.PI) / 180;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) ** 2;
  return 2 * Rk * Math.asin(Math.sqrt(h));
}
function bearingDeg(aLat, aLon, bLat, bLon) {
  const dLo = ((bLon - aLon) * Math.PI) / 180;
  const la1 = (aLat * Math.PI) / 180, la2 = (bLat * Math.PI) / 180;
  const y = Math.sin(dLo) * Math.cos(la2);
  const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLo);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function shapeGeom(shapeIdx) {
  if (shapeCumCache.has(shapeIdx)) return shapeCumCache.get(shapeIdx);
  const pts = SHAPES[shapeIdx][1], cum = [0];
  for (let i = 1; i < pts.length; i++)
    cum.push(cum[i - 1] + haversineKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) * 1000);
  const g = { pts, cum, total: cum[cum.length - 1] };
  shapeCumCache.set(shapeIdx, g);
  return g;
}
function pointAlongShape(shapeIdx, distM) {
  const g = shapeGeom(shapeIdx);
  const d = Math.max(0, Math.min(g.total, distM));
  let lo = 0, hi = g.cum.length - 1;
  while (lo < hi - 1) { const mid = (lo + hi) >> 1; if (g.cum[mid] <= d) lo = mid; else hi = mid; }
  const segLen = g.cum[lo + 1] - g.cum[lo];
  const f = segLen <= 0 ? 0 : (d - g.cum[lo]) / segLen;
  const a = g.pts[lo], b = g.pts[lo + 1] || a;
  return { lat: a[0] + (b[0] - a[0]) * f, lon: a[1] + (b[1] - a[1]) * f, heading: bearingDeg(a[0], a[1], b[0], b[1]) };
}
function busState(patIdx, dep, now) {
  const p = PATTERNS[patIdx], seq = p[5];
  const t = now - dep;
  let i = 0;
  while (i < seq.length - 2 && seq[i + 1][1] <= t) i++;
  const a = seq[i], b = seq[i + 1];
  const span = b[1] - a[1];
  const f = span <= 0 ? 0 : Math.min(1, Math.max(0, (t - a[1]) / span));
  const pos = pointAlongShape(p[7], a[2] + (b[2] - a[2]) * f);
  return { patIdx, dep, lat: pos.lat, lon: pos.lon, heading: pos.heading,
    nextStopIdx: b[0], etaSec: dep + b[1] - now, done: t >= seq[seq.length - 1][1] };
}
function activeBusesForPattern(patIdx, now, weekday) {
  const p = PATTERNS[patIdx];
  const svc = LINES.services[p[2]];
  if (!svc || svc[1][weekday] !== 1) return [];
  const seq = p[5], dur = seq[seq.length - 1][1], out = [];
  for (const [ws, we, hw] of p[6]) {
    if (hw <= 0) continue;
    let k = Math.max(0, Math.ceil((now - dur - ws) / hw));
    for (;; k++) {
      const dep = ws + k * hw;
      if (dep > now || dep > we) break;
      if (dep + dur < now) continue;
      out.push({ patIdx, dep });
    }
  }
  return out;
}

// --- relógio: ?t=HH:MM:SS congela a hora inicial (o ônibus anda a partir dela); ?date=AAAA-MM-DD define o dia da semana ---
function parseHMS(s) { const [h, m, sec] = s.split(":").map(Number); return h * 3600 + m * 60 + (sec || 0); }
const tParam = params.get("t");
const dateParam = params.get("date") || "2026-12-08"; // terça-feira (cenário do teste)
const baseDate = new Date(dateParam + "T12:00:00-03:00");
const WEEKDAY = (baseDate.getDay() + 6) % 7; // Mon=0..Sun=6
const startReal = Date.now();
const baseNow = tParam ? parseHMS(tParam) : (() => { const d = new Date(); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); })();
function nowSec() { return baseNow + Math.floor((Date.now() - startReal) / 1000); }
function fmtClock(sec) { sec = ((sec % 86400) + 86400) % 86400; return String(Math.floor(sec / 3600)).padStart(2, "0") + ":" + String(Math.floor((sec % 3600) / 60)).padStart(2, "0"); }
function fmtEta(sec) { if (sec < 0) sec = 0; if (sec < 60) return sec + "s"; return Math.round(sec / 60) + " min"; }

const PAT_IDX = Number(params.get("pat") ?? 266); // 266 = 2100-10 sentido Pça. da Sé
const DEP_PARAM = params.get("dep") ? Number(params.get("dep")) : null;

window.__o2w = { ready: false, error: null, bus: null, glbBounds: null, patIdx: PAT_IDX, dep: DEP_PARAM, tilesLoaded: [], tilesMissing: 0 };

function showError(msg) {
  window.__o2w.error = msg;
  const el = $("o2w-error");
  el.textContent = "3D OSM2World indisponível: " + msg;
  el.classList.remove("hidden");
  console.error("[o2w]", msg);
}

async function loadData() {
  const bust = "?v=3";
  const [lines, stops, patterns, shapes] = await Promise.all([
    fetch("data/lines.json" + bust).then((r) => { if (!r.ok) throw new Error("lines.json " + r.status); return r.json(); }),
    fetch("data/stops.json" + bust).then((r) => { if (!r.ok) throw new Error("stops.json " + r.status); return r.json(); }),
    fetch("data/patterns.json" + bust).then((r) => { if (!r.ok) throw new Error("patterns.json " + r.status); return r.json(); }),
    fetch("data/shapes.json" + bust).then((r) => { if (!r.ok) throw new Error("shapes.json " + r.status); return r.json(); }),
  ]);
  LINES = lines; STOPS = stops.stops; PATTERNS = patterns.patterns; SHAPES = shapes.shapes;
}

// --- manifesto de quadrantes: data/tiles.json; sem ele, só o quadrante protótipo ---
let TILES = null; // {version, latTop, lonLeft, dlat, dlon, tiles: {id: {bbox, file, bytes, ...}}}
async function loadTilesManifest() {
  try {
    const r = await fetch("data/tiles.json?v=1");
    if (!r.ok) throw new Error("tiles.json " + r.status);
    TILES = await r.json();
  } catch (e) {
    console.warn("[o2w] manifesto de quadrantes indisponível, usando só o protótipo:", e);
    TILES = { version: 1, latTop: -23.5560, lonLeft: -46.5755, dlat: 0.0075, dlon: 0.0155,
      tiles: { "t_r0_c0": { bbox: [-23.5635, -46.5755, -23.5560, -46.5600],
        file: "data/regente-feijo-o2w.glb", bytes: 3521164, lod: 4 } } };
  }
}
function tileIdFor(lat, lon) {
  const r = Math.floor((TILES.latTop - lat) / TILES.dlat);
  const c = Math.floor((lon - TILES.lonLeft) / TILES.dlon);
  return { id: `t_r${r}_c${c}`, row: r, col: c };
}
function tileCentre(entry) {
  const [minlat, minlon, maxlat, maxlon] = entry.bbox;
  return { lat: (minlat + maxlat) / 2, lon: (minlon + maxlon) / 2 };
}

function makeLabelSprite(text) {
  const c = document.createElement("canvas");
  c.width = 512; c.height = 128;
  const g = c.getContext("2d");
  g.fillStyle = "#DA291C";
  g.beginPath(); g.roundRect(6, 14, 500, 100, 50); g.fill();
  g.fillStyle = "#fff"; g.font = "bold 64px system-ui, sans-serif";
  g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(text, 256, 68);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: true, transparent: true });
  const sp = new THREE.Sprite(mat);
  sp.scale.set(26, 6.5, 1);
  return sp;
}

async function main() {
  await loadData();
  await loadTilesManifest();
  const p = PATTERNS[PAT_IDX];
  const route = LINES.routes[p[1]];
  const routeIdx = p[1];
  // padrões (sentidos) da mesma linha, para desenhar todos os trajetos e ônibus dela
  const routePatIdxs = [];
  PATTERNS.forEach((pp, i) => { if (pp[1] === routeIdx) routePatIdxs.push(i); });
  $("o2w-line").textContent = route[1] + " · " + p[3];
  $("o2w-title").textContent = "3D · " + route[1];

  // escolhe o ônibus seguido: ?dep=, ou o primeiro ativo do padrão
  let follow = null;
  if (DEP_PARAM != null) follow = { patIdx: PAT_IDX, dep: DEP_PARAM };
  else {
    const act = activeBusesForPattern(PAT_IDX, nowSec(), WEEKDAY);
    if (act.length) follow = act[0];
  }
  if (!follow) {
    for (const pi of routePatIdxs) {
      if (pi === PAT_IDX) continue;
      const alt = activeBusesForPattern(pi, nowSec(), WEEKDAY);
      if (alt.length) { follow = alt[0]; break; }
    }
    if (!follow) showError("nenhum ônibus " + route[1] + " ativo neste horário (" + fmtClock(nowSec()) + ", dia " + dateParam + "). Abra com ?t=14:32:39 para o cenário de teste.");
  }
  window.__o2w.dep = follow ? follow.dep : null;

  // --- cena Three.js ---
  const container = $("scene");
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xbfd9e8);
  scene.fog = new THREE.Fog(0xbfd9e8, 700, 2400);
  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.5, 8000);
  camera.position.set(0, 120, 180);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI / 2 - 0.03;
  controls.minDistance = 8;
  controls.maxDistance = 900;

  scene.add(new THREE.HemisphereLight(0xdfefff, 0x8a7f6a, 1.15));
  const sun = new THREE.DirectionalLight(0xfff2dd, 1.6);
  sun.position.set(300, 500, -200);
  scene.add(sun);

  // chão de segurança abaixo dos modelos (os GLBs já trazem ruas e calçadas)
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(14000, 14000),
    new THREE.MeshLambertMaterial({ color: 0x9aa584 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.25;
  scene.add(ground);

  // --- quadrantes OSM2World: carrega os 3x3 ao redor do ônibus, descarrega os distantes ---
  const draco = new DRACOLoader();
  draco.setDecoderPath("https://unpkg.com/three@0.160.0/examples/jsm/libs/draco/gltf/");
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);
  const loadedTiles = new Map(); // id -> {group, entry}
  const loadingTiles = new Set();
  let tilesMissing = 0;
  let lastTileKey = "";
  function disposeGroup(group) {
    group.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) { if (m.map) m.map.dispose(); m.dispose(); }
      }
    });
  }
  function updateTilesHud() {
    window.__o2w.tilesLoaded = [...loadedTiles.keys()].sort();
    window.__o2w.tilesMissing = tilesMissing;
    const meta = $("o2w-meta");
    const total = Object.keys(TILES.tiles).length;
    let txt = loadedTiles.size + " quadrante(s) 3D carregado(s) de " + total + " gerados · <span id=\"o2w-clock\">" + $("o2w-clock").textContent + "</span>";
    if (tilesMissing > 0) txt += " · " + tilesMissing + " quadrante(s) desta área ainda sem modelo 3D";
    meta.innerHTML = txt;
  }
  async function loadTile(id) {
    const entry = TILES.tiles[id];
    if (!entry || loadedTiles.has(id) || loadingTiles.has(id)) return;
    loadingTiles.add(id);
    try {
      const glb = await loader.loadAsync(entry.file + "?v=1");
      const centre = tileCentre(entry);
      const off = toLocal(centre.lat, centre.lon);
      glb.scene.position.set(off.x, 0, off.z);
      scene.add(glb.scene);
      loadedTiles.set(id, { group: glb.scene, entry });
      const bb = new THREE.Box3().setFromObject(glb.scene);
      window.__o2w.glbBounds = window.__o2w.glbBounds || { min: bb.min.toArray(), max: bb.max.toArray() };
      const cur = window.__o2w.glbBounds;
      for (let i = 0; i < 3; i++) {
        cur.min[i] = Math.min(cur.min[i], bb.min.toArray()[i]);
        cur.max[i] = Math.max(cur.max[i], bb.max.toArray()[i]);
      }
    } catch (e) {
      console.warn("[o2w] quadrante " + id + " não carregou:", e);
    } finally {
      loadingTiles.delete(id);
      updateTilesHud();
    }
  }
  function ensureTilesAround(lat, lon) {
    const { row, col } = tileIdFor(lat, lon);
    const key = row + "," + col;
    if (key === lastTileKey) return;
    lastTileKey = key;
    const wanted = new Set();
    tilesMissing = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const id = `t_r${row + dr}_c${col + dc}`;
        wanted.add(id);
        if (!TILES.tiles[id]) { tilesMissing++; continue; }
        loadTile(id);
      }
    }
    for (const [id, t] of [...loadedTiles]) {
      if (!wanted.has(id)) { scene.remove(t.group); disposeGroup(t.group); loadedTiles.delete(id); }
    }
    updateTilesHud();
  }

  // --- trajetos da linha (shapes GTFS projetados) ---
  function shapeLine(shapeIdx, color) {
    const g = shapeGeom(shapeIdx);
    const pts = g.pts.map(([lat, lon]) => { const l = toLocal(lat, lon); return new THREE.Vector3(l.x, 0.9, l.z); });
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    return new THREE.Line(geo, new THREE.LineBasicMaterial({ color }));
  }
  for (const pi of routePatIdxs) {
    scene.add(shapeLine(PATTERNS[pi][7], pi === (follow ? follow.patIdx : PAT_IDX) ? 0xda291c : 0x8a8a8a));
  }

  // paradas do padrão seguido
  const stopGeo = new THREE.SphereGeometry(1.4, 10, 8);
  const stopMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  for (const [sIdx] of PATTERNS[follow ? follow.patIdx : PAT_IDX][5]) {
    const s = STOPS[sIdx], l = toLocal(s[1], s[2]);
    const m = new THREE.Mesh(stopGeo, stopMat);
    m.position.set(l.x, 1.2, l.z);
    scene.add(m);
  }

  // --- ônibus ---
  const busGeo = new THREE.BoxGeometry(12, 3, 2.6);
  const busMatFollow = new THREE.MeshLambertMaterial({ color: 0xda291c });
  const busMatOther = new THREE.MeshLambertMaterial({ color: 0x37474f });
  const label = makeLabelSprite(route[1]);
  const busMeshes = new Map(); // "patIdx:dep" -> mesh
  function busMeshFor(key, isFollow) {
    if (!busMeshes.has(key)) {
      const mesh = new THREE.Mesh(busGeo, isFollow ? busMatFollow : busMatOther);
      mesh.position.y = 1.6;
      scene.add(mesh);
      busMeshes.set(key, mesh);
      if (isFollow) { mesh.add(label); label.position.set(0, 6.5, 0); }
    }
    return busMeshes.get(key);
  }

  let following = true;
  const followBtn = $("o2w-follow");
  controls.addEventListener("start", () => {
    if (following) { following = false; followBtn.classList.remove("hidden"); }
  });
  followBtn.onclick = () => { following = true; followBtn.classList.add("hidden"); };
  $("o2w-top").onclick = () => {
    following = false; followBtn.classList.remove("hidden");
    const st = busState(follow.patIdx, follow.dep, nowSec());
    const l = toLocal(st.lat, st.lon);
    camera.position.set(l.x, 300, l.z + 0.5);
    controls.target.set(l.x, 0, l.z);
  };
  $("o2w-back").onclick = () => { location.href = "index.html?v=3"; };
  $("o2w-classic").onclick = () => {
    location.href = "index.html?3d=" + follow.patIdx + "," + follow.dep;
  };

  function dirFromHeading(hDeg) {
    const h = (hDeg * Math.PI) / 180;
    return new THREE.Vector3(Math.sin(h), 0, -Math.cos(h)); // x leste, z sul
  }

  // quadrantes iniciais ao redor do ônibus seguido
  if (follow) {
    const st0 = busState(follow.patIdx, follow.dep, nowSec());
    ensureTilesAround(st0.lat, st0.lon);
  }

  function tick() {
    const now = nowSec();
    // ônibus ativos de todos os sentidos da linha
    const seen = new Set();
    for (const pi of routePatIdxs) {
      for (const b of activeBusesForPattern(pi, now, WEEKDAY)) {
        const key = pi + ":" + b.dep;
        seen.add(key);
        const st = busState(pi, b.dep, now);
        if (st.done) continue;
        const l = toLocal(st.lat, st.lon);
        const mesh = busMeshFor(key, follow && b.patIdx === follow.patIdx && b.dep === follow.dep);
        mesh.position.set(l.x, 1.6, l.z);
        mesh.rotation.y = ((90 - st.heading) * Math.PI) / 180;
        mesh.visible = true;
      }
    }
    for (const [key, mesh] of busMeshes) if (!seen.has(key)) mesh.visible = false;

    if (follow) {
      const st = busState(follow.patIdx, follow.dep, now);
      const l = toLocal(st.lat, st.lon);
      window.__o2w.bus = { lat: st.lat, lon: st.lon, x: l.x, z: l.z, heading: st.heading, nextStop: STOPS[st.nextStopIdx][0], etaSec: st.etaSec };
      $("o2w-next").textContent = STOPS[st.nextStopIdx][0];
      $("o2w-eta").textContent = "chega em " + fmtEta(st.etaSec);
      ensureTilesAround(st.lat, st.lon);
      if (following) {
        const dir = dirFromHeading(st.heading);
        const targetPos = new THREE.Vector3(l.x, 0, l.z);
        const camPos = targetPos.clone().addScaledVector(dir, -62).add(new THREE.Vector3(0, 42, 0));
        camera.position.lerp(camPos, 0.06);
        controls.target.lerp(targetPos.clone().addScaledVector(dir, 12).setY(2), 0.1);
      }
    }
    // o relógio do HUD vive dentro do #o2w-meta, reescrito por updateTilesHud(); mantém-o aqui
    const clockEl = $("o2w-clock");
    if (clockEl) clockEl.textContent = fmtClock(now) + (tParam ? " (cenário " + dateParam + ")" : "");
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(tick);
  }

  addEventListener("resize", () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  $("loading").remove();
  window.__o2w.ready = true;
  tick();
}

main().catch((e) => {
  console.error(e);
  if (!window.__o2w.error) showError("falha ao iniciar o 3D: " + (e?.message || e));
  const l = $("loading"); if (l) l.remove();
});
