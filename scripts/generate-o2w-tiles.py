#!/usr/bin/env python3
"""Generate OSM2World GLB tiles for Scan SP.

Tile grid (same unit as the prototype quadrant):
  - row r covers lat [LAT_TOP-(r+1)*DLAT, LAT_TOP-r*DLAT]
  - col c covers lon [LON_LEFT+c*DLON, LON_LEFT+(c+1)*DLON]
  - tile id: t_r{r}_c{c}   (e.g. t_r0_c0 = the prototype quadrant)
  - GLB origin = centre of the tile bbox (OSM2World behaviour, verified
    on the prototype: local metres, x east, y up, z south, R=6378137)

Pipeline per tile (same as the prototype):
  OSM API map call (bbox) -> OSM2World 0.4.0 CLI --lod 4
  -> gltf-transform optimize --compress draco --texture-size 512
  -> data/tiles/<id>.glb

The OSM API refuses bboxes with >50.000 nodes (HTTP 400). Dense centre
tiles hit that, so on 400 the bbox is split in two halves along longitude
and the two .osm files are merged (nodes/ways/relations deduped by id;
the OSM API returns complete ways, so the union is correct). The merged
file gets <bounds> = the exact tile bbox, so the GLB origin stays the
tile centre.

Usage:
  python3 scripts/generate-o2w-tiles.py --tiles "0,0 -1,-4 0,-6" --worker a
  python3 scripts/generate-o2w-tiles.py --tiles-file tiles-to-make.txt --worker b

Each worker writes GLBs straight to data/tiles/ and its own manifest
fragment data/tiles-manifest-<worker>.json (no shared manifest writes,
so two workers can run in parallel). Merge fragments afterwards with
--merge-manifests.

Intermediates (.osm, raw .glb) stay in ~/workspace/.o2w-build/tiles/<id>/,
never in the repo.
"""
import argparse
import json
import math
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.expanduser("~/workspace/.o2w-build")
JAVA = os.path.join(BUILD, "jdk-21.0.13.1+2-jre", "bin", "java")
JAR = os.path.join(BUILD, "OSM2World.jar")

LAT_TOP = -23.5560
LON_LEFT = -46.5755
DLAT = 0.0075
DLON = 0.0155

UA = {"User-Agent": "ScanSP-O2W/1.0 (educational prototype; github.com/Danil0ws/scan-sp)"}
OSM_API = "https://api.openstreetmap.org/api/0.6/map?bbox={minlon},{minlat},{maxlon},{maxlat}"


def tile_bbox(r, c):
    maxlat = LAT_TOP - r * DLAT
    minlat = maxlat - DLAT
    minlon = LON_LEFT + c * DLON
    maxlon = minlon + DLON
    return (minlat, minlon, maxlat, maxlon)


def tile_id(r, c):
    return f"t_r{r}_c{c}"


def fetch_osm(minlat, minlon, maxlat, maxlon, tries=3):
    url = OSM_API.format(minlon=f"{minlon:.6f}", minlat=f"{minlat:.6f}",
                         maxlon=f"{maxlon:.6f}", maxlat=f"{maxlat:.6f}")
    last = None
    for attempt in range(1, tries + 1):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=180) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            last = e
            print(f"  OSM API HTTP {e.code} (attempt {attempt}/{tries})", flush=True)
            if e.code == 400:
                raise  # too many nodes: caller splits the bbox
            time.sleep(10 * attempt)
        except Exception as e:  # noqa: BLE001 - network flakiness, retry
            last = e
            print(f"  OSM API error {e} (attempt {attempt}/{tries})", flush=True)
            time.sleep(10 * attempt)
    raise RuntimeError(f"OSM API failed after {tries} tries: {last}")


def merge_osm(datas, bbox):
    """Merge several .osm documents, deduping elements by id, and force
    <bounds> to the tile bbox (this sets the GLB origin = tile centre)."""
    seen = {"node": set(), "way": set(), "relation": set()}
    root = ET.Element("osm", {"version": "0.6", "generator": "scan-sp-tile-merge"})
    minlat, minlon, maxlat, maxlon = bbox
    ET.SubElement(root, "bounds", {
        "minlat": f"{minlat:.6f}", "minlon": f"{minlon:.6f}",
        "maxlat": f"{maxlat:.6f}", "maxlon": f"{maxlon:.6f}"})
    counts = {"node": 0, "way": 0, "relation": 0}
    for data in datas:
        doc = ET.fromstring(data)
        for el in doc:
            if el.tag not in seen:
                continue
            eid = el.get("id")
            if eid in seen[el.tag]:
                continue
            seen[el.tag].add(eid)
            counts[el.tag] += 1
            root.append(el)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True), counts


