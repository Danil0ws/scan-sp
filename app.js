/* Scan SP — static version.
 * Buses estimated from SPTrans GTFS timetables (frequencies + stop_times).
 * No server, no token, no real-time GPS. Every position is "estimado".
 */
"use strict";

const CFG = window.SCAN_SP_CONFIG || {};
const DATA = CFG.DATA_BASE || "data/";
const SP_CENTER = [-23.5505, -46.6333]; // Sé, São Paulo
const $ = (id) => document.getElementById(id);

let LINES = null;      // {services, routes}
let STOPS = null;      // [[name, lat, lon], ...]
let PATTERNS = null;   // [tripId, routeIdx, serviceIdx, headsign, dir, [[stopIdx, off, shapeDistM]], [[start,end,hw]], shapeIdx]
let SHAPES = null;     // [[shapeId, [[lat, lon], ...]], ...]
let shapeCumCache = new Map(); // shapeIdx -> {pts, cum, total}
let routePatterns = new Map();   // routeIdx -> [patternIdx]
let stopRoutes = new Map();      // stopIdx -> Set(routeIdx)
let pinnedRoutes = new Set();    // routes added by search: exempt from the
                                 // viewport filter until the user pans/zooms
let programmaticMove = false;    // next moveend comes from our own fit/setView

let map = null;
let selectedRoutes = new Set();  // routeIdx
let busMarkers = new Map();      // key "patIdx:dep" -> {marker, patIdx, dep}
let routeLayers = new Map();     // routeIdx -> L.LayerGroup
let followed = null;             // {patIdx, dep}
let detailBus = null;            // {patIdx, dep} shown in the sheet
let userPos = null;
let clockOffsetSec = 0;          // seconds added to real clock (correction)

const WEEKDAY = (new Date().getDay() + 6) % 7; // Mon=0..Sun=6

function nowSec() {
  const d = new Date(Date.now() + clockOffsetSec * 1000);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}
function fmtClock(sec) {
  sec = ((sec % 86400) + 86400) % 86400;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}
function fmtEta(sec) {
  if (sec < 0) sec = 0;
  if (sec < 60) return sec + "s";
  const m = Math.round(sec / 60);
  return m + " min";
}
function haversineKm(aLat, aLon, bLat, bLon) {
  const R = 6371, dLa = (bLat - aLat) * Math.PI / 180, dLo = (bLon - aLon) * Math.PI / 180;
  const la1 = aLat * Math.PI / 180, la2 = bLat * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearingDeg(aLat, aLon, bLat, bLon) {
  const dLo = (bLon - aLon) * Math.PI / 180;
  const la1 = aLat * Math.PI / 180, la2 = bLat * Math.PI / 180;
  const y = Math.sin(dLo) * Math.cos(la2);
  const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLo);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/* ---------- data loading ---------- */
const CACHE_BUST = "?v=3"; // bump on every release: browsers and CDNs
// cache app.js/data aggressively, and the user's 2D screenshot of the
// old chord version proved a stale copy can keep showing for hours.
async function loadData() {
  const [lines, stops, patterns, shapes] = await Promise.all([
    fetch(DATA + "lines.json" + CACHE_BUST).then((r) => { if (!r.ok) throw new Error("lines.json " + r.status); return r.json(); }),
    fetch(DATA + "stops.json" + CACHE_BUST).then((r) => { if (!r.ok) throw new Error("stops.json " + r.status); return r.json(); }),
    fetch(DATA + "patterns.json" + CACHE_BUST).then((r) => { if (!r.ok) throw new Error("patterns.json " + r.status); return r.json(); }),
    fetch(DATA + "shapes.json" + CACHE_BUST).then((r) => { if (!r.ok) throw new Error("shapes.json " + r.status); return r.json(); }),
  ]);
  LINES = lines; STOPS = stops.stops; PATTERNS = patterns.patterns; SHAPES = shapes.shapes;
  shapeCumCache.clear();
  routePatterns.clear(); stopRoutes.clear();
  PATTERNS.forEach((p, i) => {
    if (!routePatterns.has(p[1])) routePatterns.set(p[1], []);
    routePatterns.get(p[1]).push(i);
    for (const [s] of p[5]) {
      if (!stopRoutes.has(s)) stopRoutes.set(s, new Set());
      stopRoutes.get(s).add(p[1]);
    }
  });
}

/* ---------- real shapes ----------
 * Every pattern carries the real SPTrans shape (simplified with
 * Douglas-Peucker, 10 m tolerance) and each stop carries its distance
 * in metres along that shape. A bus is positioned by walking ALONG
 * the shape between its neighbouring stops, never on a straight
 * stop-to-stop chord — the old code interpolated straight between
 * stops and the buses visibly cut across blocks.
 */
function shapeGeom(shapeIdx) {
  let g = shapeCumCache.get(shapeIdx);
  if (g) return g;
  const pts = SHAPES[shapeIdx][1];
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + haversineKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) * 1000);
  }
  g = { pts, cum, total: cum[cum.length - 1] };
  shapeCumCache.set(shapeIdx, g);
  return g;
}

