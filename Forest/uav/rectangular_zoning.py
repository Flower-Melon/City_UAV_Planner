"""Deterministic rectangular task zones from normalized fire detections.

Recursive axis cuts tile the unit square. A bounded beam search prefers small
fire task areas and compact groups, with a cost for unnecessary subdivisions.
This module uses only the standard library; it does not infer fire severity.
"""

from collections import Counter
from itertools import combinations
import math


RULE_VERSION = "rect-fire-v2-adaptive"
DEFAULT_ZONE_PENALTY = 0.08
PRECISION = 6
EPS = 1e-9


def rectangle(coordinates):
    if not isinstance(coordinates, list) or len(coordinates) != 4:
        raise ValueError("Each zone must have four rectangle corners")
    if any(len(p) != 2 or any(isinstance(v, bool) or not isinstance(v, (int, float))
                             or not math.isfinite(v) or not 0 <= v <= 1 for v in p)
           for p in coordinates):
        raise ValueError("Coordinates must be finite normalized pairs")
    xs, ys = zip(*coordinates)
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    if x1 <= x0 or y1 <= y0:
        raise ValueError("Rectangle must have positive area")
    if coordinates != [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]:
        raise ValueError("Rectangle corners must be clockwise from top left")
    return x0, y0, x1, y1


def area(bounds):
    return (bounds[2] - bounds[0]) * (bounds[3] - bounds[1])


