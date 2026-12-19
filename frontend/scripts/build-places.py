"""
Builds public/data/places-dhaka.json: the names map search finds without any outside service
(areas, streets and landmarks of Greater Dhaka, from OpenStreetMap).

Run again now and then to pick up new OpenStreetMap edits:
    pip install osmium
    curl -L -o bangladesh.osm.pbf https://download.geofabrik.de/asia/bangladesh-latest.osm.pbf
    python scripts/build-places.py bangladesh.osm.pbf

Output (compact, loaded by src/lib/places-local.ts):
    {"v": 1, "ctx": [[en, bn], ...], "p": [[en, bn, lng*1e5, lat*1e5, kind, ctx1, ctx2], ...]}
kind: 0 big area (suburb, town), 1 small area (neighbourhood, block), 2 landmark,
      3 main road, 4 other street. ctx1/ctx2 index into "ctx" (-1 = none): the small area
      and big area a place sits in, shown under its name.
"""

import json
import math
import re
import sys
from collections import defaultdict
from pathlib import Path

import osmium

S, W, N, E = 23.60, 90.25, 24.05, 90.60  # Greater Dhaka: Savar, Tongi, Gazipur city, Narayanganj

BIG_PLACES = {"city", "town", "suburb"}
SMALL_PLACES = {"quarter", "neighbourhood", "village", "locality", "hamlet", "island"}
MAIN_ROADS = {"motorway", "trunk", "primary", "secondary", "tertiary", "motorway_link", "trunk_link", "primary_link"}
STREETS = {"unclassified", "residential", "living_street", "pedestrian", "service", "road", "secondary_link", "tertiary_link"}
LANDMARK_TAGS = {
    "amenity": {
        # Not banks, restaurants or shops: hundreds of branches named alike ("Jamuna Bank") would
        # crowd out the places people steer by, and triple the file.
        "university", "college", "school", "hospital", "clinic", "bus_station", "marketplace", "police",
        "place_of_worship", "ferry_terminal", "fuel", "cinema", "townhall", "courthouse",
        "library", "community_centre", "post_office", "fire_station",
    },
    "shop": {"mall", "department_store", "supermarket"},
    "railway": {"station", "halt"},
    "public_transport": {"station"},
    "aeroway": {"aerodrome", "terminal"},
    "leisure": {"park", "stadium", "sports_centre", "garden"},
    "tourism": {"attraction", "museum", "hotel", "zoo"},
    "office": {"government", "diplomatic"},
    "historic": {"monument", "memorial", "fort", "building"},
}
BANGLA = re.compile(r"[ঀ-৿]")
WARD = re.compile(r"\bward\b|ওয়ার্ড", re.I)
BRANCH = re.compile(r"\batm\b|agent banking|\bbank\b.*\bbranch\b|\bbooth\b", re.I)


def classify(tags):
    place = tags.get("place")
    if place in BIG_PLACES:
        return 0
    if place in SMALL_PLACES:
        return 1
    if tags.get("boundary") == "administrative" and tags.get("admin_level") in {"6", "7", "8", "9", "10"}:
        return 0 if tags.get("admin_level") in {"6", "7", "8"} else 1
    hw = tags.get("highway")
    if hw in MAIN_ROADS:
        return 3
    if hw in STREETS:
        return 4
    for key, values in LANDMARK_TAGS.items():
        if tags.get(key) in values:
            return 2
    b = tags.get("building")
    if b and b not in {"yes", "house", "residential", "apartments", "roof", "shed", "hut"}:
        return 2
    return None


def names(tags):
    name = tags.get("name", "").strip()
    en = tags.get("name:en", "").strip()
    bn = tags.get("name:bn", "").strip()
    if name and BANGLA.search(name):
        bn = bn or name
    elif name:
        en = en or name
    if en and BANGLA.search(en):
        en = ""
    return en, bn