function pointAlongShape(shapeIdx, distM) {
  const g = shapeGeom(shapeIdx);
  const d = Math.max(0, Math.min(g.total, distM));
  let lo = 0, hi = g.cum.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (g.cum[mid] <= d) lo = mid; else hi = mid;
  }
  const segLen = g.cum[lo + 1] - g.cum[lo];
  const f = segLen <= 0 ? 0 : (d - g.cum[lo]) / segLen;
  const a = g.pts[lo], b = g.pts[lo + 1] || a;
  return {
    lat: a[0] + (b[0] - a[0]) * f,
    lon: a[1] + (b[1] - a[1]) * f,
    heading: bearingDeg(a[0], a[1], b[0], b[1]),
  };
}

/* ---------- timetable engine ----------
 * Departures are generated from frequencies.txt headway windows:
 * dep starts at window start, steps by headway, and is active while
 * now is inside [dep, dep + trip duration]. Stop times of a departure
 * are the pattern's reference times shifted by (dep - reference start).
 */
function serviceActive(serviceIdx) {
  const svc = LINES.services[serviceIdx]; // [id, [mon..sun]]
  return svc && svc[1][WEEKDAY] === 1;
}

function activeBusesForPattern(patIdx, now) {
  const p = PATTERNS[patIdx];
  if (!serviceActive(p[2])) return [];
  const seq = p[5], dur = seq[seq.length - 1][1];
  const out = [];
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

function busState(patIdx, dep, now) {
  const p = PATTERNS[patIdx], seq = p[5];
  const t = now - dep; // seconds since departure
  let i = 0;
  while (i < seq.length - 2 && seq[i + 1][1] <= t) i++;
  const a = seq[i], b = seq[i + 1];
  const span = b[1] - a[1];
  const f = span <= 0 ? 0 : Math.min(1, Math.max(0, (t - a[1]) / span));
  // Position ALONG THE REAL SHAPE between the two stops: each stop
  // knows its distance (m) along the shape, so the bus walks the
  // street, following every curve, instead of cutting a straight chord.
  let lat, lon, heading;
  if (typeof a[2] === "number" && typeof b[2] === "number" && p[7] != null && SHAPES) {
    const pos = pointAlongShape(p[7], a[2] + (b[2] - a[2]) * f);
    lat = pos.lat; lon = pos.lon; heading = pos.heading;
  } else {
    // Fallback (no shape data): straight interpolation, as before.
    const sa = STOPS[a[0]], sb = STOPS[b[0]];
    lat = sa[1] + (sb[1] - sa[1]) * f;
    lon = sa[2] + (sb[2] - sa[2]) * f;
    heading = bearingDeg(sa[1], sa[2], sb[1], sb[2]);
  }
  return {
    patIdx, dep,
    lat, lon,
    heading,
    segIdx: i,
    nextStopIdx: b[0],
    nextStopOff: b[1],
    etaSec: dep + b[1] - now,
    stopsLeft: seq.length - 1 - i,
    done: t >= seq[seq.length - 1][1],
  };
}

function routeLabel(routeIdx) {
  const r = LINES.routes[routeIdx];
  return r[1];
}
function routeColor(routeIdx) {
  const r = LINES.routes[routeIdx];
  return "#" + (r[3] || "1976D2");
}

/* ---------- 2D map (Leaflet + Esri) ----------
 * The old app used the OSM tile server directly and got HTTP 403
 * "Access blocked" for violating the OSM tile usage policy. The first
 * fix (CARTO raster basemaps) also failed: CARTO now answers every
 * raster tile with a 200 + an "API KEY REQUIRED" watermark image.
 * CARTO *vector* tiles still work without a key (verified 2026-12-09),
 * so the 3D mode keeps CARTO vector styles. For 2D raster we use the
 * Esri World Street Map (no key, free with attribution).
 */
function initMap() {
  map = L.map("map", { zoomControl: false }).setView(SP_CENTER, 12);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 20,
    attribution: "Esri, HERE, Garmin, &copy; OpenStreetMap contributors, and the GIS user community",
  }).addTo(map);
  map.on("click", (e) => {
    // Ignore clicks that started on a bus/stop marker (their own
    // handlers deal with them); a plain map click closes the sheet.
    const t = e.originalEvent && e.originalEvent.target;
    if (t && t.closest && t.closest(".bus-marker,.stop-marker")) return;
    hideSheet();
  });
  // Viewport filter: when the user pans/zooms, only buses on the
  // paths in view stay on the map (refreshBuses re-runs, debounced).
  // A route added by search is pinned and exempt until the user's
  // next pan/zoom, so a searched line never vanishes on arrival.
  let moveTimer = null;
  map.on("moveend", () => {
    if (programmaticMove) { programmaticMove = false; return; }
    if (pinnedRoutes.size) { pinnedRoutes.clear(); }
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(refreshBuses, 200);
  });
}