def intersection(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(
        0, min(a[3], b[3]) - max(a[1], b[1]))


def contains(bounds, point):
    # Shared edges are legal; the generator keeps fire centers off cut lines.
    return bounds[0] <= point[0] <= bounds[2] and bounds[1] <= point[1] <= bounds[3]


def validate_partition(zones, expected_points=None, fire_boxes=None, max_zones=5):
    """Independently check geometry, full coverage, and unique point ownership."""
    if not isinstance(zones, list) or not 1 <= len(zones) <= max_zones:
        raise ValueError("Zone count must be between one and max_zones")
    if len({z['id'] for z in zones}) != len(zones):
        raise ValueError("Zone IDs must be unique")
    bounds = [rectangle(z['coordinates']) for z in zones]
    for a, b in combinations(bounds, 2):
        if intersection(a, b) > EPS:
            raise ValueError("Rectangles overlap")
    if abs(sum(map(area, bounds)) - 1) > 1e-7:
        raise ValueError("Rectangles do not cover the full image")
    actual = []
    for zone, box in zip(zones, bounds):
        points = zone['fire_points']
        risk = zone['risk_level']
        if risk not in {'High', 'Low', 'Monitor'}:
            raise ValueError("Unknown risk level")
        if (risk == 'Monitor') != (len(points) == 0):
            raise ValueError("Risk level and fire points disagree")
        for point in points:
            if len(point) != 2 or any(not math.isfinite(v) for v in point):
                raise ValueError("Invalid fire point")
            if not contains(box, point):
                raise ValueError("Fire point outside owning zone")
            if sum(contains(other, point) for other in bounds) != 1:
                raise ValueError("Fire point belongs to multiple zones")
            actual.append(tuple(point))
        if risk == 'Monitor' and fire_boxes:
            if any(intersection(box, fire_box) > EPS for fire_box in fire_boxes):
                raise ValueError("Monitor intersects a detected fire bounding box")
    if expected_points is not None and Counter(actual) != Counter(map(tuple, expected_points)):
        raise ValueError("Detected fire points were lost or duplicated")
    return {'rectangle_valid': True, 'no_overlap': True, 'full_coverage': True,
            'unique_fire_assignment': True, 'monitor_excludes_detected_fire': True}


def build_zones(detections, max_zones=5, min_side=0.10, min_area=0.025,
                padding=0.035, beam_width=12, zone_penalty=DEFAULT_ZONE_PENALTY,
                diagnostics=None):
    """detections: fire-only dicts containing point and normalized bbox.

    Cuts never cross a fire bbox or a fire center. A Monitor rectangle therefore
    contains neither a detected center nor any part of a detected fire bbox.
    High is a transparent heuristic: >=3 nearby fires, >=5 fires, or total fire
    bbox area >=0.8% of the image. Confidence is not a severity measurement.
    max_zones is an upper bound. Each extra rectangle costs zone_penalty in the
    objective (default equivalent to 8% of frame area). Compare all feasible
    counts, preferring fewer rectangles on ties, rather than filling the budget.
    """
    if not 1 <= max_zones <= 5:
        raise ValueError('max_zones must be between 1 and 5')
    if not 0 < min_side <= 0.5 or not 0 < min_area <= 0.5:
        raise ValueError('Invalid minimum zone size')
    if not math.isfinite(zone_penalty) or zone_penalty < 0:
        raise ValueError('zone_penalty must be finite and nonnegative')
    points = [tuple(d['point']) for d in detections]
    boxes = [tuple(d['bbox']) for d in detections]
    root = (0.0, 0.0, 1.0, 1.0)
    total = max(1, len(points))
    info_cache, split_cache = {}, {}

    def info(bounds):
        if bounds not in info_cache:
            ids = tuple(i for i, point in enumerate(points) if contains(bounds, point))
            if ids:
                mx = sum(points[i][0] for i in ids) / len(ids)
                my = sum(points[i][1] for i in ids) / len(ids)
                spread = sum((points[i][0]-mx)**2 + (points[i][1]-my)**2 for i in ids) / total
                loss = area(bounds) + 0.7 * spread
            else:
                loss = 0.0
            info_cache[bounds] = ids, loss
        return info_cache[bounds]

    def splits(bounds):
        if bounds in split_cache:
            return split_cache[bounds]
        ids, _ = info(bounds)
        options = []
        if not ids:
            split_cache[bounds] = options
            return options
        for axis in (0, 1):
            candidates = set()
            positions = sorted({points[i][axis] for i in ids})
            for left, right in zip(positions, positions[1:]):
                candidates.add(round((left + right)/2, PRECISION))
            for i in ids:
                candidates.add(round(max(bounds[axis], boxes[i][axis] - padding), PRECISION))
                candidates.add(round(min(bounds[axis+2], boxes[i][axis+2] + padding), PRECISION))
            for cut in sorted(candidates):
                if cut - bounds[axis] < min_side or bounds[axis+2] - cut < min_side:
                    continue
                # Rounding cannot place a center on a shared edge.
                if any(abs(points[i][axis] - cut) <= EPS or
                       boxes[i][axis] + EPS < cut < boxes[i][axis+2] - EPS for i in ids):
                    continue
                left, right = list(bounds), list(bounds)
                left[axis+2], right[axis] = cut, cut
                pair = (tuple(left), tuple(right))
                if min(map(area, pair)) >= min_area:
                    options.append(pair)
        split_cache[bounds] = options
        return options

    def score(state):
        return sum(info(b)[1] for b in state) + zone_penalty * (len(state)-1)

    def describe(state):
        return {'zone_count':len(state),
                'fire_zone_area':round(sum(area(b) for b in state if info(b)[0]),6),
                'subdivision_cost':round(zone_penalty*(len(state)-1),6),
                'objective':round(score(state),6)}

    best = (root,)
    beam = [best]
    alternatives = [describe(best)]
    for _ in range(1, max_zones):
        candidates = set()
        for state in beam:
            for index, bounds in enumerate(state):
                for children in splits(bounds):
                    candidates.add(tuple(sorted(state[:index] + state[index+1:] + children)))
        if not candidates:
            break
        beam = sorted(candidates, key=lambda state: (score(state), state))[:beam_width]
        alternatives.append(describe(beam[0]))
        if score(beam[0]) < score(best) - EPS:
            best = beam[0]

    zones = []
    for bounds in sorted(best, key=lambda b: (b[1], b[0], b[3], b[2])):
        ids, _ = info(bounds)
        assigned = [list(points[i]) for i in ids]
        if not ids:
            risk = 'Monitor'
            reason = '本矩形不含达到检测阈值的明火框，仅划作巡查区；不代表人工确认无火或无烟。'
        else:
            xs, ys = zip(*(points[i] for i in ids))
            compact = math.hypot(max(xs)-min(xs), max(ys)-min(ys)) <= 0.35
            bbox_area = sum(area(boxes[i]) for i in ids)
            high = (len(ids) >= 3 and compact) or len(ids) >= 5 or bbox_area >= 0.008
            risk = 'High' if high else 'Low'
            reason = (f'YOLO 检出 {len(ids)} 处明火；按火点聚集程度与明火框面积规则分为 {risk}。'
                      '该等级用于任务优先级，不等同于实测火势强度。')
        x0, y0, x1, y1 = bounds
        zones.append({
            'id': f'zone_{len(zones)}', 'risk_level': risk,
            'coordinates': [[x0,y0],[x1,y0],[x1,y1],[x0,y1]],
            'fire_points': assigned, 'reason': reason,
            'boundary_description': f'轴对齐矩形，x={x0:.6f}～{x1:.6f}，y={y0:.6f}～{y1:.6f}；共享边界且无面积重叠。',
        })
    validate_partition(zones, points, boxes, max_zones)
    if diagnostics is not None:
        diagnostics.update({'rule_version':RULE_VERSION,'max_zones':max_zones,
                            'zone_penalty':zone_penalty,'selected_zone_count':len(zones),
                            'candidates_by_count':alternatives})
    return zones
