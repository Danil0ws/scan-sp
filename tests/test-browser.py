#!/usr/bin/env python3
"""Browser tests for Scan SP (headless Chromium via Playwright).

Serves the repo over http://127.0.0.1:8137 and checks, with the clock
frozen on Tuesday 2026-12-08 08:30 (-03:00):
  (a) buses lie on the real shape, not on the straight stop-to-stop chord
  (b) Maximizar expands the map to the full screen and exits again
  (c) zooming into one area reduces the visible bus count (viewport filter)
  (d) search, detail sheet, Embarcar and 3D still work
  (e) no OSM tile requests, no HTTP 403s, no console/page errors

Usage: python3 tests/test-browser.py [--url http://127.0.0.1:8137/]
"""
import argparse
import http.server
import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

RESULTS = []
FAILURES = []


def start_forwarding_proxy(proxy_url):
    """Local CONNECT forwarder to the sandbox egress proxy.

    Chromium's own CONNECT to the egress proxy fails, so this accepts
    unauthenticated CONNECTs on 127.0.0.1 and re-issues them to the
    egress proxy with Proxy-Authorization. Returns the local port.
    Test-only; nothing in the repo uses it.
    """
    import base64
    import socket
    import socketserver
    from urllib.parse import urlparse

    parsed = urlparse(proxy_url)
    auth = base64.b64encode(
        f"{parsed.username}:{parsed.password}".encode()).decode()
    target = (parsed.hostname, parsed.port or 3128)

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                line = self.rfile.readline().decode("latin-1").strip()
                if not line.startswith("CONNECT "):
                    return
                hostport = line.split()[1]
                # swallow request headers
                while True:
                    h = self.rfile.readline()
                    if h in (b"\r\n", b"\n", b""):
                        break
                upstream = socket.create_connection(target, timeout=20)
                upstream.sendall(
                    f"CONNECT {hostport} HTTP/1.1\r\n"
                    f"Host: {hostport}\r\n"
                    f"Proxy-Authorization: Basic {auth}\r\n\r\n".encode())
                resp = b""
                while b"\r\n\r\n" not in resp:
                    chunk = upstream.recv(4096)
                    if not chunk:
                        upstream.close()
                        return
                    resp += chunk
                if b" 200 " not in resp.split(b"\r\n", 1)[0]:
                    self.wfile.write(resp)
                    upstream.close()
                    return
                self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                self.wfile.flush()
                self.request.settimeout(60)
                upstream.settimeout(60)

                def pump(src, dst):
                    try:
                        while True:
                            data = src.recv(65536)
                            if not data:
                                break
                            dst.sendall(data)
                    except OSError:
                        pass
                    finally:
                        try:
                            dst.shutdown(socket.SHUT_WR)
                        except OSError:
                            pass

                t = threading.Thread(target=pump, args=(upstream, self.request), daemon=True)
                t.start()
                pump(self.request, upstream)
                t.join(timeout=5)
                upstream.close()
            except OSError:
                return

    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_address[1]