function programmaticView(fn) {
  // Our own fitBounds/setView also fire moveend; don't unpin for those.
  programmaticMove = true;
  fn();
}

function routePolyline(routeIdx) {
  // One polyline per direction pattern, along the REAL shape
  // (simplified SPTrans shape), not through the stops.
  const lines = [];
  for (const patIdx of (routePatterns.get(routeIdx) || [])) {
    const p = PATTERNS[patIdx];
    const pts = (p[7] != null && SHAPES)
      ? SHAPES[p[7]][1]
      : p[5].map(([s]) => [STOPS[s][1], STOPS[s][2]]);
    lines.push(L.polyline(pts, { color: routeColor(routeIdx), weight: 4, opacity: 0.75 }));
  }
  return lines;
}

function addRoute(routeIdx, opts) {
  if (selectedRoutes.has(routeIdx)) return;
  selectedRoutes.add(routeIdx);
  if (opts && opts.pinned) pinnedRoutes.add(routeIdx);
  const group = L.layerGroup();
  for (const pl of routePolyline(routeIdx)) group.addLayer(pl);
  // stop markers for this route's patterns
  const seen = new Set();
  for (const patIdx of (routePatterns.get(routeIdx) || [])) {
    for (const [s] of PATTERNS[patIdx][5]) {
      if (seen.has(s)) continue;
      seen.add(s);
      const m = L.marker([STOPS[s][1], STOPS[s][2]], {
        icon: L.divIcon({ className: "", html: '<div class="stop-marker"></div>', iconSize: [12, 12], iconAnchor: [6, 6] }),
      });
      m.bindTooltip(STOPS[s][0], { direction: "top" });
      group.addLayer(m);
    }
  }
  group.addTo(map);
  routeLayers.set(routeIdx, group);
  renderChips();
  refreshBuses();
}

function removeRoute(routeIdx) {
  selectedRoutes.delete(routeIdx);
  const g = routeLayers.get(routeIdx);
  if (g) { map.removeLayer(g); routeLayers.delete(routeIdx); }
  for (const [key, bm] of [...busMarkers]) {
    if (PATTERNS[bm.patIdx][1] === routeIdx) { map.removeLayer(bm.marker); busMarkers.delete(key); }
  }
  if (followed && PATTERNS[followed.patIdx][1] === routeIdx) stopFollow();
  renderChips();
}

function renderChips() {
  const el = $("chips");
  el.innerHTML = "";
  for (const r of selectedRoutes) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.style.borderLeft = "4px solid " + routeColor(r);
    chip.textContent = routeLabel(r);
    const x = document.createElement("button");
    x.type = "button"; x.textContent = "✕"; x.setAttribute("aria-label", "Remover linha " + routeLabel(r));
    x.onclick = () => removeRoute(r);
    chip.appendChild(x);
    el.appendChild(chip);
  }
}

function busKey(patIdx, dep) { return patIdx + ":" + dep; }

function refreshBuses() {
  if (!map || !PATTERNS) return;
  const now = nowSec();
  // Viewport filter: only buses on the paths inside the current map
  // bounds are rendered, so focusing on one place shows only the
  // buses moving there. A route pinned by search is exempt until the
  // user pans/zooms. Selected routes are never dropped entirely by
  // this filter — the map is fitted to a searched line on arrival.
  const bounds = map.getBounds().pad(0.1);
  const wanted = new Map(); // key -> {patIdx, dep, state}
  let totalActive = 0;
  for (const r of selectedRoutes) {
    const pinned = pinnedRoutes.has(r);
    for (const patIdx of (routePatterns.get(r) || [])) {
      for (const b of activeBusesForPattern(patIdx, now)) {
        const st = busState(b.patIdx, b.dep, now);
        if (st.done) continue;
        totalActive++;
        if (!pinned && !bounds.contains([st.lat, st.lon])) continue;
        wanted.set(busKey(b.patIdx, b.dep), st);
      }
    }
  }
  updateVisibleCount(wanted.size, totalActive);
  // remove stale markers
  for (const [key, bm] of [...busMarkers]) {
    if (!wanted.has(key)) { map.removeLayer(bm.marker); busMarkers.delete(key); }
  }
  // add / move markers
  for (const [key, st] of wanted) {
    const r = PATTERNS[st.patIdx][1];
    const label = routeLabel(r);
    const isFollowed = followed && followed.patIdx === st.patIdx && followed.dep === st.dep;
    const html = '<div class="bus-marker' + (isFollowed ? " followed" : "") + '" style="background:' + routeColor(r) + '">' + label + "</div>";
    const bm = busMarkers.get(key);
    if (bm) {
      bm.marker.setLatLng([st.lat, st.lon]);
      bm.marker.setIcon(L.divIcon({ className: "", html, iconSize: [40, 30], iconAnchor: [20, 15] }));
    } else {
      const marker = L.marker([st.lat, st.lon], {
        icon: L.divIcon({ className: "", html, iconSize: [40, 30], iconAnchor: [20, 15] }),
        keyboard: false,
      });
      marker.on("click", (e) => {
        // Stop the click reaching the map, or the map's own click
        // handler would hide the sheet we are about to open.
        if (e.originalEvent) e.originalEvent.stopPropagation();
        showBusDetail(st.patIdx, st.dep);
      });
      marker.addTo(map);
      busMarkers.set(key, { marker, patIdx: st.patIdx, dep: st.dep });
    }
  }
  if (followed) updateFollowPanel();
  if (detailBus) updateSheet();
}

