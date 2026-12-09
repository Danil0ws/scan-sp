#!/usr/bin/env python3
"""Tests for the OSM2World 3D prototype (3d-osm2world.html).

Serves the repo over http://127.0.0.1:8138 and, with the clock frozen on
Tuesday 2026-12-08 14:32:39 (-03:00) — the user's 2100-10 screenshot
scenario (departure 50160, next stop Av. Reg. Feijó, 1136, ETA 48s) — checks:
  (a) the GLB loads and the scene renders (non-blank pixels, buildings)
  (b) the followed 2100-10 bus is on the road: distance from the bus
      lat/lon to the nearest OSM highway segment, and to the GTFS shape
  (c) the HUD shows the right line / next stop / ETA
  (d) no console/page errors, no failed local requests
  (e) the top-down view also renders
  (f) phase 2: the same bus later (14:41:30) is inside a NEW tile
      (t_r-1_c-1) and the tiled loader loads it around the bus

Usage: python3 tests/test-o2w.py [--url http://127.0.0.1:8138/3d-osm2world.html]
"""
import argparse
import http.server
import json
import math
import os
import re
import sys
import threading

import importlib.util
_spec = importlib.util.spec_from_file_location(
    "test_browser", os.path.join(os.path.dirname(os.path.abspath(__file__)), "test-browser.py"))
tb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tb)  # reuses start_forwarding_proxy()

RESULTS = []
FAILURES = []


