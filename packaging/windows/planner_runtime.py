"""Small fixed command set for UE4 builds without EditorLevelLibrary."""
import json
import math
import os
from pathlib import Path
import re
import time
import uuid


def _city_planner_dir():
    return Path(os.environ["PLANNER_ROOT"]) / "sim/City/projectt7_UE427/Saved/Planner"


def request(rpc, *args):
    city = hasattr(rpc, "call")
    project = Path(os.environ["PLANNER_ROOT"]) / "sim" / ("City/projectt7_UE427" if city else "Forest/PLEProceduralLandsc")
    token = uuid.uuid4().hex
    values = list(map(str, args))
    if not all(re.fullmatch(r"[a-zA-Z0-9_+.\-]{1,100}", v) for v in values):
        raise ValueError("Invalid scene argument")
    cmd = "planner.runtime " + token + " " + " ".join(values)
    ok = rpc.call("simRunConsoleCommand", cmd) if city else rpc.simRunConsoleCommand(cmd)
    if not ok:
        raise RuntimeError("UE rejected " + values[0])
    result = project / "Saved/Planner" / (token + ".txt")
    end = time.monotonic() + 10
    while time.monotonic() < end:
        if result.exists():
            text = result.read_text(encoding="utf-8-sig").strip()
            result.unlink(missing_ok=True)
            if text.startswith("ERROR"):
                raise RuntimeError(values[0] + ": " + text)
            return text
        time.sleep(.02)
    raise TimeoutError("UE did not respond to " + values[0])


def city_request(rpc, operation, **payload):
    """Send a JSON request to packaged City UE4 via native `planner.city` command."""
    pdir = _city_planner_dir()
    pdir.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    req_path = pdir / f"{token}.req.json"
    res_path = pdir / f"{token}.res.json"
    tmp_path = pdir / f"{token}.req.tmp"
    body = {"operation": operation, **payload}
    tmp_path.write_text(json.dumps(body, allow_nan=False), encoding="utf-8")
    tmp_path.replace(req_path)
    try:
        try:
            accepted = rpc.call("simRunConsoleCommand", "planner.city " + token, timeout=45)
        except OSError as error:
            raise RuntimeError("AirSim 通信失败，请确认仿真已启动且 RPC 可连接") from error
        if accepted is not True:
            raise RuntimeError("UE 未接受城市运行时命令：" + operation)
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            if res_path.exists():
                response = json.loads(res_path.read_text(encoding="utf-8-sig"))
                if not response.get("ok"):
                    raise RuntimeError(response.get("error", "城市运行时操作失败"))
                return response.get("result")
            time.sleep(0.01)
        raise TimeoutError("UE 未返回城市运行时结果：" + operation)
    finally:
        req_path.unlink(missing_ok=True)
        res_path.unlink(missing_ok=True)


def _compute_escape_points(rpc, vehicle_id, seed=None):
    route_file = _city_planner_dir() / f"route_{vehicle_id}.json"
    if not route_file.exists():
        return None
    route = json.loads(route_file.read_text(encoding="utf-8"))
    pts = route.get("points") or []
    if len(pts) < 2:
        return None
    snap = city_request(rpc, "vehicle_inspect", vehicle_id=vehicle_id)
    progress = float(snap.get("progress_m") or 0.0)
    distances = [0.0]
    for a, b in zip(pts, pts[1:]):
        distances.append(distances[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
    from Scene.vehicle.escape_vehicle import _plan_escape
    _ahead, first_pts, gen = _plan_escape(route, distances, progress, tuple(route["tile_bounds"]), seed)
    combined = [list(p) for p in first_pts]
    total_len = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(combined, combined[1:]))
    for _ in range(80):
        if total_len >= 5000.0:
            break
        seg = next(gen)
        for p in seg:
            if not combined or math.hypot(p[0] - combined[-1][0], p[1] - combined[-1][1]) > 1e-4:
                if combined:
                    total_len += math.hypot(p[0] - combined[-1][0], p[1] - combined[-1][1])
                combined.append([float(p[0]), float(p[1])])
    return combined


def city_scene_request(client, operation, _controller=None, _module_name="city_abnormal_runtime",
                       _registry="_vehicles", **parameters):
    if _module_name == "city_abnormal_runtime":
        if operation == "escape" and "escape_points" not in parameters:
            vid = parameters.get("vehicle_id")
            if vid:
                try:
                    pts = _compute_escape_points(client, vid, parameters.get("seed"))
                    if pts:
                        parameters["escape_points"] = pts
                except Exception:
                    pass
        result = city_request(client, "vehicle_" + operation, **parameters)
        if operation == "prepare" and isinstance(result, dict) and result.get("vehicle_id") and "route" in parameters:
            pdir = _city_planner_dir()
            pdir.mkdir(parents=True, exist_ok=True)
            (pdir / f"route_{result['vehicle_id']}.json").write_text(
                json.dumps(parameters["route"], allow_nan=False), encoding="utf-8")
        if operation == "release" and parameters.get("vehicle_id"):
            (_city_planner_dir() / f"route_{parameters['vehicle_id']}.json").unlink(missing_ok=True)
        return result
    if _module_name == "city_abnormal_people_api":
        return city_request(client, "person_" + operation, **parameters)
    if _module_name == "city_abnormal_web":
        return city_request(client, "observer_" + operation, **parameters)
    if _module_name == "city_people_state":
        return city_request(client, "people_" + operation, **parameters)
    if _module_name == "city_pursuit_camera":
        mapped = "pursuit_close" if operation == "close" else "pursuit_sample"
        return city_request(client, mapped, **parameters)
    raise ValueError("不支持的城市桥接模块：" + str(_module_name))


def city_traffic_geometry(client, operation, *, rays=(), log_path=None, prefetch_cells=None):
    payload = {"rays": list(rays)}
    if prefetch_cells is not None:
        payload["prefetch_cells"] = prefetch_cells
    return city_request(client, "traffic_" + operation, **payload)


def city_trace_static(client, start_cm, end_cm):
    return city_request(client, "trace_static", start_cm=list(start_cm), end_cm=list(end_cm))


def city_person_external(client, person_id, enabled):
    return city_request(client, "person_external", person_id=person_id, enabled=bool(enabled))


def anchor(rpc):
    actor, x, y, z, scale = request(rpc, "anchor").split()
    return dict(actor=actor, position_m=list(map(float, (x, y, z))), scale=float(scale))


def entity(line):
    name, kind, x, y, z = line.split()
    x, y, z = map(float, (x, y, z))
    dist, height = (36, 52) if kind == "fire_smoke" else (32, 46)
    focus = 4 if kind == "fire" else 6
    camera = dict(position=[x - dist, y, z - height], pitch=-math.atan2(height - focus, dist), yaw=0.)
    return dict(actor=name, kind=kind, position=[x, y, z], camera=camera)


def fire(rpc, op, args):
    if op == "list":
        return dict(items=[entity(s) for s in request(rpc, "list").splitlines()[1:]])
    if op == "spawn":
        return entity(request(rpc, "spawn", args["kind"], *args["position"]))
    if op == "remove":
        return dict(removed=request(rpc, op, args["actor"]) == "yes")
    if op == "camera":
        return entity(request(rpc, op, args["actor"]))
    if op == "monitor-camera":
        return dict(tree_components=int(request(rpc, "trees", args["vehicle"], "back", "start")))
    raise ValueError(op)
