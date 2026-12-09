#!/usr/bin/env python3
"""Build compact JSON data for Scan SP (static) from the official SPTrans GTFS zip.

Usage:
    python3 scripts/build-data.py [--zip PATH] [--out DIR]

Source: SPTrans GTFS, version 081226 (downloaded 2026-12-08 from
sptrans.com.br/umbraco/Surface/PerfilDesenvolvedor/BaixarGTFS).
The zip itself is NOT committed to the repo (14 MB); only the compact
JSON it produces is committed, so Vercel can serve the site statically.

Why the output is small:
- Shapes (1.15M points, 60 MB) are simplified with Douglas-Peucker
  (10 m tolerance, in projected metres) and stored compactly in
  shapes.json: ~177k points, ~3.7 MB. Buses are positioned by walking
  ALONG the simplified shape between neighbouring stops, so they
  follow the street, never a straight stop-to-stop chord.
- stop_times are stored as offsets in seconds from the trip's first
  stop, with stops referenced by integer index, not by stop_id string.
  Each stop also carries its distance (m) along its pattern's shape,
  so the app can locate it on the polyline without re-projecting.
- Frequencies are kept verbatim: SPTrans does NOT publish one trip per
  departure. Departures are generated at runtime from frequencies.txt
  (headway windows) + the reference stop_times of each pattern.
  Without this, almost no bus would ever show.

Outputs (in --out, default data/):
- lines.json    routes + calendar services
- stops.json    all stops [name, lat, lon]
- patterns.json trip patterns: stops+offsets+shape distance, frequency
  windows, and an index into shapes.json
- shapes.json   one simplified shape per pattern, keyed by index
  (shape_id kept for traceability)

Sizes (GTFS 081226): lines ~90 KB, stops ~1.1 MB, patterns ~2.6 MB,
shapes ~3.7 MB, total ~7.5 MB.
"""
import argparse
import csv
import io
import json
import math
import os
import sys
import zipfile
from collections import defaultdict

DEFAULT_ZIP = os.path.expanduser(
    "~/workspace/user/files/sptrans_gtfs_0_pdx1.zip")

# Douglas-Peucker tolerance, in metres. 10 m keeps street-level
# fidelity (streets are ~10-15 m wide) while cutting 1.15M points
# down to ~177k.
SHAPE_TOL_M = 10.0
LAT0 = math.radians(-23.55)
COS_LAT0 = math.cos(LAT0)


def hms_to_sec(s):
    h, m, sec = s.split(":")
    return int(h) * 3600 + int(m) * 60 + int(sec)