function updateVisibleCount(visible, total) {
  const el = $("visible-count");
  if (!selectedRoutes.size) { el.classList.add("hidden"); return; }
  el.classList.remove("hidden");
  el.textContent = visible === total
    ? visible + (visible === 1 ? " ônibus visível nesta área" : " ônibus visíveis nesta área")
    : visible + (visible === 1 ? " ônibus visível nesta área" : " ônibus visíveis nesta área") +
      " · " + total + " ativos";
}

/* ---------- bus detail sheet ---------- */
function upcomingStops(patIdx, segIdx, count) {
  const seq = PATTERNS[patIdx][5];
  return seq.slice(segIdx + 1, segIdx + 1 + count).map(([s, off]) => ({ stopIdx: s, off }));
}

function showBusDetail(patIdx, dep) {
  detailBus = { patIdx, dep };
  updateSheet();
  $("sheet").classList.remove("hidden");
}
function hideSheet() {
  detailBus = null;
  $("sheet").classList.add("hidden");
}
function updateSheet() {
  if (!detailBus) return;
  const now = nowSec();
  const st = busState(detailBus.patIdx, detailBus.dep, now);
  const p = PATTERNS[detailBus.patIdx];
  const r = LINES.routes[p[1]];
  if (st.done) { hideSheet(); return; }
  const next = STOPS[st.nextStopIdx];
  const upcoming = upcomingStops(detailBus.patIdx, st.segIdx, 5);
  $("sheet-body").innerHTML =
    "<h2>" + r[1] + " · " + p[3] + "</h2>" +
    '<p class="sub">' + r[2] + " · sentido " + (p[4] === 0 ? "ida" : "volta") +
    ' · <span class="tag-est">estimado</span></p>' +
    '<p class="next">Próxima parada: <b>' + next[0] + "</b> · chega em " + fmtEta(st.etaSec) + "</p>" +
    "<ol>" + upcoming.map((u) => {
      const s = STOPS[u.stopIdx];
      return "<li>" + s[0] + ' <span class="eta">· ' + fmtClock(detailBus.dep + u.off) + "</span></li>";
    }).join("") + "</ol>" +
    '<div class="actions">' +
    '<button type="button" id="sheet-board">🚌 Embarcar</button>' +
    '<button type="button" id="sheet-3d" class="secondary">🧭 Ver em 3D</button>' +
    "</div>";
  $("sheet-board").onclick = () => { startFollow(detailBus.patIdx, detailBus.dep); };
  // 3D padrão = OSM2World (3d-osm2world.html); o 3D clássico (MapLibre) fica no painel Embarcar.
  $("sheet-3d").onclick = () => { location.href = "3d-osm2world.html?pat=" + detailBus.patIdx + "&dep=" + detailBus.dep; };
}