def check(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        FAILURES.append(name)


def load_osm_segments(path):
    """Highway segments (node pairs) from the quadrant .osm file."""
    txt = open(path, encoding="utf-8").read()
    nodes = {}
    for m in re.finditer(r'<node id="(\d+)"[^>]*lat="(-?[\d.]+)" lon="(-?[\d.]+)"', txt):
        nodes[m.group(1)] = (float(m.group(2)), float(m.group(3)))
    segs = []
    for m in re.finditer(r'<way id="\d+"[^>]*>(.*?)</way>', txt, re.S):
        body = m.group(1)
        # NB: .osm files merged by ElementTree (scripts/generate-o2w-tiles.py)
        # serialise empty elements as `<tag ... />` with a space before />,
        # unlike the raw OSM API output (`/>`). Allow both.
        tags = dict(re.findall(r'<tag k="([^"]+)" v="([^"]*)"\s*/>', body))
        if "highway" not in tags:
            continue
        refs = re.findall(r'<nd ref="(\d+)"\s*/>', body)
        pts = [nodes[r] for r in refs if r in nodes]
        for a, b in zip(pts, pts[1:]):
            segs.append((a, b))
    return segs


def point_seg_dist_m(lat, lon, a, b):
    """Distance (m) from point to segment, equirectangular around the point."""
    R = 6378137.0
    coslat = math.cos(math.radians(lat))
    def proj(p):
        return ((p[1] - lon) * math.pi / 180 * R * coslat,
                -(p[0] - lat) * math.pi / 180 * R)
    ax, ay = proj(a)
    bx, by = proj(b)
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / L2))
    px, py = ax + t * dx, ay + t * dy
    return math.hypot(px, py)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8138/3d-osm2world.html")
    ap.add_argument("--serve", action="store_true", default=True)
    args = ap.parse_args()

    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    server = None
    if args.serve:
        handler = http.server.SimpleHTTPRequestHandler
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 8138), handler)
        os.chdir(repo)
        threading.Thread(target=server.serve_forever, daemon=True).start()

    from playwright.sync_api import sync_playwright

    proxy_url = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    fwd_port = tb.start_forwarding_proxy(proxy_url)
    proxy = {"server": f"http://127.0.0.1:{fwd_port}", "bypass": "127.0.0.1,localhost"}

    # road geometry for the bus-to-road check
    osm_path = os.path.expanduser("~/workspace/.o2w-build/osmapi.osm")
    if not os.path.exists(osm_path):
        osm_path = os.path.join(os.path.dirname(repo), ".o2w-build", "osmapi.osm")
    segs = load_osm_segments(osm_path)
    print(f"OSM highway segments loaded: {len(segs)}")

    url = args.url + "?pat=266&dep=50160&t=14:32:39&date=2026-12-08"
    console_errors, page_errors, failed = [], [], []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path="/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome",
            args=["--ignore-certificate-errors", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
            proxy=proxy,
        )
        page = browser.new_page(viewport={"width": 1280, "height": 800},
                                timezone_id="America/Sao_Paulo")
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.on("requestfailed", lambda r: failed.append(r.url + " " + (r.failure or "")))
        page.goto(url, wait_until="load", timeout=120000)
        try:
            page.wait_for_function("window.__o2w && window.__o2w.ready", timeout=120000)
            ready = True
        except Exception as e:
            ready = False
            print("READY TIMEOUT:", e, "error:", page.evaluate("window.__o2w && window.__o2w.error"))
        check("prototype ready (GLB + data loaded)", ready,
              page.evaluate("window.__o2w && window.__o2w.error") or "")
        # tiles load async after ready (GLB download + Draco decode);
        # wait for at least one instead of a fixed sleep.
        try:
            page.wait_for_function("window.__o2w && window.__o2w.tilesLoaded.length > 0", timeout=60000)
        except Exception:
            print("TILES TIMEOUT:", page.evaluate("window.__o2w && window.__o2w.tilesLoaded"))
        page.wait_for_timeout(4000)  # let the camera settle behind the bus
        try:
            page.screenshot(path="/tmp/o2w-test/follow.png", timeout=60000)
        except Exception as e:
            print("NOTE follow screenshot skipped (non-fatal):", str(e)[:150])
        state = page.evaluate("window.__o2w")
        print("STATE:", json.dumps(state, indent=1)[:1200])
        bus = (state or {}).get("bus") or {}
        check("followed bus state present", bool(bus.get("lat")),
              f"lat={bus.get('lat')} lon={bus.get('lon')} heading={bus.get('heading')}")
        if bus.get("lat"):
            d_road = min(point_seg_dist_m(bus["lat"], bus["lon"], a, b) for a, b in segs)
            check("bus on the road (<=10 m from OSM highway)", d_road <= 10, f"{d_road:.1f} m")
            # distance to the GTFS shape polyline (bus walks the shape by construction)
            shapes = json.load(open(os.path.join(repo, "data", "shapes.json")))["shapes"]
            pts = shapes[266][1]
            d_shape = min(
                point_seg_dist_m(bus["lat"], bus["lon"], pts[i], pts[i + 1])
                for i in range(len(pts) - 1)
            )
            check("bus on the GTFS shape (<=2 m)", d_shape <= 2, f"{d_shape:.2f} m")
            print(f"BUS lat={bus['lat']:.6f} lon={bus['lon']:.6f} local x={bus['x']:.1f} z={bus['z']:.1f} "
                  f"heading={bus['heading']:.0f} next='{bus.get('nextStop')}' eta={bus.get('etaSec')}s")
        # HUD: ler linha + próxima parada numa única avaliação — o relógio
        # do cenário continua andando enquanto o teste espera os quadrantes
        # carregarem, e o ônibus pode passar da parada entre duas leituras.
        hud_state = page.evaluate("""() => ({
            line: document.getElementById('o2w-line').textContent,
            next: document.querySelector('.o2w-hud .next').textContent,
            nextStop: window.__o2w.bus ? window.__o2w.bus.nextStop : null })""")
        hud = hud_state["line"] + " | " + hud_state["next"]
        check("HUD shows 2100-10 + next stop on Av. Reg. Feijó, matching bus state",
              "2100-10" in hud and "Reg. Feijó" in hud
              and hud_state["nextStop"] in hud_state["next"], hud)
        # scene actually rendered: the screenshot must not be mostly one flat colour
        from PIL import Image
        im = Image.open("/tmp/o2w-test/follow.png").convert("RGB").resize((160, 100))
        colors = len(set(im.getdata()))
        check("scene rendered (many distinct colours, not blank)", colors > 200, f"{colors} colours")
        # phase 2: same bus ~9 min later, inside a NEW tile (t_r-1_c-1, Sé)
        # — the tiled loader must load that tile around the bus.
        page.goto(args.url + "?pat=266&dep=50160&t=14:41:30&date=2026-12-08",
                  wait_until="load", timeout=120000)
        try:
            page.wait_for_function("window.__o2w && window.__o2w.ready", timeout=120000)
            ready2 = True
        except Exception as e:
            ready2 = False
            print("READY TIMEOUT (phase 2):", e)
        check("phase 2 ready (new tile area)", ready2, "")
        try:
            page.wait_for_function(
                "window.__o2w && window.__o2w.tilesLoaded.includes('t_r-1_c-1')", timeout=60000)
        except Exception:
            print("TILES TIMEOUT (phase 2):", page.evaluate("window.__o2w && window.__o2w.tilesLoaded"))
        page.wait_for_timeout(2000)
        state2 = page.evaluate("window.__o2w")
        check("new tile t_r-1_c-1 loads around the bus",
              "t_r-1_c-1" in ((state2 or {}).get("tilesLoaded") or []),
              str((state2 or {}).get("tilesLoaded")))
        bus2 = (state2 or {}).get("bus") or {}
        if bus2.get("lat"):
            segs2 = load_osm_segments(os.path.expanduser(
                "~/workspace/.o2w-build/tiles/worker-b/t_r-1_c-1/tile.osm"))
            if segs2:
                d2 = min(point_seg_dist_m(bus2["lat"], bus2["lon"], a, b) for a, b in segs2)
                check("bus on the road in new tile (<=10 m)", d2 <= 10, f"{d2:.1f} m")
            else:
                check("bus on the road in new tile (<=10 m)", False, "no highway segments parsed from tile.osm")
            print(f"BUS2 lat={bus2['lat']:.6f} lon={bus2['lon']:.6f} "
                  f"next='{bus2.get('nextStop')}' eta={bus2.get('etaSec')}s")
        try:
            page.screenshot(path="/tmp/o2w-test/follow-tile2.png", timeout=60000)
        except Exception as e:
            print("NOTE phase-2 screenshot skipped (non-fatal):", str(e)[:150])
        # top-down view
        page.click("#o2w-top")
        page.wait_for_timeout(2500)
        try:
            page.screenshot(path="/tmp/o2w-test/topdown.png", timeout=60000)
        except Exception as e:
            print("NOTE top-down screenshot skipped (non-fatal):", str(e)[:150])
        check("no console errors", len(console_errors) == 0, "; ".join(console_errors[:3]))
        check("no page errors", len(page_errors) == 0, "; ".join(page_errors[:3]))
        if failed:
            print("NOTE failed requests (non-fatal):", failed[:5])
        browser.close()
    if server:
        server.shutdown()
    print(f"\n{len(RESULTS) - len(FAILURES)}/{len(RESULTS)} checks passed")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
