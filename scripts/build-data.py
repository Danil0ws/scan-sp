#!/usr/bin/env python3
"""Build compact JSON data for Scan SP (static) from the official SPTrans GTFS zip.

Usage:
    python3 scripts/build-data.py [--zip PATH] [--out DIR]

Source: SPTrans GTFS, version 081226 (downloaded 2026-12-08 from
sptrans.com.br/umbraco/Surface/PerfilDesenvolvedor/BaixarGTFS).
The zip itself is NOT committed to the repo (14 MB); only the compact
JSON it produces is committed, so Vercel can serve the site statically.

Why the output is small:
- Shapes (1.15M points, 60 MB) are NOT stored. Bus positions are
  interpolated along the polyline through the trip's stops, which
  follow the street closely (stops are ~100-200 m apart). The route
  line on the map is drawn through the same stops.
- stop_times are stored as offsets in seconds from the trip's first
  stop, with stops referenced by integer index, not by stop_id string.
- Frequencies are kept verbatim: SPTrans does NOT publish one trip per
  departure. Departures are generated at runtime from frequencies.txt
  (headway windows) + the reference stop_times of each pattern.
  Without this, almost no bus would ever show.

Outputs (in --out, default data/):
- lines.json    routes + calendar services
- stops.json    all stops [name, lat, lon]
- patterns.json trip patterns: stops+offsets, frequency windows

Sizes (GTFS 081226): lines ~150 KB, stops ~650 KB, patterns ~1.9 MB.
"""
import argparse
import csv
import io
import json
import os
import sys
import zipfile
from collections import defaultdict

DEFAULT_ZIP = os.path.expanduser(
    "~/workspace/user/files/sptrans_gtfs_0_pdx1.zip")


def hms_to_sec(s):
    h, m, sec = s.split(":")
    return int(h) * 3600 + int(m) * 60 + int(sec)


def read_csv(zf, name):
    with zf.open(name) as f:
        return list(csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig")))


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

    print(f"agency: {agency[0]['agency_name']} "
          f"({agency[0].get('agency_url', '')})")
    print(f"routes={len(routes)} stops={len(stops)} trips={len(trips)} "
          f"stop_times={len(stop_times)} freq_rows={len(frequencies)}")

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
    for trip in trips:
        rows = sorted(by_trip.get(trip["trip_id"], []),
                      key=lambda r: int(r["stop_sequence"]))
        if len(rows) < 2:
            skipped += 1
            continue
        t0 = hms_to_sec(rows[0]["arrival_time"])
        seq = []
        for row in rows:
            idx = stop_index.get(row["stop_id"])
            if idx is None:
                missing_stops += 1
                continue
            seq.append([idx, hms_to_sec(row["arrival_time"]) - t0])
        if len(seq) < 2 or seq[-1][1] <= 0:
            skipped += 1
            continue
        patterns.append([trip["trip_id"],
                         route_index[trip["route_id"]],
                         service_ids.index(trip["service_id"]),
                         trip["trip_headsign"],
                         int(trip["direction_id"]),
                         seq, []])  # frequencies filled below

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
                    "(frequencies + stop_times). No real-time GPS."}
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

    for name in ("lines.json", "stops.json", "patterns.json"):
        path = os.path.join(args.out, name)
        print(f"{name}: {os.path.getsize(path) / 1024:.0f} KB")
    total = sum(os.path.getsize(os.path.join(args.out, n))
                for n in ("lines.json", "stops.json", "patterns.json"))
    print(f"total data: {total / 1024 / 1024:.2f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
