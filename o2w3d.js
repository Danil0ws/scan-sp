/* Scan SP — protótipo 3D OSM2World (quadrante Av. Regente Feijó).
 *
 * O que é: a cidade deste quadrante foi gerada pelo OSM2World 0.4.0
 * (CLI Java, dados reais do OpenStreetMap via api.openstreetmap.org,
 * bbox -23.5635,-46.5755,-23.5560,-46.5600) e otimizada com
 * gltf-transform (Draco + texturas 512px): 63 MB -> 3,5 MB.
 *
 * Alinhamento (verificado numericamente, não assumido):
 * o GLB sai em metros, origem no CENTRO do <bounds> do arquivo .osm
 * (lat0=-23.55975, lon0=-46.56775), x para leste, y para cima,
 * z para o sul; escala R=6378137 m. Conferido com prédios de
 * calibração e com o prédio de 93,81 m do OSM: erro de ~2 m.
 * O ônibus usa a MESMA projeção sobre o shape GTFS da linha, por
 * isso ele anda em cima da rua do modelo 3D.
 *
 * O modo 3D MapLibre continua existindo e é o padrão; isto aqui é
 * um protótipo separado, sem tocar nele.
 */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

// --- projeção local (metros), origem no centro do bbox OSM ---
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

window.__o2w = { ready: false, error: null, bus: null, glbBounds: null, patIdx: PAT_IDX, dep: DEP_PARAM };

function showError(msg) {
  window.__o2w.error = msg;
  const el = $("o2w-error");
  el.textContent = "Protótipo indisponível: " + msg;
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
  const p = PATTERNS[PAT_IDX];
  const route = LINES.routes[p[1]];
  $("o2w-line").textContent = route[1] + " · " + p[3];

  // escolhe o ônibus seguido: ?dep=, ou o primeiro ativo do padrão
  let follow = null;
  if (DEP_PARAM != null) follow = { patIdx: PAT_IDX, dep: DEP_PARAM };
  else {
    const act = activeBusesForPattern(PAT_IDX, nowSec(), WEEKDAY);
    if (act.length) follow = act[0];
  }
  if (!follow) {
    // sem ônibus ativo neste padrão agora: usa o primeiro da volta (267) ou avisa
    const alt = activeBusesForPattern(267, nowSec(), WEEKDAY);
    if (alt.length) { follow = alt[0]; }
    else { showError("nenhum ônibus 2100-10 ativo neste horário (" + fmtClock(nowSec()) + ", dia " + dateParam + "). Abra com ?t=14:32:39 para o cenário de teste."); }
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
  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.5, 5000);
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

  // chão de segurança abaixo do modelo (o GLB já traz ruas e calçadas)
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(4000, 4000),
    new THREE.MeshLambertMaterial({ color: 0x9aa584 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.25;
  scene.add(ground);

  // --- GLB OSM2World ---
  const draco = new DRACOLoader();
  draco.setDecoderPath("https://unpkg.com/three@0.160.0/examples/jsm/libs/draco/gltf/");
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);
  let glb;
  try {
    glb = await loader.loadAsync("data/regente-feijo-o2w.glb?v=1");
  } catch (e) {
    showError("não consegui carregar o modelo 3D (data/regente-feijo-o2w.glb): " + (e?.message || e));
    throw e;
  }
  scene.add(glb.scene);
  const bb = new THREE.Box3().setFromObject(glb.scene);
  window.__o2w.glbBounds = { min: bb.min.toArray(), max: bb.max.toArray() };
  console.log("[o2w] GLB bounds", window.__o2w.glbBounds);

  // --- trajeto da linha (shape GTFS projetado) ---
  function shapeLine(shapeIdx, color) {
    const g = shapeGeom(shapeIdx);
    const pts = g.pts.map(([lat, lon]) => { const l = toLocal(lat, lon); return new THREE.Vector3(l.x, 0.9, l.z); });
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    return new THREE.Line(geo, new THREE.LineBasicMaterial({ color }));
  }
  scene.add(shapeLine(266, 0xda291c)); // ida, Pça. da Sé
  scene.add(shapeLine(267, 0x8a8a8a)); // volta, Term. Vl. Carrão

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

  function dirFromHeading(hDeg) {
    const h = (hDeg * Math.PI) / 180;
    return new THREE.Vector3(Math.sin(h), 0, -Math.cos(h)); // x leste, z sul
  }

  function tick() {
    const now = nowSec();
    // ônibus ativos dos dois sentidos da 2100-10
    const seen = new Set();
    for (const pi of [266, 267]) {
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
      $("o2w-clock").textContent = fmtClock(now) + (tParam ? " (cenário " + dateParam + ")" : "");
      if (following) {
        const dir = dirFromHeading(st.heading);
        const targetPos = new THREE.Vector3(l.x, 0, l.z);
        const camPos = targetPos.clone().addScaledVector(dir, -62).add(new THREE.Vector3(0, 42, 0));
        camera.position.lerp(camPos, 0.06);
        controls.target.lerp(targetPos.clone().addScaledVector(dir, 12).setY(2), 0.1);
      }
    }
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
  if (!window.__o2w.error) showError("falha ao iniciar o protótipo: " + (e?.message || e));
  const l = $("loading"); if (l) l.remove();
});
