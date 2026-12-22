"""Build the static Pearl River Delta rent-atlas prototype.

Inputs are source snapshots in ./sources (rent reports, district outlines,
metro data). Outputs data/atlas.json and data/map-data.js.

This is intentionally a small, dependency-free build script.
"""

from __future__ import annotations

import html
import json
import math
import re
import sys
import bisect
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / "sources"
OUT = ROOT / "data"
MONTH = "2026-11"
MONTH_LABEL = "2026 年 9–11 月"
RETRIEVED = "2026-12-22"
UNIT = "元/㎡·月"


# key, full name, short name, adcode, report slug, has district boundaries
CITIES = [
    ("guangzhou", "广州市", "广州", 440100, "gz", True),
    ("shenzhen", "深圳市", "深圳", 440300, "sz", True),
    ("foshan", "佛山市", "佛山", 440600, "fs", True),
    ("dongguan", "东莞市", "东莞", 441900, "dg", False),
    ("zhuhai", "珠海市", "珠海", 440400, "zh", True),
    ("huizhou", "惠州市", "惠州", 441300, "huizhou", True),
    ("zhongshan", "中山市", "中山", 442000, "zhongshan", False),
    ("jiangmen", "江门市", "江门", 440700, "jm", True),
    ("zhaoqing", "肇庆市", "肇庆", 441200, "zq", True),
    ("qingyuan", "清远市", "清远", 441800, "qy", True),
    ("hongkong", "香港特别行政区", "香港", 810000, "hk", True),
    ("macau", "澳门特别行政区", "澳门", 820000, "mo", True),
]
BY_KEY = {c[0]: c for c in CITIES}
PRD_ADCODES = {c[3] for c in CITIES}

# OSM town names that differ from the names used by the rent page/report.
TOWN_NAME_ALIASES = {
    "莞城街道": "莞城区",
    "南城街道": "南城区",
    "东城街道": "东城区",
    "万江街道": "万江区",
    "东区街道": "东区",
    "南区街道": "南区",
    "西区街道": "西区",
    "石岐街道": "石岐区",
    "中山港街道": "火炬开发区",
    "南朗街道": "南朗镇",
    "民众街道": "民众镇",
    "五桂山街道": "五桂山",
}

# Extra 3-month town pages used to complete Zhongshan (not in its city top list).
EXTRA_RENT_FILES = {
    "zhongshan": [
        "district-XL-zhongshan.html",
        "district-MZ-zhongshan.html",
        "district-FS-zhongshan.html",
    ]
}


def _transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y
    ret += 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * math.pi) + 40.0 * math.sin(y / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * math.pi) + 320.0 * math.sin(y * math.pi / 30.0)) * 2.0 / 3.0
    return ret


def _transform_lng(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y
    ret += 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * math.pi) + 40.0 * math.sin(x / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * math.pi) + 300.0 * math.sin(x / 30.0 * math.pi)) * 2.0 / 3.0
    return ret


def gcj02_to_wgs84(lng: float, lat: float) -> tuple[float, float]:
    """Approximate GCJ-02 -> WGS-84, good enough for a visual prototype."""
    dlat = _transform_lat(lng - 105.0, lat - 35.0)
    dlng = _transform_lng(lng - 105.0, lat - 35.0)
    radlat = lat / 180.0 * math.pi
    magic = math.sin(radlat)
    magic = 1 - 0.00669342162296594323 * magic * magic
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((6378245.0 * (1 - 0.00669342162296594323)) / (magic * sqrtmagic) * math.pi)
    dlng = (dlng * 180.0) / (6378245.0 / sqrtmagic * math.cos(radlat) * math.pi)
    return (lng * 2 - (lng + dlng), lat * 2 - (lat + dlat))


def round_lnglat(lng: float, lat: float) -> list[float]:
    wlng, wlat = gcj02_to_wgs84(float(lng), float(lat))
    return [round(wlng, 5), round(wlat, 5)]


RENT_COLOR_STOPS = [
    "#EFF7FB", "#DDEDF7", "#C5E0F0", "#A8CEE5", "#82B6D6", "#5D9AC4",
    "#3E80AF", "#286A98", "#19567F", "#0E4269", "#072F50", "#031C34",
]


def hex_to_rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip("#")
    return int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16)


def color_at(stops: list[str], t: float) -> str:
    t = max(0.0, min(1.0, t))
    position = t * (len(stops) - 1)
    index = min(int(position), len(stops) - 2)
    local = position - index
    a, b = hex_to_rgb(stops[index]), hex_to_rgb(stops[index + 1])
    rgb = [round(a[i] + (b[i] - a[i]) * local) for i in range(3)]
    return "#%02X%02X%02X" % tuple(rgb)


def convert_coords(coords):
    if coords and isinstance(coords[0], (int, float)):
        return round_lnglat(coords[0], coords[1])
    return [convert_coords(c) for c in coords]


def convert_geometry(geom: dict) -> dict:
    return {"type": geom["type"], "coordinates": convert_coords(geom["coordinates"])}


def walk_coords(coords):
    if coords and isinstance(coords[0], (int, float)):
        yield coords
        return
    for c in coords:
        yield from walk_coords(c)