/* ---------- Embarcar (follow mode) ---------- */
function startFollow(patIdx, dep) {
  followed = { patIdx, dep };
  hideSheet();
  $("follow").classList.remove("hidden");
  const p = PATTERNS[patIdx], r = LINES.routes[p[1]];
  $("follow-line").textContent = r[1] + " · " + p[3];
  $("follow-dest").textContent = r[2];
  refreshBuses();
  const st = busState(patIdx, dep, nowSec());
  programmaticView(() => map.setView([st.lat, st.lon], Math.max(map.getZoom(), 16)));
}
function stopFollow() {
  followed = null;
  $("follow").classList.add("hidden");
  $("follow-alert").classList.add("hidden");
  refreshBuses();
}
function updateFollowPanel() {
  if (!followed) return;
  const now = nowSec();
  const st = busState(followed.patIdx, followed.dep, now);
  const p = PATTERNS[followed.patIdx];
  if (st.done) {
    $("follow-alert").textContent = "🛬 Fim da linha — desça agora.";
    $("follow-alert").className = "follow-alert now";
    $("follow-alert").classList.remove("hidden");
    return;
  }
  const next = STOPS[st.nextStopIdx];
  $("follow-next-name").textContent = next[0];
  $("follow-next-eta").textContent = "chega em " + fmtEta(st.etaSec);
  const alert = $("follow-alert");
  if (st.stopsLeft === 0) {
    alert.textContent = "🛬 Desça agora — esta é a sua parada.";
    alert.className = "follow-alert now";
    alert.classList.remove("hidden");
  } else if (st.stopsLeft <= 2) {
    alert.textContent = "⚠️ Prepare-se para descer — faltam " + st.stopsLeft + (st.stopsLeft === 1 ? " parada." : " paradas.");
    alert.className = "follow-alert warn";
    alert.classList.remove("hidden");
  } else {
    alert.classList.add("hidden");
  }
  const seq = p[5];
  const items = seq.slice(st.segIdx + 1, st.segIdx + 6).map(([s, off]) => {
    const name = STOPS[s][0];
    const eta = followed.dep + off - now;
    return "<li>" + name + " · " + fmtEta(eta) + "</li>";
  }).join("");
  $("follow-stops").innerHTML = items;
  // keep the followed bus in view while following
  if (!$("map3d-wrap").classList.contains("hidden")) return;
  map.panTo([st.lat, st.lon], { animate: true });
}

/* ---------- search + near me ---------- */
function setupSearch() {
  const input = $("search"), box = $("results");
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    if (q.length < 2) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    const hits = [];
    for (let i = 0; i < LINES.routes.length && hits.length < 8; i++) {
      const r = LINES.routes[i];
      if (r[1].toLowerCase().includes(q) || r[2].toLowerCase().includes(q)) hits.push(i);
    }
    if (!hits.length) {
      box.innerHTML = '<button type="button">Nenhuma linha encontrada para "' + input.value + '"</button>';
    } else {
      box.innerHTML = "";
      for (const i of hits) {
        const r = LINES.routes[i];
        const b = document.createElement("button");
        b.type = "button";
        b.innerHTML = '<span class="num">' + r[1] + '</span><span class="nm">' + r[2] + "</span>";
        b.onclick = () => {
          addRoute(i, { pinned: true });
          box.classList.add("hidden"); box.innerHTML = "";
          input.value = "";
          programmaticView(() => map.fitBounds(routePolyline(i)[0].getBounds().pad(0.2)));
        };
        box.appendChild(b);
      }
    }
    box.classList.remove("hidden");
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { box.classList.add("hidden"); } });
  document.addEventListener("click", (e) => {
    if (!box.contains(e.target) && e.target !== input) box.classList.add("hidden");
  });
}

function setupNearMe() {
  $("nearme").onclick = () => {
    if (!navigator.geolocation) { alert("Seu navegador não permite localização."); return; }
    $("nearme").textContent = "Buscando…";
    navigator.geolocation.getCurrentPosition((pos) => {
      $("nearme").textContent = "📍 Perto de mim";
      userPos = [pos.coords.latitude, pos.coords.longitude];
      map.setView(userPos, 15);
      L.circleMarker(userPos, { radius: 8, color: "#0e7490", fillColor: "#22d3ee", fillOpacity: 0.9 }).addTo(map)
        .bindTooltip("Você está aqui").openTooltip();
      // nearest stops within 900 m
      const near = [];
      for (let i = 0; i < STOPS.length; i++) {
        const d = haversineKm(userPos[0], userPos[1], STOPS[i][1], STOPS[i][2]);
        if (d <= 0.9) near.push([d, i]);
      }
      near.sort((a, b) => a[0] - b[0]);
      const routesNear = [];
      const seenR = new Set();
      for (const [, s] of near.slice(0, 12)) {
        for (const r of (stopRoutes.get(s) || [])) {
          if (!seenR.has(r)) { seenR.add(r); routesNear.push(r); }
        }
        if (routesNear.length >= 6) break;
      }
      if (!routesNear.length) { alert("Nenhuma linha encontrada a menos de 900 m daqui."); return; }
      routesNear.slice(0, 3).forEach((r) => addRoute(r));
    }, () => {
      $("nearme").textContent = "📍 Perto de mim";
      alert("Não consegui sua localização. Verifique a permissão do navegador.");
    }, { timeout: 10000 });
  };
}