def fetch_tile_osm(r, c):
    """Return (osm_bytes, counts) for one tile, splitting on HTTP 400."""
    minlat, minlon, maxlat, maxlon = tile_bbox(r, c)
    try:
        data = fetch_osm(minlat, minlon, maxlat, maxlon)
        # re-serialise through merge_osm so <bounds> is forced to the
        # exact tile bbox (GLB origin = tile centre)
        merged, counts = merge_osm([data], (minlat, minlon, maxlat, maxlon))
        return merged, counts
    except urllib.error.HTTPError as e:
        if e.code != 400:
            raise
        print("  >50k nodes: splitting bbox in two halves", flush=True)
        midlon = (minlon + maxlon) / 2
        d1 = fetch_osm(minlat, minlon, maxlat, midlon)
        d2 = fetch_osm(minlat, midlon, maxlat, maxlon)
        merged, counts = merge_osm([d1, d2], (minlat, minlon, maxlat, maxlon))
        return merged, counts


def run(cmd, cwd, timeout=1500):
    print("  $ " + " ".join(cmd), flush=True)
    p = subprocess.run(cmd, cwd=cwd, timeout=timeout,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    tail = "\n".join(p.stdout.splitlines()[-8:])
    if p.returncode != 0:
        print(tail, flush=True)
        raise RuntimeError(f"command failed ({p.returncode}): {cmd[0]}")
    if tail:
        print("  " + tail.replace("\n", "\n  "), flush=True)


def find_gltf_transform():
    """Locate the @gltf-transform/cli binary (npx cache or PATH)."""
    import glob as _glob
    for pat in (os.path.expanduser("~/.npm/_npx/*/node_modules/@gltf-transform/cli/bin/cli.js"),
                os.path.expanduser("~/.npm/_npx/*/node_modules/@gltf-transform/cli/dist/cli.js"),
                "/usr/lib/node_modules/@gltf-transform/cli/dist/cli.js"):
        for hit in _glob.glob(pat):
            return ["node", hit]
    return ["npx", "-y", "@gltf-transform/cli"]


def generate_tile(r, c, work_root):
    tid = tile_id(r, c)
    bbox = tile_bbox(r, c)
    out_glb = os.path.join(REPO, "data", "tiles", tid + ".glb")
    if os.path.exists(out_glb):
        print(f"[{tid}] already exists ({os.path.getsize(out_glb)} bytes) — skipping", flush=True)
        return {"id": tid, "row": r, "col": c, "bbox": list(bbox),
                "file": f"data/tiles/{tid}.glb",
                "bytes": os.path.getsize(out_glb), "skipped": True}
    work = os.path.join(work_root, tid)
    os.makedirs(work, exist_ok=True)
    t0 = time.time()
    print(f"[{tid}] bbox lat {bbox[0]:.4f}..{bbox[2]:.4f} lon {bbox[1]:.4f}..{bbox[3]:.4f}", flush=True)
    osm_path = os.path.join(work, "tile.osm")
    raw_glb = os.path.join(work, "raw.glb")
    opt_glb = os.path.join(work, "opt.glb")
    # Resume: a previous run may already have fetched the .osm and/or
    # produced raw/opt GLBs (0-byte raw.glb = conversion was killed).
    counts = None
    if os.path.exists(osm_path) and os.path.getsize(osm_path) > 0:
        print(f"  reusing existing tile.osm ({os.path.getsize(osm_path)/1e6:.1f} MB)", flush=True)
        with open(osm_path, "rb") as f:
            osm_bytes = f.read()
        doc = ET.fromstring(osm_bytes)
        counts = {"node": len(doc.findall("node")), "way": len(doc.findall("way")),
                  "relation": len(doc.findall("relation"))}
    else:
        osm_bytes, counts = fetch_tile_osm(r, c)
        print(f"  OSM: {counts['node']} nodes, {counts['way']} ways, {counts['relation']} relations "
              f"({len(osm_bytes)/1e6:.1f} MB)", flush=True)
        with open(osm_path, "wb") as f:
            f.write(osm_bytes)
    if not (os.path.exists(raw_glb) and os.path.getsize(raw_glb) > 0):
        run([JAVA, "-Xmx1500M",  # dense centre tiles failed at 1G, passed at 2G;
             # 1.5G keeps two parallel workers inside this box's RAM
             "--add-exports", "java.base/java.lang=ALL-UNNAMED",
             "--add-exports", "java.desktop/sun.awt=ALL-UNNAMED",
             "--add-exports", "java.desktop/sun.java2d=ALL-UNNAMED",
             "-jar", JAR, "-i", osm_path, "-o", raw_glb, "--lod", "4"], cwd=BUILD)
    else:
        print(f"  reusing existing raw.glb ({os.path.getsize(raw_glb)/1e6:.1f} MB)", flush=True)
    raw_mb = os.path.getsize(raw_glb) / 1e6
    print(f"  OSM2World raw GLB: {raw_mb:.1f} MB", flush=True)
    if not (os.path.exists(opt_glb) and os.path.getsize(opt_glb) > 0):
        gt = find_gltf_transform()
        run(gt + ["optimize", "--compress", "draco", "--texture-size", "512",
                  raw_glb, opt_glb], cwd=work)
    else:
        print(f"  reusing existing opt.glb ({os.path.getsize(opt_glb)/1e6:.2f} MB)", flush=True)
    os.makedirs(os.path.dirname(out_glb), exist_ok=True)
    with open(opt_glb, "rb") as src, open(out_glb, "wb") as dst:
        dst.write(src.read())
    entry = {"id": tid, "row": r, "col": c, "bbox": list(bbox),
             "file": f"data/tiles/{tid}.glb",
             "bytes": os.path.getsize(out_glb), "lod": 4,
             "generated": "2026-12-09",
             "osm_nodes": counts["node"], "osm_ways": counts["way"],
             "raw_mb": round(raw_mb, 1),
             "seconds": round(time.time() - t0)}
    print(f"[{tid}] DONE {entry['bytes']/1e6:.2f} MB in {entry['seconds']}s", flush=True)
    return entry


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tiles", default="",
                    help='space-separated "row,col" pairs, e.g. "0,0 -1,-4"')
    ap.add_argument("--tiles-file", default="")
    ap.add_argument("--worker", default="a")
    ap.add_argument("--merge-manifests", action="store_true",
                    help="merge data/tiles-manifest-*.json into data/tiles.json")
    args = ap.parse_args()

    if args.merge_manifests:
        manifest = {"version": 1, "dlat": DLAT, "dlon": DLON,
                    "latTop": LAT_TOP, "lonLeft": LON_LEFT,
                    "globalOrigin": {"lat": -23.55975, "lon": -46.56775},
                    "tiles": {
                        "t_r0_c0": {"row": 0, "col": 0,
                                    "bbox": [-23.5635, -46.5755, -23.5560, -46.5600],
                                    "file": "data/regente-feijo-o2w.glb",
                                    "bytes": 3521164, "lod": 4,
                                    "generated": "2026-12-09"}}}
        import glob as _glob
        for frag in sorted(_glob.glob(os.path.join(REPO, "data", "tiles-manifest-*.json"))):
            with open(frag) as f:
                for tid, entry in json.load(f).items():
                    manifest["tiles"][tid] = entry
        # drop fragments entries for tiles whose GLB is missing
        # (including "error" entries, which have no "file" key)
        manifest["tiles"] = {k: v for k, v in manifest["tiles"].items()
                             if "file" in v and os.path.exists(os.path.join(REPO, v["file"]))}
        with open(os.path.join(REPO, "data", "tiles.json"), "w") as f:
            json.dump(manifest, f, indent=1, sort_keys=True)
        total = sum(v["bytes"] for v in manifest["tiles"].values())
        print(f"manifest: {len(manifest['tiles'])} tiles, {total/1e6:.1f} MB total")
        for tid in sorted(manifest["tiles"]):
            print(f"  {tid}: {manifest['tiles'][tid]['bytes']/1e6:.2f} MB")
        return 0

    pairs = []
    if args.tiles:
        pairs = [tuple(int(x) for x in p.split(",")) for p in args.tiles.split()]
    if args.tiles_file:
        with open(args.tiles_file) as f:
            pairs += [tuple(int(x) for x in ln.split(",")) for ln in f
                      if ln.strip() and not ln.startswith("#")]
    if not pairs:
        ap.error("no tiles given (--tiles or --tiles-file)")
    work_root = os.path.join(BUILD, "tiles", "worker-" + args.worker)
    os.makedirs(work_root, exist_ok=True)
    frag_path = os.path.join(REPO, "data", f"tiles-manifest-{args.worker}.json")
    frag = {}
    if os.path.exists(frag_path):
        with open(frag_path) as f:
            frag = json.load(f)
    for (r, c) in pairs:
        try:
            entry = generate_tile(r, c, work_root)
        except Exception as e:  # noqa: BLE001 - log and continue with next tile
            print(f"[{tile_id(r, c)}] FAILED: {e}", flush=True)
            frag[tile_id(r, c)] = {"error": str(e)}
            continue
        frag[entry["id"]] = entry
        with open(frag_path, "w") as f:
            json.dump(frag, f, indent=1, sort_keys=True)
    ok = [v for v in frag.values() if "bytes" in v]
    print(f"\nworker {args.worker}: {len(ok)} tiles OK, "
          f"{sum(v['bytes'] for v in ok)/1e6:.1f} MB total")
    return 0


if __name__ == "__main__":
    sys.exit(main())