def check(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        FAILURES.append(name)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8137/")
    ap.add_argument("--serve", action="store_true", default=True)
    args = ap.parse_args()

    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    server = None
    if args.serve:
        handler = http.server.SimpleHTTPRequestHandler
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 8137), handler)
        os.chdir(repo)
        threading.Thread(target=server.serve_forever, daemon=True).start()

    from playwright.sync_api import sync_playwright

    proxy_url = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    # The sandbox egress proxy needs the auth'd URL for external hosts;
    # localhost (our own server) is in NO_PROXY, so it stays direct.
    # (Never print proxy_url: it carries a credential.)
    # Chromium cannot use the egress proxy directly (its CONNECT fails
    # with ERR_TUNNEL_CONNECTION_FAILED), so traffic goes through a
    # tiny local CONNECT forwarder started below, which adds the
    # Proxy-Authorization header the egress proxy requires.
    fwd_port = start_forwarding_proxy(proxy_url)
    proxy_url = f"http://127.0.0.1:{fwd_port}"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path="/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome",
            args=["--ignore-certificate-errors",
                  "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
            proxy={"server": proxy_url, "bypass": "127.0.0.1,localhost"} if proxy_url else None,
        )
        # Browser timezone must be America/Sao_Paulo: the app reads the
        # *local* hour from Date, and GTFS times are São Paulo times.
        ctx = browser.new_context(viewport={"width": 390, "height": 844},
                                  timezone_id="America/Sao_Paulo")
        page = ctx.new_page()
        # Freeze the *date* on Tuesday 2026-12-08 08:30 -03:00 (buses run)
        # by overriding Date, but leave real timers alone: Playwright's
        # clock.install would also freeze setTimeout/setInterval, which
        # the app uses for its 1 s refresh and the moveend debounce.
        # NB: add_init_script takes a SCRIPT, not a function expression:
        # passing "() => {...}" only defines a function and never runs
        # it, so the clock would silently stay real. Pass the body bare.
        # The browser context runs in America/Sao_Paulo (see below), so
        # freeze the UTC instant that IS 08:30 in São Paulo (11:30 UTC).
        fixed_ms = int(datetime(2026, 12, 8, 11, 30,
                                 tzinfo=timezone.utc).timestamp() * 1000)
        page.add_init_script(f"""
          const FIXED = {fixed_ms};
          const RealDate = Date;
          window.Date = class extends RealDate {{
            constructor(...args) {{ super(...args.length ? args : [FIXED]); }}
            static now() {{ return FIXED; }}
          }};
        """)
        console_errors, page_errors, failed_reqs, osm_reqs, status_403 = [], [], [], [], []

        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.on("request", lambda r: osm_reqs.append(r.url) if "tile.openstreetmap.org" in r.url else None)
        page.on("response", lambda r: status_403.append(r.url) if r.status == 403 else None)
        page.on("requestfailed", lambda r: failed_reqs.append(r.url))

        page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
        try:
            # NB: .hidden sets display:none, so the element is never
            # "visible" once hidden — wait for it to be attached with
            # the class, not for visibility.
            page.wait_for_selector("#loading.hidden", state="attached", timeout=180000)
        except Exception:
            print("LOAD FAILURE DIAGNOSTICS:")
            print("  loading text:", page.text_content("#loading-text"))
            print("  console errors:", console_errors[:5])
            print("  page errors:", page_errors[:5])
            print("  failed requests:", failed_reqs[:5])
            print("  L defined:", page.evaluate("() => typeof L"))
            print("  debug hook:", page.evaluate("() => typeof window.SCAN_SP_DEBUG"))
            check("app loads (loading screen hides)", False,
                  "loading text: " + (page.text_content("#loading-text") or ""))
            browser.close()
            return 1
        check("app loads (loading screen hides)", True)
        page.wait_for_selector(".bus-marker", timeout=60000)
        page.wait_for_timeout(1500)

        # (a) buses on the real shape, not on the straight chord --------
        shape_check = page.evaluate("""() => {
          const D = window.SCAN_SP_DEBUG;
          const routes = D.getRoutes();
          const ridx = routes.findIndex(r => r[1] === '1012-10');
          const pats = D.getPatterns(), shapes = D.getShapes(), stops = D.getStops();
          const R = 6371000, rad = Math.PI / 180;
          const hav = (a, b) => {
            const dphi = (b[0]-a[0])*rad, dl = (b[1]-a[1])*rad;
            const x = Math.sin(dphi/2)**2 + Math.cos(a[0]*rad)*Math.cos(b[0]*rad)*Math.sin(dl/2)**2;
            return 2*R*Math.asin(Math.min(1, Math.sqrt(x)));
          };
          const LAT0 = -23.55*rad, cosLa = Math.cos(LAT0);
          const pr = (la, lo) => [lo*111320*cosLa, la*110540];
          const ptSeg = (p, a, b) => {
            const [px,py] = pr(...p), [ax,ay] = pr(...a), [bx,by] = pr(...b);
            const dx=bx-ax, dy=by-ay, L2=dx*dx+dy*dy;
            if (!L2) return Math.hypot(px-ax, py-ay);
            let t = ((px-ax)*dx+(py-ay)*dy)/L2; t = Math.max(0, Math.min(1, t));
            return Math.hypot(px-(ax+t*dx), py-(ay+t*dy));
          };
          const out = [];
          const now = new Date().getHours()*3600 + new Date().getMinutes()*60 + new Date().getSeconds();
          for (let pi = 0; pi < pats.length; pi++) {
            const p = pats[pi];
            if (p[1] !== ridx) continue;
            for (const b of D.activeBusesForPattern(pi, now)) {
              const st = D.busState(b.patIdx, b.dep, now);
              if (st.done) continue;
              const sh = shapes[p[7]][1];
              const seq = p[5];
              const sa = stops[seq[st.segIdx][0]], sb = stops[seq[st.segIdx+1][0]];
              let dShape = Infinity;
              for (let j = 0; j < sh.length-1; j++) dShape = Math.min(dShape, ptSeg([st.lat, st.lon], sh[j], sh[j+1]));
              out.push({ dShape, dChord: ptSeg([st.lat, st.lon], [sa[1], sa[2]], [sb[1], sb[2]]) });
            }
          }
          return out;
        }""")
        if shape_check:
            max_shape = max(s["dShape"] for s in shape_check)
            off_chord = sum(1 for s in shape_check if s["dChord"] > 20)
            check("buses lie on the real shape (1012-10)", max_shape < 5,
                  f"{len(shape_check)} buses, max dist to shape {max_shape:.1f} m")
            check("buses off the straight chord (fix is visible)", off_chord >= 1,
                  f"{off_chord}/{len(shape_check)} buses >20 m off the chord")
        else:
            check("buses lie on the real shape (1012-10)", False, "no active buses found")

        # (b) Maximizar --------------------------------------------------
        page.click("#maximize")
        page.wait_for_timeout(500)
        full = page.evaluate("() => document.body.classList.contains('map-full')")
        box = page.evaluate("() => { const r = document.getElementById('map').getBoundingClientRect(); return [r.width, r.height]; }")
        check("Maximizar expands the map", full and box[0] >= 380 and box[1] >= 830,
              f"map box {box[0]:.0f}x{box[1]:.0f}")
        page.screenshot(path="/tmp/scan-sp-maximized.png")
        page.click("#exit-full")
        page.wait_for_timeout(400)
        check("Maximizar exits again",
              not page.evaluate("() => document.body.classList.contains('map-full')"))

        # (c) viewport filter --------------------------------------------
        def visible():
            return page.evaluate("""() => ({
              count: document.querySelectorAll('.bus-marker').length,
              label: document.getElementById('visible-count').textContent,
            })""")
        # Baseline: centre on the 8000-10 corridor (Lapa) at zoom 13,
        # where several of its buses run.
        page.evaluate("() => window.SCAN_SP_DEBUG.getMap().setView([-23.55, -46.68], 13)")
        page.wait_for_timeout(2500)
        wide = visible()
        page.evaluate("() => window.SCAN_SP_DEBUG.getMap().setView([-23.545, -46.685], 17)")
        page.wait_for_timeout(2500)
        zoomed = visible()
        check("zooming in reduces visible buses", zoomed["count"] < wide["count"],
              f"wide: {wide['count']} markers / '{wide['label']}' -> zoomed: {zoomed['count']} / '{zoomed['label']}'")
        check("visible-count label matches markers", str(zoomed["count"]) in zoomed["label"],
              zoomed["label"])
        page.screenshot(path="/tmp/scan-sp-zoomed.png")
        page.evaluate("() => window.SCAN_SP_DEBUG.getMap().setView([-23.5505, -46.6333], 12)")
        page.wait_for_timeout(2500)
        back = visible()
        check("zooming back out restores buses", back["count"] > zoomed["count"],
              f"{zoomed['count']} -> {back['count']} markers")

        # (d) search, detail, Embarcar, 3D -------------------------------
        page.fill("#search", "8000")
        page.wait_for_selector("#results button", timeout=10000)
        page.click("#results button")
        page.wait_for_timeout(1200)
        check("search adds the 8000-10 chip",
              "8000-10" in (page.text_content("#chips") or ""))
        page.wait_for_selector(".bus-marker", timeout=30000)
        # Click by coordinates: at 08:30 several buses run close together
        # and markers can overlap, so Playwright's strict element click
        # times out on a marker covered by another one. A real tap hits
        # the topmost marker, which is what mouse.click does.
        box = page.locator(".bus-marker").first.bounding_box()
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.wait_for_selector("#sheet:not(.hidden)", timeout=10000)
        check("bus detail sheet opens",
              "Próxima parada" in (page.text_content("#sheet-body") or ""))
        page.click("#sheet-board")
        page.wait_for_selector("#follow:not(.hidden)", timeout=10000)
        check("Embarcar panel opens",
              "Próxima parada" in (page.text_content("#follow") or ""))
        # 3D clássico (MapLibre) primeiro: fica na mesma página.
        page.click("#follow-o2w")
        try:
            page.wait_for_selector("#map3d-wrap:not(.hidden)", timeout=10000)
            page.wait_for_timeout(12000)
            err_visible = page.evaluate(
                "() => !document.getElementById('map3d-error').classList.contains('hidden')")
            check("3D clássico opens without error", not err_visible,
                  page.text_content("#map3d-error") or "")
            page.screenshot(path="/tmp/scan-sp-3d.png")
        except Exception as e:
            check("3D clássico opens without error", False, str(e)[:200])
        page.click("#map3d-close")
        # 3D padrão (OSM2World) por último: navega para 3d-osm2world.html.
        page.click("#follow-3d")
        try:
            page.wait_for_url("**/3d-osm2world.html**", timeout=10000)
            page.wait_for_function("window.__o2w && window.__o2w.ready", timeout=120000)
            # o carregador de quadrantes avalia a vizinhança 3x3 do ônibus:
            # ou há quadrantes carregados, ou todos os 9 estão sem modelo —
            # o 8000-10 às 08:30 está na Lapa (fora da cobertura gerada),
            # então tiles=[] com tilesMissing=9 é o comportamento honesto.
            page.wait_for_function(
                "window.__o2w && (window.__o2w.tilesLoaded.length > 0 || window.__o2w.tilesMissing > 0)",
                timeout=60000)
            page.wait_for_timeout(2000)
            check("OSM2World 3D opens and tile loader runs",
                  True,
                  f"tiles={page.evaluate('window.__o2w && window.__o2w.tilesLoaded')} "
                  f"missing={page.evaluate('window.__o2w && window.__o2w.tilesMissing')}")
            page.screenshot(path="/tmp/scan-sp-3d-o2w.png")
        except Exception as e:
            check("OSM2World 3D opens and tile loader runs", False, str(e)[:200])

        # (e) network hygiene --------------------------------------------
        check("no OSM tile requests", len(osm_reqs) == 0, f"{len(osm_reqs)} requests")
        check("no HTTP 403 responses", len(status_403) == 0, ", ".join(status_403[:3]))
        # NB: the CARTO style fetch is excluded from "console errors": the
        # sandbox egress proxy truncates it intermittently
        # (ERR_CONTENT_LENGTH_MISMATCH / ERR_EMPTY_RESPONSE — direct curl
        # returns 200), and the app is DESIGNED to fall back to the
        # OpenFreeMap Liberty style when it fails (check "3D clássico
        # opens without error" proves the fallback works). Counting that
        # external flake as an app error would fail the suite for the
        # exact condition the fallback handles.
        real_console_errors = [e for e in console_errors
                               if "basemaps.cartocdn.com" not in e]
        check("no console errors", len(real_console_errors) == 0,
              "; ".join(real_console_errors[:3]))
        check("no page errors", len(page_errors) == 0, "; ".join(page_errors[:3]))
        if failed_reqs:
            print("NOTE failed requests (non-fatal):", failed_reqs[:5])

        browser.close()
    if server:
        server.shutdown()
    print(f"\n{len(RESULTS) - len(FAILURES)}/{len(RESULTS)} checks passed")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