class Collector(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.items = []

    def add(self, tags, lat, lon, osm):
        if not (S <= lat <= N and W <= lon <= E):
            return
        kind = classify(tags)
        if kind is None:
            return
        en, bn = names(tags)
        if not (en or bn) or WARD.search(en + bn):
            return
        # Names that are really addresses or pasted coordinates ("23.74, 90.38\tCollege, Central Rd")
        if len(en) > 60 or len(bn) > 60 or "\t" in en + bn or re.search(r"\d+\.\d{3,}", en + bn):
            return
        if kind == 2 and BRANCH.search(en):
            return
        self.items.append({"en": en, "bn": bn, "lat": lat, "lon": lon, "kind": kind, "osm": osm})

    def node(self, n):
        if "name" in n.tags and n.location.valid():
            self.add(dict(n.tags), n.location.lat, n.location.lon, "n")

    def way(self, w):
        if "name" not in w.tags:
            return
        pts = [(nd.lat, nd.lon) for nd in w.nodes if nd.location.valid()]
        if not pts:
            return
        tags = dict(w.tags)
        if tags.get("highway"):
            # middle node: a point on the street itself, not beside a bend
            lat, lon = pts[len(pts) // 2]
        else:
            lat = sum(p[0] for p in pts) / len(pts)
            lon = sum(p[1] for p in pts) / len(pts)
        self.add(tags, lat, lon, "w")

    def area(self, a):
        # Relations only (closed ways are already handled as ways).
        if a.from_way() or "name" not in a.tags:
            return
        lat = lon = count = 0
        for ring in a.outer_rings():
            for nd in ring:
                lat += nd.lat
                lon += nd.lon
                count += 1
        if count:
            self.add(dict(a.tags), lat / count, lon / count, "r")


def dist_m(a, b):
    dy = (a["lat"] - b["lat"]) * 111_000
    dx = (a["lon"] - b["lon"]) * 111_000 * math.cos(math.radians(a["lat"]))
    return math.hypot(dx, dy)


def key(item):
    return (item["en"] or item["bn"]).lower()


def merge_nearby(items, radius):
    """One entry per name per place: a street is many OSM ways, a hospital a node and a building."""
    groups = defaultdict(list)
    for it in items:
        groups[key(it)].append(it)
    out = []
    for group in groups.values():
        clusters = []
        for it in group:
            for c in clusters:
                if any(dist_m(it, m) < radius for m in c):
                    c.append(it)
                    break
            else:
                clusters.append([it])
        for c in clusters:
            lat = sum(m["lat"] for m in c) / len(c)
            lon = sum(m["lon"] for m in c) / len(c)
            # the member closest to the middle, so the pin sits on the street
            best = min(c, key=lambda m: (m["lat"] - lat) ** 2 + (m["lon"] - lon) ** 2)
            merged = dict(best)
            merged["kind"] = min(m["kind"] for m in c)
            merged["en"] = next((m["en"] for m in c if m["en"]), "")
            merged["bn"] = next((m["bn"] for m in c if m["bn"]), "")
            merged["size"] = len(c)
            out.append(merged)
    return out


class Grid:
    def __init__(self, items, cell=0.02):
        self.cell = cell
        self.cells = defaultdict(list)
        for i, it in enumerate(items):
            self.cells[(int(it["lat"] / cell), int(it["lon"] / cell))].append(i)

    def near(self, lat, lon, reach=2):
        cy, cx = int(lat / self.cell), int(lon / self.cell)
        for dy in range(-reach, reach + 1):
            for dx in range(-reach, reach + 1):
                yield from self.cells.get((cy + dy, cx + dx), ())


def main():
    pbf = sys.argv[1]
    c = Collector()
    c.apply_file(pbf, locations=True, idx="flex_mem")
    print(f"collected {len(c.items)}", file=sys.stderr)

    areas = merge_nearby([i for i in c.items if i["kind"] <= 1], 1500)
    roads = merge_nearby([i for i in c.items if i["kind"] >= 3], 700)
    marks = merge_nearby([i for i in c.items if i["kind"] == 2], 250)
    places = areas + marks + roads

    big = [a for a in areas if a["kind"] == 0]
    small = [a for a in areas if a["kind"] == 1]
    big_grid, small_grid = Grid(big), Grid(small)

    ctx, ctx_index = [], {}

    def ctx_id(a):
        k = (a["en"], a["bn"])
        if k not in ctx_index:
            ctx_index[k] = len(ctx)
            ctx.append([a["en"], a["bn"]])
        return ctx_index[k]

    def nearest(it, pool, grid, limit):
        best, best_d = None, limit
        for i in grid.near(it["lat"], it["lon"]):
            a = pool[i]
            if a is it or key(a) == key(it):
                continue
            d = dist_m(it, a)
            if d < best_d:
                best, best_d = a, d
        return best

    rows = []
    for it in places:
        # A big area needs no context ("Gulshan" under "Gulshan 2" only confuses).
        s = nearest(it, small, small_grid, 1200) if it["kind"] != 0 else None
        b = nearest(it, big, big_grid, 4000) if it["kind"] != 0 else None
        if s and b and (key(b) in key(s) or key(s) in key(b)):
            s = None
        rows.append([
            it["en"], it["bn"], round(it["lon"] * 1e5), round(it["lat"] * 1e5), it["kind"],
            ctx_id(s) if s else -1, ctx_id(b) if b else -1,
        ])
    rows.sort(key=lambda r: (r[4], (r[0] or r[1]).lower()))

    out = Path(__file__).resolve().parent.parent / "public" / "data" / "places-dhaka.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"v": 1, "ctx": ctx, "p": rows}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    counts = defaultdict(int)
    for r in rows:
        counts[r[4]] += 1
    print(f"wrote {len(rows)} places ({dict(sorted(counts.items()))}), {len(ctx)} contexts -> {out} "
          f"({out.stat().st_size // 1024} KB)", file=sys.stderr)


if __name__ == "__main__":
    main()