/* ---------- 3D clássico (MapLibre GL) — reserva do 3D OSM2World ----------
 * O 3D padrão do app agora é o OSM2World (3d-osm2world.html, cidade gerada
 * com dados reais do OpenStreetMap por quadrantes). Este modo MapLibre
 * continua como reserva: cobre a cidade toda, inclusive onde ainda não
 * há quadrante OSM2World gerado. Abre pelo botão "3D clássico" ou pela
 * URL ?3d=patIdx,dep (usada pelo botão "3D clássico" da página OSM2World).
 *
 * Style: CARTO dark-matter vector style, with an injected
 * fill-extrusion layer for real building heights (source "protomaps",
 * source-layer "buildings", height/min_height). CARTO's own styles
 * only draw flat buildings, so the extrusion layer is added by us.
 * If the CARTO style fails to load, fall back to the OpenFreeMap
 * Liberty style, which already ships a building-3d layer.
 * If MapLibre/WebGL is unavailable at all, show an honest error box
 * with a return to 2D — never a blank screen.
 */
const CARTO_3D_STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";
const OFM_3D_STYLE = "https://tiles.openfreemap.org/styles/liberty";
let map3d = null, map3dFollowing = true, map3dBus = null, map3dMarkers = new Map();
let map3dTriedFallback = false;

function webglAvailable() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch (e) {
    return false;
  }
}

function open3D(patIdx, dep) {
  map3dBus = { patIdx, dep };
  map3dFollowing = true;
  map3dTriedFallback = false;
  $("map3d-wrap").classList.remove("hidden");
  $("map3d-follow").classList.add("hidden");
  $("map3d-error").classList.add("hidden");
  const p = PATTERNS[patIdx], r = LINES.routes[p[1]];
  $("map3d-line").textContent = r[1] + " · " + p[3];
  $("map3d-dest").textContent = r[2];
  if (!window.maplibregl) return show3DError("O MapLibre GL não carregou (rede ou CDN indisponível).");
  // NB: maplibregl.supported() was removed in MapLibre v4 — check WebGL directly.
  if (!webglAvailable()) return show3DError("Seu aparelho/navegador não suporta WebGL, necessário para o 3D.");
  if (map3d) { map3d.remove(); map3d = null; map3dMarkers.clear(); }
  try {
    start3DMap(CARTO_3D_STYLE);
  } catch (e) {
    show3DError("Não consegui abrir o mapa 3D: " + e.message);
  }
}

function start3DMap(styleUrl) {
  const st = busState(map3dBus.patIdx, map3dBus.dep, nowSec());
  map3d = new maplibregl.Map({
    container: "map3d",
    style: styleUrl,
    center: [st.lon, st.lat],
    zoom: 17.5,
    pitch: 60,
    bearing: st.heading,
    attributionControl: true,
  });
  map3d.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");
  let settled = false;
  const failTimer = setTimeout(() => {
    if (!settled) on3DStyleFailed("tempo esgotado ao carregar o estilo do mapa");
  }, 15000);
  map3d.on("load", () => {
    settled = true;
    clearTimeout(failTimer);
    injectBuildings3D();
    refresh3DMarkers();
    follow3DCamera(true);
  });
  map3d.on("error", (e) => {
    if (!settled) on3DStyleFailed(e && e.error ? e.error.message : "erro ao carregar o mapa");
  });
  // A manual gesture pauses the follow (resumable with "Seguir").
  // Listen to DOM pointer/wheel events on the canvas, NOT to MapLibre's
  // dragstart/rotatestart/pitchstart/zoomstart: the follow camera itself
  // moves with easeTo, and easeTo fires those MapLibre events — the
  // follow would pause itself on the first camera update.
  const canvas = map3d.getCanvas();
  canvas.addEventListener("pointerdown", pause3DFollow);
  canvas.addEventListener("wheel", pause3DFollow, { passive: true });
  canvas.addEventListener("touchstart", pause3DFollow, { passive: true });
}

function on3DStyleFailed(reason) {
  if (!map3dTriedFallback) {
    map3dTriedFallback = true;
    try { map3d.remove(); } catch (e) { /* ignore */ }
    map3d = null;
    start3DMap(OFM_3D_STYLE);
    return;
  }
  show3DError("O mapa 3D não carregou (" + reason + "). Volte ao 2D e tente de novo com internet.");
}