def read_csv(zf, name):
    with zf.open(name) as f:
        return list(csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig")))


def _proj(lat, lon):
    """Equirectangular projection in metres around Sao Paulo."""
    return (lon * 111320.0 * COS_LAT0, lat * 110540.0)


def _douglas_peucker(xy, tol):
    """Iterative Douglas-Peucker. xy: [(x, y)] in metres. Returns kept indices."""
    n = len(xy)
    if n <= 2:
        return list(range(n))
    keep = [False] * n
    keep[0] = keep[n - 1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b <= a + 1:
            continue
        ax, ay = xy[a]
        bx, by = xy[b]
        dx, dy = bx - ax, by - ay
        seg2 = dx * dx + dy * dy
        best_i, best_d = -1, tol
        for i in range(a + 1, b):
            px, py = xy[i]
            if seg2 == 0:
                d = math.hypot(px - ax, py - ay)
            else:
                t = ((px - ax) * dx + (py - ay) * dy) / seg2
                t = 0.0 if t < 0 else (1.0 if t > 1 else t)
                d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if d > best_d:
                best_d, best_i = d, i
        if best_i >= 0:
            keep[best_i] = True
            stack.append((a, best_i))
            stack.append((best_i, b))
    return [i for i, k in enumerate(keep) if k]


def _simplify_shape(pts):
    """pts: [(lat, lon)] in file order. Returns simplified [(lat, lon)]."""
    xy = [_proj(la, lo) for la, lo in pts]
    kept = _douglas_peucker(xy, SHAPE_TOL_M)
    out = []
    for i in kept:
        la, lo = pts[i]
        out.append([round(la, 5), round(lo, 5)])
    # Drop consecutive duplicates (rounding can create them).
    dedup = [out[0]]
    for p in out[1:]:
        if p != dedup[-1]:
            dedup.append(p)
    return dedup


def _cumdist(shape):
    """Cumulative distance (m) along a shape, haversine per segment."""
    R = 6371000.0
    cum = [0.0]
    for i in range(1, len(shape)):
        la1, lo1 = shape[i - 1]
        la2, lo2 = shape[i]
        dphi = math.radians(la2 - la1)
        dlmb = math.radians(lo2 - lo1)
        a = (math.sin(dphi / 2) ** 2
             + math.cos(math.radians(la1)) * math.cos(math.radians(la2))
             * math.sin(dlmb / 2) ** 2)
        cum.append(cum[-1] + 2 * R * math.asin(min(1.0, math.sqrt(a))))
    return cum


def _project_stops(shape, stops_latlon, time_gaps):
    """Project each stop (in trip order) onto the shape.

    Returns [dist_m, ...] along the shape, monotonic: the search for
    each stop starts at the segment where the previous stop landed, so
    a stop can never be placed behind the previous one even if the
    shape loops back near itself. Distances are clamped to the shape.

    The search is also bounded by a plausible speed: a bus cannot
    cover more than ~25 m/s (90 km/h) plus a 300 m buffer between two
    consecutive stops. Without this bound, a stop near a place the
    shape passes twice (a loop) could be projected onto the *later*
    pass, kilometres ahead, and the bus would then teleport along
    that stretch in seconds. The window doubles until a stop lands
    within 150 m of the shape, so genuinely long gaps still resolve.
    """
    if len(shape) < 2:
        return [0.0] * len(stops_latlon)
    xy = [_proj(la, lo) for la, lo in shape]
    cum = _cumdist(shape)
    total = cum[-1]
    out = []
    seg = 0
    prev_dist = 0.0
    for (la, lo), gap in zip(stops_latlon, time_gaps):
        px, py = _proj(la, lo)
        window = max(300.0, gap * 25.0 + 300.0)
        best = None
        while best is None or best[0] > 150.0:
            best = None  # (dist_to_shape, dist_along, seg_idx)
            for i in range(seg, len(xy) - 1):
                if cum[i] > prev_dist + window:
                    break
                ax, ay = xy[i]
                bx, by = xy[i + 1]
                dx, dy = bx - ax, by - ay
                seg2 = dx * dx + dy * dy
                if seg2 == 0:
                    t, d = 0.0, math.hypot(px - ax, py - ay)
                else:
                    t = ((px - ax) * dx + (py - ay) * dy) / seg2
                    t = 0.0 if t < 0 else (1.0 if t > 1 else t)
                    d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
                along = cum[i] + t * (cum[i + 1] - cum[i])
                if best is None or d < best[0]:
                    best = (d, along, i)
            if best is None:
                # No segment inside the window (shape ends early):
                # fall back to the last segment.
                best = (0.0, total, len(xy) - 2)
                break
            if best[0] > 150.0 and prev_dist + window < total:
                window *= 2
                continue
            break
        d, along, seg = best
        along = max(prev_dist, min(total, along))
        out.append(round(along, 1))
        prev_dist = along
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", default=DEFAULT_ZIP)
    ap.add_argument("--out", default="data")
    args = ap.parse_args()

    if not os.path.exists(args.zip):
        print(f"GTFS zip not found: {args.zip}", file=sys.stderr)
        print("Download it from SPTrans (PerfilDesenvolvedor > BaixarGTFS).",
              file=sys.stderr)
        return 1

    with zipfile.ZipFile(args.zip) as zf:
        agency = read_csv(zf, "agency.txt")
        calendar = read_csv(zf, "calendar.txt")
        routes = read_csv(zf, "routes.txt")
        stops = read_csv(zf, "stops.txt")
        trips = read_csv(zf, "trips.txt")
        stop_times = read_csv(zf, "stop_times.txt")
        frequencies = read_csv(zf, "frequencies.txt")
        shapes_raw = read_csv(zf, "shapes.txt")

    print(f"agency: {agency[0]['agency_name']} "
          f"({agency[0].get('agency_url', '')})")
    print(f"routes={len(routes)} stops={len(stops)} trips={len(trips)} "
          f"stop_times={len(stop_times)} freq_rows={len(frequencies)} "
          f"shape_pts={len(shapes_raw)}")

    # --- shapes: one per trip, simplified -------------------------------
    # Group raw points by shape_id in file order, then simplify.
    shape_pts = defaultdict(list)
    for row in shapes_raw:
        shape_pts[row["shape_id"]].append(
            (int(row["shape_pt_sequence"]),
             float(row["shape_pt_lat"]), float(row["shape_pt_lon"])))
    shapes_simple = {}
    raw_pts = kept_pts = 0
    for sid, pts in shape_pts.items():
        pts.sort()
        raw_pts += len(pts)
        simp = _simplify_shape([(la, lo) for _, la, lo in pts])
        shapes_simple[sid] = simp
        kept_pts += len(simp)
    print(f"shapes: {len(shapes_simple)} distinct, "
          f"{raw_pts} pts -> {kept_pts} pts after {SHAPE_TOL_M:g} m DP")

    # --- calendar: service_id -> [mon..sun] 0/1 -------------------------
    # Keep calendar order (USD, U__, US_, ...) and store services as an
    # ordered list [[id, [mon..sun]], ...]; pattern service indices refer
    # to positions in THIS list. Do NOT sort: the app reads the same list.
    services = {}
    for row in calendar:
        services[row["service_id"]] = [
            int(row[d]) for d in
            ("monday", "tuesday", "wednesday", "thursday", "friday",
             "saturday", "sunday")]
    service_ids = list(services.keys())
    services_out = [[sid, services[sid]] for sid in service_ids]

    # --- stops: index by stop_id ----------------------------------------
    stop_index = {}
    stops_out = []
    for row in stops:
        stop_index[row["stop_id"]] = len(stops_out)
        stops_out.append([row["stop_name"],
                          round(float(row["stop_lat"]), 5),
                          round(float(row["stop_lon"]), 5)])

    # --- routes -----------------------------------------------------------
    route_index = {}
    routes_out = []
    for row in routes:
        route_index[row["route_id"]] = len(routes_out)
        routes_out.append([row["route_id"], row["route_short_name"],
                           row["route_long_name"],
                           (row.get("route_color") or "1976D2").strip()])

    # --- stop_times grouped by trip, as offsets -------------------------
    by_trip = defaultdict(list)
    for row in stop_times:
        by_trip[row["trip_id"]].append(row)
    missing_stops = 0
    patterns = []
    skipped = 0
    shape_index = {}   # shape_id -> index into shapes_out
    shapes_out = []    # [shape_id, [[lat, lon], ...]]
    far_stops = 0
    for trip in trips:
        rows = sorted(by_trip.get(trip["trip_id"], []),
                      key=lambda r: int(r["stop_sequence"]))
        if len(rows) < 2:
            skipped += 1
            continue
        t0 = hms_to_sec(rows[0]["arrival_time"])
        seq = []
        stop_latlon = []
        for row in rows:
            idx = stop_index.get(row["stop_id"])
            if idx is None:
                missing_stops += 1
                continue
            seq.append([idx, hms_to_sec(row["arrival_time"]) - t0])
            stop_latlon.append((float(stops_out[idx][1]),
                                float(stops_out[idx][2])))
        if len(seq) < 2 or seq[-1][1] <= 0:
            skipped += 1
            continue
        # Real shape for this trip, simplified; project each stop onto it.
        sid = trip["shape_id"]
        shape = shapes_simple.get(sid)
        if shape is None or len(shape) < 2:
            skipped += 1
            continue
        if sid not in shape_index:
            shape_index[sid] = len(shapes_out)
            shapes_out.append([sid, shape])
        dists = _project_stops(
            shape, stop_latlon,
            [0] + [seq[i][1] - seq[i - 1][1] for i in range(1, len(seq))])
        # Clamp the advance between consecutive stops to a plausible
        # bus speed (25 m/s plus a 300 m buffer for projection error).
        # The GTFS stop_times and shapes are not always consistent:
        # a stop can project onto a later loop of the shape kilometres
        # ahead, which would make the bus teleport along the street
        # in seconds. Clamping keeps every bus on the street at a
        # believable speed; the timetable (ETAs) is time-based and is
        # unaffected.
        clamped = []
        prev = 0.0
        for j, d in enumerate(dists):
            gap = 0 if j == 0 else seq[j][1] - seq[j - 1][1]
            max_adv = 300.0 if j == 0 else gap * 25.0 + 300.0
            d = max(prev, min(d, prev + max_adv))
            clamped.append(d)
            prev = d
        for entry, d in zip(seq, clamped):
            entry.append(d)
        patterns.append([trip["trip_id"],
                         route_index[trip["route_id"]],
                         service_ids.index(trip["service_id"]),
                         trip["trip_headsign"],
                         int(trip["direction_id"]),
                         seq, [], shape_index[sid]])
    print(f"patterns built={len(patterns)} skipped={skipped} "
          f"missing_stops={missing_stops} shapes_used={len(shapes_out)}")

    # --- frequencies grouped by trip -------------------------------------
    freq_by_trip = defaultdict(list)
    for row in frequencies:
        freq_by_trip[row["trip_id"]].append(
            [hms_to_sec(row["start_time"]), hms_to_sec(row["end_time"]),
             int(row["headway_secs"])])
    pat_by_id = {p[0]: p for p in patterns}
    no_freq = 0
    for tid, wins in freq_by_trip.items():
        pat = pat_by_id.get(tid)
        if pat is None:
            continue
        pat[6] = sorted(wins)
    for pat in patterns:
        if not pat[6]:
            no_freq += 1
    patterns = [p for p in patterns if p[6]]
    print(f"patterns kept={len(patterns)} skipped={skipped} "
          f"no_freq_dropped={no_freq} missing_stops={missing_stops}")

    os.makedirs(args.out, exist_ok=True)
    meta = {"source": "SPTrans GTFS",
            "version": "081226",
            "agency_url": agency[0].get("agency_url", ""),
            "note": "Positions are estimated from timetables "
                    "(frequencies + stop_times) and interpolated "
                    "along the real simplified shape of each trip. "
                    "No real-time GPS."}
    with open(os.path.join(args.out, "lines.json"), "w") as f:
        json.dump({"meta": meta, "services": services_out,
                   "routes": routes_out}, f, separators=(",", ":"),
                  ensure_ascii=False)
    with open(os.path.join(args.out, "stops.json"), "w") as f:
        json.dump({"meta": meta, "stops": stops_out}, f,
                  separators=(",", ":"), ensure_ascii=False)
    with open(os.path.join(args.out, "patterns.json"), "w") as f:
        json.dump({"meta": meta, "patterns": patterns}, f,
                  separators=(",", ":"), ensure_ascii=False)
    with open(os.path.join(args.out, "shapes.json"), "w") as f:
        json.dump({"meta": meta, "shapes": shapes_out}, f,
                  separators=(",", ":"), ensure_ascii=False)

    names = ("lines.json", "stops.json", "patterns.json", "shapes.json")
    for name in names:
        path = os.path.join(args.out, name)
        print(f"{name}: {os.path.getsize(path) / 1024:.0f} KB")
    total = sum(os.path.getsize(os.path.join(args.out, n)) for n in names)
    print(f"total data: {total / 1024 / 1024:.2f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