def geometry_bounds(geom: dict) -> list[list[float]]:
    pts = list(walk_coords(geom["coordinates"]))
    lngs = [p[0] for p in pts]
    lats = [p[1] for p in pts]
    return [[min(lats), min(lngs)], [max(lats), max(lngs)]]


def strip_row(row_html: str) -> str:
    text = html.unescape(re.sub(r"<[^>]+>", " ", row_html))
    return re.sub(r"\s+", " ", text).strip()


def parse_rent_report(path: Path) -> tuple[list[dict], str]:
    text = path.read_text(encoding="utf-8", errors="replace")
    month_match = re.search(r"时间：\s*(\d{4})\s*年\s*(\d{1,2})\s*月", strip_row(text))
    month = f"{month_match.group(1)}-{int(month_match.group(2)):02d}" if month_match else ""
    rows = re.findall(r"<tr[\s\S]*?</tr>", text)
    active = False
    result: list[dict] = []
    for row in rows:
        text_row = strip_row(row)
        if "元/月/㎡" in text_row and ("排名" in text_row or "平均单价" in text_row):
            active = True
            result = []
            continue
        if not active:
            continue
        cleaned = re.sub(r"\s+", " ", text_row.replace("-->", " ")).strip()
        match = re.match(r"^(\d+)\s+(\S+)\s+([0-9]+(?:\.[0-9]+)?)\s+([+-]?[0-9.]+)%$", cleaned)
        if match:
            result.append(
                {
                    "rank": int(match.group(1)),
                    "name": match.group(2),
                    "rent": float(match.group(3)),
                    "mom": float(match.group(4)),
                }
            )
        elif result:
            break
    return result, month


def parse_mobile_rank(path: Path) -> tuple[list[dict], float | None, str]:
    """Parse the three-month ranking table on a mobile city rent page."""
    raw = path.read_text(encoding="utf-8", errors="replace")
    text = strip_row(raw)
    average_match = re.search(
        r"平均房租\s*[（(]\s*近\s*3\s*个月\s*[)）]\s*([0-9]+(?:\.[0-9]+)?|--)", text
    )
    average = float(average_match.group(1)) if average_match and average_match.group(1) != "--" else None
    period_match = re.search(r'title="([^"]*挂牌)"', raw)
    period = html.unescape(period_match.group(1)) if period_match else ""
    rows: list[dict] = []
    for tr in re.findall(r"<tr[\s\S]*?</tr>", raw):
        if 'href="/district/' not in tr:
            continue
        tr = re.sub(r"<!--.*?-->", " ", tr, flags=re.S)
        cells = [strip_row(cell) for cell in re.findall(r"<td[\s\S]*?</td>", tr)]
        if len(cells) < 4:
            continue
        rank_match = re.match(r"(\d+)", cells[0])
        rent_match = re.search(r"[0-9]+(?:\.[0-9]+)?", cells[2])
        if not rank_match or not rent_match:
            continue
        mom_match = re.search(r"([+-]?[0-9]+(?:\.[0-9]+)?)%", cells[3])
        rows.append(
            {
                "rank": int(rank_match.group(1)),
                "name": cells[1],
                "rent": float(rent_match.group(0)),
                "mom": float(mom_match.group(1)) if mom_match else None,
                "estimated": False,
            }
        )
    return rows, average, period


def parse_extra_district(path: Path) -> tuple[str, float | None]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    title_match = re.search(r"<title>(.*?)</title>", raw)
    title = html.unescape(title_match.group(1)) if title_match else ""
    name = re.split(r"最新房租|房租（|房租\(", title, maxsplit=1)[0].strip()
    text = strip_row(raw)
    match = re.search(
        r"平均房租\s*[（(]\s*近\s*3\s*个月\s*[)）]\s*([0-9]+(?:\.[0-9]+)?|--)", text
    )
    value = float(match.group(1)) if match and match.group(1) != "--" else None
    return name, value


def point_in_geometry(lng: float, lat: float, geometry: dict) -> bool:
    polygons = (
        [geometry["coordinates"]]
        if geometry["type"] == "Polygon"
        else geometry["coordinates"]
        if geometry["type"] == "MultiPolygon"
        else []
    )
    point = (lng, lat)
    for polygon in polygons:
        if not polygon or len(polygon[0]) < 4:
            continue
        if not point_in_ring(point, polygon[0]):
            continue
        if any(point_in_ring(point, hole) for hole in polygon[1:]):
            continue
        return True
    return False


def haversine_km(a_lng: float, a_lat: float, b_lng: float, b_lat: float) -> float:
    radius = 6371.0088
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    dp = p2 - p1
    dl = math.radians(b_lng - a_lng)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * radius * math.asin(min(1.0, math.sqrt(h)))


def polyline_length_km(coords: list[list[float]]) -> float:
    return sum(
        haversine_km(a[0], a[1], b[0], b[1]) for a, b in zip(coords, coords[1:])
    )


def normalize_transfer_name(name: str) -> str:
    return (
        name.replace("（城际）", "")
        .replace("(城际)", "")
        .replace("站", "")
        .strip()
    )