function injectBuildings3D() {
  if (!map3d) return;
  try {
    const style = map3d.getStyle();
    const srcId = Object.keys(style.sources || {}).find((id) => style.sources[id].type === "vector");
    if (!srcId) return;
    const src = style.sources[srcId];
    const layerId = (src.tiles && src.tiles[0].includes("openfreemap")) ? "building" : "buildings";
    if (map3d.getLayer("buildings-3d")) return;
    // OpenFreeMap Liberty already has building-3d; only add ours for CARTO/Protomaps.
    if (map3d.getLayer("building-3d")) return;
    map3d.addLayer({
      id: "buildings-3d",
      type: "fill-extrusion",
      source: srcId,
      "source-layer": layerId,
      minzoom: 14,
      paint: {
        "fill-extrusion-color": "#94a3b8",
        "fill-extrusion-height": ["coalesce", ["get", "height"], ["get", "render_height"], 10],
        "fill-extrusion-base": ["coalesce", ["get", "min_height"], ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": 0.75,
      },
    });
  } catch (e) {
    // 3D buildings are a bonus; the map still works flat.
    console.warn("buildings-3d não aplicado:", e);
  }
}

function show3DError(msg) {
  const el = $("map3d-error");
  el.textContent = msg + " Toque em “2D” para voltar ao mapa normal.";
  el.classList.remove("hidden");
}

function pause3DFollow() {
  if (!map3dFollowing) return;
  map3dFollowing = false;
  $("map3d-follow").classList.remove("hidden");
}

function follow3DCamera(jump) {
  if (!map3d || !map3dBus || !map3dFollowing) return;
  const st = busState(map3dBus.patIdx, map3dBus.dep, nowSec());
  if (st.done) { close3D(); return; }
  const opts = { center: [st.lon, st.lat], zoom: 17.5, pitch: 60, bearing: st.heading };
  if (jump) map3d.jumpTo(opts); else map3d.easeTo({ ...opts, duration: 900, easing: (t) => t });
  const p = PATTERNS[map3dBus.patIdx], r = LINES.routes[p[1]];
  $("map3d-line").textContent = r[1] + " · " + p[3];
  $("map3d-dest").textContent = r[2] + " · próx. " + STOPS[st.nextStopIdx][0] + " em " + fmtEta(st.etaSec);
}

function refresh3DMarkers() {
  if (!map3d || !map3dBus) return;
  const now = nowSec();
  const routeIdx = PATTERNS[map3dBus.patIdx][1];
  const wanted = new Map();
  for (const patIdx of (routePatterns.get(routeIdx) || [])) {
    for (const b of activeBusesForPattern(patIdx, now)) {
      const st = busState(b.patIdx, b.dep, now);
      if (!st.done) wanted.set(busKey(b.patIdx, b.dep), st);
    }
  }
  for (const [key, m] of [...map3dMarkers]) {
    if (!wanted.has(key)) { m.remove(); map3dMarkers.delete(key); }
  }
  for (const [key, st] of wanted) {
    const isCurrent = st.patIdx === map3dBus.patIdx && st.dep === map3dBus.dep;
    const existing = map3dMarkers.get(key);
    if (existing) {
      existing.setLngLat([st.lon, st.lat]);
      // Toggle only our own class. NEVER overwrite className here:
      // MapLibre adds the "maplibregl-marker" class to the element in
      // its constructor, and that class carries position:absolute.
      // Overwriting className stripped it, so the marker became a
      // static block div and stretched to the full width of the map
      // (the giant "2100-10" bars across the whole 3D screen).
      existing.getElement().classList.toggle("other", !isCurrent);
    } else {
      const el = document.createElement("div");
      el.className = "map3d-bus" + (isCurrent ? "" : " other");
      el.textContent = routeLabel(routeIdx);
      // Belt and braces: pin the marker geometry inline, so it stays
      // a small fixed-size pill even if the MapLibre CDN stylesheet
      // fails to load on the user's device.
      el.style.position = "absolute";
      el.style.left = "0";
      el.style.top = "0";
      el.style.width = "auto";
      el.style.maxWidth = "120px";
      el.style.flex = "none";
      const marker = new maplibregl.Marker({ element: el }).setLngLat([st.lon, st.lat]).addTo(map3d);
      el.addEventListener("click", () => { switch3DBus(st.patIdx, st.dep); });
      map3dMarkers.set(key, marker);
    }
  }
}

function switch3DBus(patIdx, dep) {
  map3dBus = { patIdx, dep };
  map3dFollowing = true;
  $("map3d-follow").classList.add("hidden");
  follow3DCamera(true);
  refresh3DMarkers();
}

function cycle3DBus(dir) {
  if (!map3dBus) return;
  const now = nowSec();
  const routeIdx = PATTERNS[map3dBus.patIdx][1];
  const buses = [];
  for (const patIdx of (routePatterns.get(routeIdx) || [])) {
    for (const b of activeBusesForPattern(patIdx, now)) {
      const st = busState(b.patIdx, b.dep, now);
      if (!st.done) buses.push(st);
    }
  }
  if (buses.length < 2) return;
  buses.sort((a, b) => a.dep - b.dep || a.patIdx - b.patIdx);
  const idx = buses.findIndex((s) => s.patIdx === map3dBus.patIdx && s.dep === map3dBus.dep);
  const next = buses[(idx + dir + buses.length) % buses.length];
  switch3DBus(next.patIdx, next.dep);
}

function close3D() {
  $("map3d-wrap").classList.add("hidden");
  if (map3d) { try { map3d.remove(); } catch (e) { /* ignore */ } map3d = null; }
  map3dMarkers.clear();
  map3dBus = null;
}

/* ---------- clock, about, init ---------- */
function toggleMaximize() {
  const full = document.body.classList.toggle("map-full");
  $("maximize").textContent = full ? "⛶ Sair da tela cheia" : "⛶ Maximizar";
  $("exit-full").classList.toggle("hidden", !full);
  setTimeout(() => { if (map) map.invalidateSize(); }, 60);
}

function setupChrome() {
  $("sheet-close").onclick = hideSheet;
  $("maximize").onclick = toggleMaximize;
  $("exit-full").onclick = toggleMaximize;
  $("follow-stop").onclick = stopFollow;
  // 3D padrão = OSM2World (cidade gerada com dados reais do OSM, por quadrantes).
  $("follow-3d").onclick = () => { if (followed) location.href = "3d-osm2world.html?pat=" + followed.patIdx + "&dep=" + followed.dep; };
  // 3D clássico (MapLibre + CARTO) continua disponível como reserva: cobre a cidade
  // toda, inclusive onde ainda não há quadrante OSM2World gerado.
  $("follow-o2w").onclick = () => { if (followed) open3D(followed.patIdx, followed.dep); };
  $("follow-correct").onclick = () => {
    // "Estou nesta parada": assume the bus is at the next stop right
    // now, and shift the clock so the estimate matches reality.
    if (!followed) return;
    const now = nowSec();
    const st = busState(followed.patIdx, followed.dep, now);
    clockOffsetSec = (followed.dep + st.nextStopOff) - now;
    refreshBuses();
  };
  $("map3d-close").onclick = close3D;
  $("map3d-prev").onclick = () => cycle3DBus(-1);
  $("map3d-next").onclick = () => cycle3DBus(1);
  $("map3d-follow").onclick = () => {
    map3dFollowing = true;
    $("map3d-follow").classList.add("hidden");
    follow3DCamera(true);
  };
  $("about").onclick = () => $("about-modal").classList.remove("hidden");
  $("about-close").onclick = () => $("about-modal").classList.add("hidden");
  $("about-modal").addEventListener("click", (e) => { if (e.target === $("about-modal")) $("about-modal").classList.add("hidden"); });
  setInterval(() => {
    $("clock").textContent = fmtClock(nowSec());
    refreshBuses();
    if (map3d && map3dBus) { follow3DCamera(false); refresh3DMarkers(); }
  }, 1000);
}

let _inited = false;
async function init() {
  if (_inited) return; // DOMContentLoaded must only boot the app once
  _inited = true;
  if (typeof L === "undefined") {
    // Leaflet comes from a CDN; if it fails (offline, blocked), say so
    // instead of leaving the loading screen stuck forever.
    $("loading-text").textContent = "Não consegui carregar o mapa (biblioteca Leaflet indisponível). Verifique a internet e recarregue a página.";
    console.error("Leaflet (CDN) failed to load");
    return;
  }
  initMap();
  setupSearch();
  setupNearMe();
  setupChrome();
  $("clock").textContent = fmtClock(nowSec());
  try {
    $("loading-text").textContent = "Carregando horários da SPTrans…";
    await loadData();
    $("loading").classList.add("hidden");
    // Default: show well-known lines so the map is not empty.
    // 8000-10 runs 04:00-21:59 Mon-Sat; 1012-10 runs all day, every day.
    for (const short of ["8000-10", "1012-10"]) {
      const idx = LINES.routes.findIndex((r) => r[1] === short);
      if (idx >= 0) addRoute(idx);
    }
    // ?3d=patIdx,dep — volta da página OSM2World para o 3D clássico com o mesmo ônibus.
    const q3d = new URLSearchParams(location.search).get("3d");
    if (q3d) {
      const [pi, dp] = q3d.split(",").map(Number);
      if (Number.isFinite(pi) && Number.isFinite(dp) && PATTERNS[pi]) open3D(pi, dp);
    }
  } catch (e) {
    $("loading-text").textContent = "Não consegui carregar os dados: " + e.message + ". Recarregue a página.";
    console.error(e);
  }
}

document.addEventListener("DOMContentLoaded", init);

// Debug hook for automated tests (and manual debugging): exposes the
// timetable engine read-only. Nothing here changes app behaviour.
window.SCAN_SP_DEBUG = {
  busState, pointAlongShape, activeBusesForPattern,
  getPatterns: () => PATTERNS,
  getShapes: () => SHAPES,
  getStops: () => STOPS,
  getRoutes: () => LINES && LINES.routes,
  getMap: () => map,
};