def nearest_city(city_features: list[dict], lng: float, lat: float) -> dict:
    return min(
        city_features,
        key=lambda feature: haversine_km(
            lng, lat, feature["properties"]["center"][0], feature["properties"]["center"][1]
        ),
    )


def normalize_endpoints(a: str, b: str) -> tuple[str, str]:
    return (a, b) if a <= b else (b, a)


def stitch_paths(segments: list[list[tuple[float, float]]]) -> list[list[tuple[float, float]]]:
    """Join unordered OSM way fragments end-to-end into continuous paths."""
    remaining = [list(seg) for seg in segments if len(seg) >= 2]
    paths: list[list[tuple[float, float]]] = []
    while remaining:
        current = remaining.pop(0)
        while True:
            joined = False
            if current[0] != current[-1]:
                for index, segment in enumerate(remaining):
                    if current[-1] == segment[0]:
                        current = current[:-1] + segment
                    elif current[-1] == segment[-1]:
                        current = current[:-1] + list(reversed(segment))
                    elif current[0] == segment[-1]:
                        current = segment[:-1] + current
                    elif current[0] == segment[0]:
                        current = list(reversed(segment))[:-1] + current
                    else:
                        continue
                    remaining.pop(index)
                    joined = True
                    break
            if not joined:
                break
        paths.append(current)
    return paths


def simplify_rdp(points: list[tuple[float, float]], epsilon: float) -> list[tuple[float, float]]:
    """Small iterative Ramer-Douglas-Peucker pass for geometry display."""
    if len(points) < 3 or epsilon <= 0:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        start, end = stack.pop()
        ax, ay = points[start]
        bx, by = points[end]
        dx, dy = bx - ax, by - ay
        denom = dx * dx + dy * dy
        farthest, farthest_index = 0.0, -1
        for index in range(start + 1, end):
            px, py = points[index]
            if denom == 0:
                distance = math.hypot(px - ax, py - ay)
            else:
                distance = abs(dy * (px - ax) - dx * (py - ay)) / math.sqrt(denom)
            if distance > farthest:
                farthest, farthest_index = distance, index
        if farthest > epsilon and farthest_index > 0:
            keep[farthest_index] = True
            stack.append((start, farthest_index))
            stack.append((farthest_index, end))
    return [point for point, wanted in zip(points, keep) if wanted]


def ring_area(ring: list[tuple[float, float]]) -> float:
    return abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:]))) / 2


def ring_center(ring: list[tuple[float, float]]) -> list[float]:
    area = 0.0
    cx = cy = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        cross = x1 * y2 - x2 * y1
        area += cross
        cx += (x1 + x2) * cross
        cy += (y1 + y2) * cross
    if abs(area) < 1e-12:
        return [round(sum(p[0] for p in ring) / len(ring), 5), round(sum(p[1] for p in ring) / len(ring), 5)]
    return [round(cx / (3 * area), 5), round(cy / (3 * area), 5)]


def point_in_ring(point: tuple[float, float], ring: list[tuple[float, float]]) -> bool:
    x, y = point
    inside = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def osm_segment(member: dict) -> list[tuple[float, float]]:
    return [(round(point["lon"], 6), round(point["lat"], 6)) for point in member.get("geometry", [])]


def osm_boundary_geometry(relation: dict) -> tuple[dict, list[float]] | None:
    """Turn an Overpass relation with member geometry into a Polygon/MultiPolygon."""
    members = relation.get("members", [])
    outer = [osm_segment(m) for m in members if m.get("type") == "way" and m.get("role") == "outer"]
    inner = [osm_segment(m) for m in members if m.get("type") == "way" and m.get("role") == "inner"]
    outer_rings = [p for p in stitch_paths(outer) if len(p) >= 4 and p[0] == p[-1]]
    inner_rings = [p for p in stitch_paths(inner) if len(p) >= 4 and p[0] == p[-1]]
    if not outer_rings:
        return None
    outer_rings = [simplify_rdp(ring, 0.00015) for ring in outer_rings]
    # RDP keeps both endpoints, so the rings stay closed.
    outer_rings = [ring if ring[0] == ring[-1] else ring + [ring[0]] for ring in outer_rings]
    polygons = [[[(round(x, 5), round(y, 5)) for x, y in ring]] for ring in outer_rings]
    for hole in inner_rings:
        sample = hole[0]
        candidates = [
            (ring_area(polygon[0]), index)
            for index, polygon in enumerate(polygons)
            if point_in_ring(sample, polygon[0])
        ]
        if candidates:
            _, index = min(candidates)
            polygons[index].append([(round(x, 5), round(y, 5)) for x, y in simplify_rdp(hole, 0.00015)])
    if len(polygons) == 1:
        geometry = {"type": "Polygon", "coordinates": [[list(p) for p in ring] for ring in polygons[0]]}
    else:
        geometry = {"type": "MultiPolygon", "coordinates": [[[list(p) for p in ring] for ring in polygon] for polygon in polygons]}
    largest = max(outer_rings, key=ring_area)
    return geometry, ring_center(largest)


def osm_route_paths(relation: dict) -> list[list[list[float]]]:
    segments = []
    for member in relation.get("members", []):
        if member.get("type") != "way" or not member.get("geometry"):
            continue
        if member.get("role") in {"platform", "stop", "station"}:
            continue
        segments.append(osm_segment(member))
    output = []
    for path in stitch_paths(segments):
        simplified = simplify_rdp(path, 0.00035)
        output.append([[round(x, 5), round(y, 5)] for x, y in simplified])
    return output


def display_line_name(name: str, city_short: str) -> str:
    if name.startswith("地铁") or name.startswith("轨道交通"):
        return city_short + name
    if name.startswith(("广州", "深圳", "佛山", "东莞", "广佛", "南海", "坪山")):
        return name
    return city_short + name


def line_badge(source_name: str) -> str:
    paren = re.search(r"\((.*?)\)", source_name)
    base = re.sub(r"\([^)]*\)", "", source_name).strip()
    base = base.replace("地铁", "").replace("轨道交通", "")
    base = re.sub(r"(\d+)号线支线", r"\1支", base)
    base = re.sub(r"(\d+)号线", r"\1", base)
    base = base.replace("南海有轨电车", "南海").replace("坪山云巴", "云巴")
    base = base.replace("线", "").strip()
    if paren and re.fullmatch(r"\d+号线", paren.group(1)):
        base += "/" + paren.group(1).replace("号线", "")
    return base or source_name


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    OUT.mkdir(exist_ok=True)
    city_short_to_key = {short: key for key, _name, short, _adcode, _slug, _hd in CITIES}
    city_key_to_short = {key: short for key, _name, short, _adcode, _slug, _hd in CITIES}

    # --- city boundaries, centroids and bounds -----------------------------
    guangdong = json.loads((SOURCES / "boundaries" / "guangdong-cities.json").read_text(encoding="utf-8"))
    raw_city_features = {int(f["properties"]["adcode"]): f for f in guangdong["features"]}
    for special_key in ("hongkong", "macau"):
        extra = json.loads(
            (SOURCES / "boundaries" / f"{special_key}-city.json").read_text(encoding="utf-8")
        )["features"][0]
        raw_city_features[int(extra["properties"]["adcode"])] = extra
    city_features = []
    for key, name, short, adcode, _slug, has_districts in CITIES:
        raw = raw_city_features[adcode]
        geom = convert_geometry(raw["geometry"])
        center_gcj = raw["properties"].get("centroid") or raw["properties"].get("center")
        center = round_lnglat(center_gcj[0], center_gcj[1])
        props = {
            "key": key,
            "name": name,
            "short": short,
            "adcode": adcode,
            "hasDistrictRent": has_districts,
            "rentLevel": "district" if has_districts else "town",
            "center": center,
            "bounds": geometry_bounds(geom),
        }
        city_features.append({"type": "Feature", "properties": props, "geometry": geom})

    # --- full-coverage rent ranking (3-month average) ----------------------
    special_rents = json.loads((SOURCES / "rent_special.json").read_text(encoding="utf-8"))
    reports: dict[str, dict] = {}
    for key, name, short, adcode, slug, _has_districts in CITIES:
        if key in special_rents:
            special = special_rents[key]
            rows = [
                {
                    "rank": None,
                    "name": row["name"],
                    "rent": row["rent"],
                    "mom": None,
                    "estimated": False,
                }
                for row in special["rows"]
            ]
            reports[key] = {
                "city": short,
                "cityName": name,
                "url": special["sourceUrl"],
                "sourceName": special["sourceName"],
                "displayPeriod": special["displayPeriod"],
                "rentNote": special["rentNote"],
                "dataNote": special["dataNote"],
                "rows": rows,
                "reportedCount": len(rows),
                "average": special["average"],
                "periodLabel": special["displayPeriod"],
            }
            print(f"{short}: {len(rows)} special districts, reference average {special['average']}")
            continue
        rows, average, period = parse_mobile_rank(SOURCES / "rent3m" / f"{key}.html")
        if not rows or average is None:
            raise SystemExit(f"{key}: mobile rent ranking is missing")
        reports[key] = {
            "city": short,
            "cityName": name,
            "url": f"https://m.creprice.cn/city/{slug}.html?type=lease",
            "rows": rows,
            "reportedCount": len(rows),
            "average": average,
            "periodLabel": period or "2026年9月~2026年11月（挂牌）",
            "sourceName": "中国房价行情",
            "displayPeriod": MONTH_LABEL,
            "rentNote": "近 3 个月均值",
            "dataNote": "近 3 个月平均挂牌租金，非成交价。",
        }
        print(f"{short}: {len(rows)} ranked units, city average {average}")

    for city_key, filenames in EXTRA_RENT_FILES.items():
        known = {row["name"] for row in reports[city_key]["rows"]}
        for filename in filenames:
            name, value = parse_extra_district(SOURCES / "rent3m" / "extra" / filename)
            if value is None:
                continue
            if name not in known:
                reports[city_key]["rows"].append(
                    {"rank": None, "name": name, "rent": value, "mom": None, "estimated": False}
                )
                print(f"[extra] {reports[city_key]['city']} {name}: {value}")

    # --- rent features: all 48 districts + all 55 towns in the two town-level cities
    district_features: list[dict] = []
    for key, name, short, adcode, _slug, has_districts in CITIES:
        if not has_districts:
            continue
        rent_by_name = {row["name"]: row for row in reports[key]["rows"]}
        boundary = json.loads((SOURCES / "boundaries" / f"{key}.json").read_text(encoding="utf-8"))
        for feat in boundary["features"]:
            p = feat["properties"]
            district_name = p["name"]
            rent_info = rent_by_name.get(district_name)
            estimated = rent_info is None
            if estimated:
                rent_info = {
                    "rent": reports[key]["average"],
                    "mom": None,
                    "rank": None,
                }
            geometry = convert_geometry(feat["geometry"])
            center_gcj = p.get("centroid") or p.get("center")
            center = round_lnglat(center_gcj[0], center_gcj[1]) if center_gcj else None
            district_features.append(
                {
                    "type": "Feature",
                    "properties": {
                        "name": district_name,
                        "adcode": int(p.get("adcode")) if p.get("adcode") else None,
                        "cityKey": key,
                        "city": short,
                        "cityName": name,
                        "cityAdcode": adcode,
                        "level": "district",
                        "rent": rent_info["rent"],
                        "mom": rent_info["mom"],
                        "rank": rent_info["rank"],
                        "estimated": estimated,
                        "center": center,
                    },
                    "geometry": geometry,
                }
            )

    town_relations: dict[str, dict] = {}
    for path in sorted((SOURCES / "towns").glob("*.json")):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            print(f"[warn] unusable town file: {path.name}")
            continue
        for element in raw.get("elements", []):
            if element.get("type") == "relation" and element.get("tags", {}).get("boundary") == "administrative":
                town_relations[str(element["id"])] = element

    for relation_id, relation in town_relations.items():
        osm_name = relation.get("tags", {}).get("name", "")
        report_name = TOWN_NAME_ALIASES.get(osm_name, osm_name.replace("街道", ""))
        parsed = osm_boundary_geometry(relation)
        if parsed is None:
            print(f"[warn] can't assemble town polygon {relation_id} {osm_name}")
            continue
        geometry, center = parsed
        city_feature = None
        for candidate in city_features:
            if point_in_geometry(center[0], center[1], candidate["geometry"]):
                city_feature = candidate
                break
        if city_feature is None:
            city_feature = nearest_city(city_features, center[0], center[1])
        p = city_feature["properties"]
        city_key = p["key"]
        rent_by_name = {row["name"]: row for row in reports[city_key]["rows"]}
        rent_info = rent_by_name.get(report_name)
        estimated = rent_info is None
        if estimated:
            rent_info = {
                "rent": reports[city_key]["average"],
                "mom": None,
                "rank": None,
            }
        district_features.append(
            {
                "type": "Feature",
                "properties": {
                    "name": report_name,
                    "adcode": None,
                    "cityKey": city_key,
                    "city": p["short"],
                    "cityName": p["name"],
                    "cityAdcode": p["adcode"],
                    "level": "town",
                    "rent": rent_info["rent"],
                    "mom": rent_info["mom"],
                    "rank": rent_info["rank"],
                    "estimated": estimated,
                    "center": center,
                    "boundaryName": osm_name,
                },
                "geometry": geometry,
            }
        )

    for feature in district_features:
        hp = feature["properties"]
        hp["fid"] = f'{hp["cityKey"]}:{hp["name"]}'

    feature_names = {(f["properties"]["cityKey"], f["properties"]["name"]) for f in district_features}
    unmatched = {
        key: [row["name"] for row in reports[key]["rows"] if (key, row["name"]) not in feature_names]
        for key in reports
    }
    unmatched = {key: names for key, names in unmatched.items() if names}
    print(f"[rent] {len(district_features)} area polygons; unmatched report rows: {unmatched}")

    # --- metro lines and stations from the AMap subway snapshot -----------
    metro_sources = [
        ("guangzhou", "广州"),
        ("shenzhen", "深圳"),
        ("foshan", "佛山"),
        ("dongguan", "东莞"),
    ]
    lines_by_key = {}
    station_map = {}
    # Keep station names tied to their geographic city, independent of which
    # city's AMap feed first supplied the station (cross-city lines share stations).
    fallback_colors = ["#D2633B", "#3A6B73", "#BA8A3C", "#72608E", "#5C7C57", "#A34F65"]
    raw_station_entries = 0
    for file_key, short in metro_sources:
        raw = json.loads((SOURCES / "metro" / f"{file_key}.json").read_text(encoding="utf-8"))
        for line in raw["l"]:
            stations_here = [s for s in line.get("st", []) if s.get("sl")]
            if not stations_here:
                continue
            raw_station_entries += len(stations_here)
            lname = line.get("kn") or line.get("ln") or "未命名线路"
            coords = []
            for s in stations_here:
                lng_s, lat_s = s["sl"].split(",")
                coords.append(round_lnglat(float(lng_s), float(lat_s)))
            raw_coords = list(coords)
            first_name, last_name = stations_here[0].get("n", ""), stations_here[-1].get("n", "")
            e1, e2 = normalize_endpoints(first_name, last_name)
            dedupe_key = (lname, e1, e2)
            if dedupe_key in lines_by_key:
                existing = lines_by_key[dedupe_key]
                if short not in existing["alsoCities"]:
                    existing["alsoCities"].append(short)
                continue
            display = display_line_name(lname, short)
            color_raw = (line.get("cl") or "").strip().lstrip("#")
            if not re.fullmatch(r"[0-9A-Fa-f]{6}", color_raw):
                color_raw = fallback_colors[len(lines_by_key) % len(fallback_colors)].lstrip("#")
            if str(line.get("lo", "0")) == "1" and coords and coords[0] != coords[-1]:
                coords.append(coords[0])
            stops = [
                {"name": s.get("n", "未命名站点"), "lng": c[0], "lat": c[1]}
                for s, c in zip(stations_here, raw_coords)
            ]
            lines_by_key[dedupe_key] = {
                "name": display,
                "sourceName": lname,
                "badge": line_badge(lname),
                "city": short,
                "alsoCities": [],
                "color": "#" + color_raw.upper(),
                "coords": coords,
                "from": first_name,
                "to": last_name,
                "stops": stops,
                "lengthKm": round(polyline_length_km(coords), 1),
            }
            for s, coord in zip(stations_here, raw_coords):
                skey = (round(coord[1], 5), round(coord[0], 5))
                entry = station_map.get(skey)
                if entry is None:
                    entry = {
                        "name": s.get("n", "未命名站点"),
                        "city": short,
                        "cityKey": city_short_to_key.get(short),
                        "lines": [],
                        "lat": coord[1],
                        "lng": coord[0],
                    }
                    station_map[skey] = entry
                if display not in entry["lines"]:
                    entry["lines"].append(display)

    lines = list(lines_by_key.values())
    ridership_path = SOURCES / "metro_ridership.json"
    ridership_data = json.loads(ridership_path.read_text(encoding="utf-8")) if ridership_path.exists() else {}
    ridership_by_line = ridership_data.get("byLine", {})
    for line in lines:
        entry = ridership_by_line.get(line["name"])
        line["ridershipDailyWan"] = entry["dailyWan"] if entry else None
        line["ridershipSource"] = entry["source"] if entry else None
    stations = sorted(station_map.values(), key=lambda s: (s["city"], s["name"], s["lat"]))
    coord_to_station = {(round(s["lat"], 5), round(s["lng"], 5)): s for s in stations}
    for index, station in enumerate(stations):
        station["id"] = index
        station["intercityLines"] = []
        cf = next(
            (candidate for candidate in city_features if point_in_geometry(station["lng"], station["lat"], candidate["geometry"])),
            None,
        ) or nearest_city(city_features, station["lng"], station["lat"])
        station["cityKey"] = cf["properties"]["key"]
        station["city"] = cf["properties"]["short"]
    for line in lines:
        for stop in line["stops"]:
            station = coord_to_station.get((round(stop["lat"], 5), round(stop["lng"], 5)))
            if station:
                stop["stationId"] = station["id"]
    print(f"[metro] {len(lines)} unique lines, {len(stations)} unique stations, {raw_station_entries} raw entries")

    # --- station reference rent = the containing district/town average ----
    region_by_city: dict[str, list[dict]] = {}
    for feature in district_features:
        region_by_city.setdefault(feature["properties"]["cityKey"], []).append(feature)

    def region_for_point(city_key: str, lng: float, lat: float) -> dict | None:
        for feature in region_by_city.get(city_key, []):
            if point_in_geometry(lng, lat, feature["geometry"]):
                return feature
        return None

    unmatched_station_regions = []
    for station in stations:
        region = region_for_point(station["cityKey"], station["lng"], station["lat"])
        if region is None:
            unmatched_station_regions.append(station["name"])
            city_key = station["cityKey"]
            station["districtFid"] = None
            station["districtName"] = station["city"]
            station["rent"] = reports[city_key]["average"]
            station["rentEstimated"] = True
        else:
            rp = region["properties"]
            station["districtFid"] = rp["fid"]
            station["districtName"] = rp["name"]
            station["rent"] = rp["rent"]
            station["rentEstimated"] = rp["estimated"]
    print(f"[stations] unmatched regions: {unmatched_station_regions}")

    # --- intercity rail: geometry + ordered stops from OSM nodes ----------
    intercity_names = {
        "5456788": "广珠城际铁路",
        "6956265": "穗深城际铁路",
        "8398172": "广肇城际线",
        "9161560": "佛莞城际铁路",
        "11352868": "珠机城际铁路",
        "11672654": "广州东环城际线",
        "12927652": "琶莲城际线",
        "17641020": "广惠城际线",
        "18525948": "广佛南环城际线",
        "11948859": "广清城际铁路",
    }
    stop_tags = {}
    stops_path = SOURCES / "rail" / "stops.json"
    if stops_path.exists():
        stop_tags = {str(e["id"]): e for e in json.loads(stops_path.read_text(encoding="utf-8"))["elements"]}

    def city_of_point(lng: float, lat: float) -> dict:
        for candidate in city_features:
            if point_in_geometry(lng, lat, candidate["geometry"]):
                return candidate
        return nearest_city(city_features, lng, lat)

    intercity = []
    for relation_id, display_name in intercity_names.items():
        path = SOURCES / "rail" / f"{relation_id}.json"
        if not path.exists():
            continue
        try:
            relation = json.loads(path.read_text(encoding="utf-8"))["elements"][0]
        except (json.JSONDecodeError, KeyError, IndexError):
            continue
        paths = osm_route_paths(relation)
        if not paths:
            continue
        tags = relation.get("tags", {})
        stops = []
        for member in relation.get("members", []):
            if member.get("type") != "node":
                continue
            node = stop_tags.get(str(member.get("ref")))
            if not node or not node.get("tags", {}).get("name"):
                continue
            stop_name = node["tags"]["name"]
            if stops and stops[-1]["name"] == stop_name:
                continue
            lat, lng = float(node["lat"]), float(node["lon"])
            cf = city_of_point(lng, lat)
            stop = {
                "name": stop_name,
                "lat": round(lat, 5),
                "lng": round(lng, 5),
                "cityKey": cf["properties"]["key"],
                "city": cf["properties"]["short"],
            }
            region = region_for_point(stop["cityKey"], stop["lng"], stop["lat"])
            if region is not None:
                rp = region["properties"]
                stop.update(
                    {
                        "districtFid": rp["fid"],
                        "districtName": rp["name"],
                        "rent": rp["rent"],
                        "rentEstimated": rp["estimated"],
                    }
                )
            else:
                stop.update(
                    {
                        "districtFid": None,
                        "districtName": stop["city"],
                        "rent": reports[stop["cityKey"]]["average"],
                        "rentEstimated": True,
                    }
                )
            stops.append(stop)
        served = {stop["cityKey"] for stop in stops}
        if not stops:
            for way_path in paths:
                for lng, lat in way_path[:: max(1, len(way_path) // 20)]:
                    served.add(city_of_point(lng, lat)["properties"]["key"])
        intercity.append(
            {
                "id": relation_id,
                "name": tags.get("name:zh") or display_name,
                "from": tags.get("from", ""),
                "to": tags.get("to", ""),
                "operator": tags.get("operator", ""),
                "paths": paths,
                "stops": stops,
                "cities": sorted(served),
                "lengthKm": round(sum(polyline_length_km(p) for p in paths), 1),
            }
        )

    # Link intercity stops to metro stations for cross-system transfers.
    station_by_name = {}
    for station in stations:
        station_by_name.setdefault(
            (station["cityKey"], normalize_transfer_name(station["name"])), []
        ).append(station)
    explicit_transfers = 0
    nearby_transfers = 0
    for rail in intercity:
        for stop in rail["stops"]:
            candidates = station_by_name.get(
                (stop["cityKey"], normalize_transfer_name(stop["name"])), []
            )
            match = candidates[0] if len(candidates) == 1 else None
            transfer_kind = "exact" if match is not None else None
            if match is None:
                same_city = [s for s in stations if s["cityKey"] == stop["cityKey"]]
                closest = min(
                    same_city,
                    key=lambda s: haversine_km(stop["lng"], stop["lat"], s["lng"], s["lat"]),
                    default=None,
                )
                if closest and haversine_km(stop["lng"], stop["lat"], closest["lng"], closest["lat"]) <= 0.8:
                    match = closest
                    transfer_kind = "nearby"
                    nearby_transfers += 1
            if match is not None:
                stop["metroStationId"] = match["id"]
                stop["metroTransferKind"] = transfer_kind
                if rail["name"] not in match["intercityLines"]:
                    match["intercityLines"].append(rail["name"])
                explicit_transfers += 1
    print(f"[intercity] {len(intercity)} lines; metro transfers {explicit_transfers} (nearby matched {nearby_transfers})")

    # --- publication-ready metadata ---------------------------------------
    sampled = [f for f in district_features if not f["properties"]["estimated"]]
    estimated = [f for f in district_features if f["properties"]["estimated"]]
    all_rent_values = [f["properties"]["rent"] for f in district_features]
    cutoff = 60.0
    high_cut = 200.0
    high_max = max(all_rent_values)
    low_sorted = sorted(v for v in all_rent_values if v <= cutoff)
    mid_sorted = sorted(v for v in all_rent_values if cutoff < v <= high_cut)
    high_sorted = sorted(v for v in all_rent_values if v > high_cut)

    def ranked_position(value: float, values: list[float]) -> float:
        left = bisect.bisect_left(values, value)
        right = bisect.bisect_right(values, value)
        return ((left + right - 1) / 2) / max(1, len(values) - 1)

    def rent_t(value: float) -> float:
        """Continuous colour position by rank inside three price groups.

        <=60 uses 0-54% of the ramp, 60-200 uses 55-71%, >200 (the HK group)
        uses 72-100%. The small gaps keep boundary values visually distinct.
        """
        if value <= cutoff:
            return 0.54 * ranked_position(value, low_sorted)
        if value <= high_cut:
            return 0.55 + 0.16 * ranked_position(value, mid_sorted)
        return 0.72 + 0.28 * ranked_position(value, high_sorted)

    for feature in district_features:
        hp = feature["properties"]
        hp["rentColor"] = color_at(RENT_COLOR_STOPS, rent_t(hp["rent"]))
    tick_values = [18, 22, 28, 80, 150, 320, 556]
    rent_ticks = [
        {
            "value": value,
            "label": f"{value:g}",
            "position": round(rent_t(value) * 100, 1),
        }
        for value in tick_values
    ]
    airports = json.loads((SOURCES / "airports.json").read_text(encoding="utf-8"))["items"]
    estimated_labels = [f'{f["properties"]["city"]}·{f["properties"]["name"]}' for f in estimated]
    town_features = [f for f in district_features if f["properties"]["level"] == "town"]
    district_only = [f for f in district_features if f["properties"]["level"] == "district"]

    coverage_note = (
        f"覆盖 {len(district_features)} 个区县/镇街/堂区：{len(sampled)} 个有公开数据；"
        f"{len(estimated)} 个暂无公开数据，暂用所在城市均值估算（虚线边界）："
        f"{'、'.join(estimated_labels)}。"
    )
    if unmatched:
        extras_note = "；".join(f"{city_key_to_short[key]}·{'、'.join(names)}" for key, names in unmatched.items())
        coverage_note += f" 报告列出的以下名称没有可匹配边界：{extras_note}。"
    coverage_note += "中山的东升镇已并入小榄镇，不单独上色；小榄镇保留其公开值。清远只公布 3 个区市县，其余 5 个用清远均值估算。"

    special_note = (
        "港澳口径与内地不同：香港为香港置业研究稿（引美联租金走势图）2025 年 7 月平均实用呎租，"
        "按 1 HKD=0.857106 CNY 折算，部分区为报道子区简单平均，黄大仙区用九龙平均，不是差估署官方分区数；"
        "澳门为统计暨普查局 2025 年第 3 季平均实用面积租金，用官方部分统计分区的代表值映射到堂区，"
        "按 1 MOP=0.832141 CNY 折算。详情见各区卡片来源。"
    )

    meta = {
        "title": "大湾区房租地图",
        "version": "0.5",
        "month": MONTH,
        "monthLabel": MONTH_LABEL,
        "periodLabel": "近 3 个月",
        "unit": UNIT,
        "retrievedAt": RETRIEVED,
        "generatedAt": RETRIEVED,
        "rentScale": {
            "type": "hybrid-continuous",
            "cutoff": cutoff,
            "highCut": high_cut,
            "max": high_max,
            "stops": RENT_COLOR_STOPS,
            "ticks": rent_ticks,
        },
        "missingColor": "#CBDADE",
        "coverage": {
            "cities": len(CITIES),
            "citiesWithRent": len({f["properties"]["cityKey"] for f in district_features}),
            "districtsWithRent": len(district_features),
            "districtLevelUnits": len(district_only),
            "townPolygons": len(town_features),
            "sampledUnits": len(sampled),
            "estimatedUnits": len(estimated),
            "estimatedNames": estimated_labels,
            "districtPolygons": len(district_features),
            "minRent": min(all_rent_values),
            "maxRent": max(all_rent_values),
            "metroLines": len(lines),
            "linesWithRidership": sum(1 for line in lines if line.get("ridershipDailyWan") is not None),
            "metroStations": len(stations),
            "metroCities": [short for _k, short in metro_sources],
            "intercityLines": len(intercity),
            "airports": len(airports),
        },
        "notes": [
            "内地房租为 2026 年 9–11 月（近 3 个月）平均挂牌租金，单位元/㎡·月，来自中国房价行情平台 2026-12-22 的公开页面。挂牌租金不等于成交价，也不等于政府统计。",
            coverage_note,
            special_note,
            "地铁线路与站点来自高德地图地铁图数据，仅作界面原型展示；城际铁路线位与站名来自 OpenStreetMap 的 route=railway 关系（ODbL）。正式发布前应替换为授权清晰的官方开放数据。",
            "2025 年线路日均客流只列有公开来源的线路（广州较完整，佛山及部分深圳、东莞线路；空白不补），面板排序使用日均客流，不用近似线位长度冒充官方客流强度。",
            "区县/堂区边界来自阿里云 DataV.GeoAtlas（GCJ-02 近似转换为 WGS-84）；东莞、中山镇街来自 OpenStreetMap；底图来自 OpenStreetMap（tile.openstreetmap.de）。地图视域只保留大湾区与清远，东侧裁切；机场为公开坐标的 7 个民用机场示意点。",
            "第三方平台数据未按开放数据许可发布。本原型只用于本地效果预览，公开再分发前需要确认来源与授权。",
        ],
    }
    data = {
        "meta": meta,
        "cities": {"type": "FeatureCollection", "features": city_features},
        "districts": {"type": "FeatureCollection", "features": district_features},
        "lines": lines,
        "stations": stations,
        "intercity": intercity,
        "reports": reports,
        "airports": airports,
    }
    (OUT / "atlas.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    js = "window.RENT_ATLAS_DATA = " + json.dumps(data, ensure_ascii=False, separators=(",", ":")) + ";\n"
    (OUT / "map-data.js").write_text(js, encoding="utf-8")
    print(f"[meta] {meta['coverage']}")
    print(f"[out] {OUT / 'map-data.js'} ({len(js.encode('utf-8')):,} bytes)")


if __name__ == "__main__":
    main()
