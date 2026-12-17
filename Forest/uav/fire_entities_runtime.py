"""UE4-side Python 3.7 runtime controller for realistic dynamic forest fire/smoke emitters."""

import json
import math
import os
from pathlib import Path
import re
import traceback
import unreal

_WORLD_PATH = "/Game/Procedural_Ecosystem/Maps/Overview.Overview"
_MONITOR_WORLD_RE = re.compile(r"/Game/Procedural_Ecosystem/Maps/(?:UEDPIE_\d+_)?Overview\.Overview")
_TREE_MESH_PATH = "/Game/Procedural_Ecosystem/Meshes/Trees/"
_VFX_SPECS = {
    "fire": {
        "path": "/Game/SmokeFireVFX/particles/P_Fire8",
        "scale": (12.0, 12.0, 18.0),
        "z_offset_cm": 0.0,
        "cam_dist": 3200.0,
        "cam_height": 4600.0,
        "focus_h": 400.0,
    },
    "fire_smoke": {
        "path": "/Game/SmokeFireVFX/particles/P_fire_smoke",
        "scale": (6.0, 6.0, 18.0),
        "z_offset_cm": 0.0,
        "cam_dist": 3600.0,
        "cam_height": 5200.0,
        "focus_h": 600.0,
    },
    "smoke": {
        "path": "/Game/SmokeFireVFX/particles/P_Smoke6",
        "scale": (6.0, 6.0, 9.0),
        "z_offset_cm": 120.0,
        "cam_dist": 3200.0,
        "cam_height": 4600.0,
        "focus_h": 600.0,
    },
}
_ENTITY_RE = re.compile(r"^ForestFireEntity_(fire_smoke|fire|smoke)_(\d+)$")

_entities = {}
_reserved_names = set()
_seq_by_kind = {}



def _valid(obj):
    try:
        return obj is not None and unreal.SystemLibrary.is_valid(obj)
    except Exception:
        return False


def _world():
    # Editor and Play-In-Editor instances coexist. Never edit the asset world.
    worlds = []
    for world in unreal.ObjectIterator(unreal.World):
        if not _valid(world) or not _MONITOR_WORLD_RE.fullmatch(world.get_path_name()):
            continue
        actors = unreal.GameplayStatics.get_all_actors_of_class(world, unreal.Actor)
        if any(a.get_name().startswith("UAV_") for a in actors):
            worlds.append(world)
    if len(worlds) != 1:
        raise RuntimeError("需要唯一的运行中 Overview 仿真世界")
    return worlds[0]


def _hide_level_effects(world, hideable_actors):
    # Preserve actor transforms for map anchors. Names may vary with map revisions.
    targets = set(hideable_actors or ())
    for actor in unreal.GameplayStatics.get_all_actors_of_class(world, unreal.Emitter):
        if not _valid(actor):
            continue
        name = actor.get_name()
        if name not in targets and not name.lower().startswith(("p_fire", "p_smoke")):
            continue
        actor.set_actor_hidden_in_game(True)
        for comp in actor.get_components_by_class(unreal.ParticleSystemComponent):
            if _valid(comp):
                comp.deactivate()
                comp.set_visibility(False)


def _ground_z_cm(world, x_cm, y_cm, fallback_z_cm):
    try:
        start = unreal.Vector(x_cm, y_cm, fallback_z_cm + 500.0)
        end = unreal.Vector(x_cm, y_cm, fallback_z_cm - 700.0)
        hits = unreal.SystemLibrary.line_trace_multi_for_objects(
            world,
            start,
            end,
            [unreal.ObjectTypeQuery.OBJECT_TYPE_QUERY1],
            False,
            [],
            unreal.DrawDebugTrace.NONE,
            True,
        )
        for hit in hits or ():
            h = hit.to_tuple() if hit else None
            if not h or not h[0]:
                continue
            hit_actor = h[9]
            if not _valid(hit_actor):
                continue
            cls_name = hit_actor.get_class().get_name().lower()
            act_name = hit_actor.get_name().lower()
            if "landscape" in cls_name or "landscape" in act_name:
                return float(h[5].z)
    except Exception:
        pass
    return float(fallback_z_cm)


def _first_solid_hit(world, focus, candidate, ignore_actors):
    hits = unreal.SystemLibrary.line_trace_multi_for_objects(
        world,
        focus,
        candidate,
        [unreal.ObjectTypeQuery.OBJECT_TYPE_QUERY1, unreal.ObjectTypeQuery.OBJECT_TYPE_QUERY2],
        False,
        ignore_actors,
        unreal.DrawDebugTrace.NONE,
        True,
    )
    for hit in hits or ():
        h = hit.to_tuple() if hit else None
        if not h or not h[0]:
            continue
        if h[1] or float(h[3]) < 5.0:
            continue
        hit_actor = h[9]
        if _valid(hit_actor):
            cls_name = hit_actor.get_class().get_name().lower()
            if "volume" in cls_name:
                continue
        return h
    return None


def _best_camera_ned(world, actor, kind, x_cm, y_cm, ground_z_cm):
    spec = _VFX_SPECS[kind]
    focus_h_cm = spec["focus_h"]
    dist_cm = spec["cam_dist"]
    height_cm = spec["cam_height"]
    focus = unreal.Vector(x_cm, y_cm, ground_z_cm + focus_h_cm)

    chosen = None
    best_clearance = -1.0
    fallback_loc = unreal.Vector(x_cm - dist_cm, y_cm, ground_z_cm + height_cm)
    ignore = [actor] if _valid(actor) else []

    rings = (
        (dist_cm, height_cm),
        (dist_cm * 0.55, height_cm + 1400.0),
    )
    for ring_dist, ring_height in rings:
        for deg in (180.0, 225.0, 135.0, 270.0, 90.0, 315.0, 45.0, 0.0):
            rad = math.radians(deg)
            cx = x_cm + ring_dist * math.cos(rad)
            cy = y_cm + ring_dist * math.sin(rad)
            local_gz = _ground_z_cm(world, cx, cy, ground_z_cm)
            cz = max(ground_z_cm + ring_height, local_gz + 2800.0)
            cand = unreal.Vector(cx, cy, cz)
            try:
                h = _first_solid_hit(world, focus, cand, ignore)
            except Exception:
                h = None
            if h is None:
                chosen = cand
                break
            pt = h[5]
            norm = h[7]
            clearance = (pt.x - focus.x) ** 2 + (pt.y - focus.y) ** 2 + (pt.z - focus.z) ** 2
            if clearance > best_clearance:
                best_clearance = clearance
                fallback_loc = unreal.Vector(pt.x + norm.x * 35.0, pt.y + norm.y * 35.0, pt.z + norm.z * 35.0)
        if chosen is not None:
            break

    loc = chosen if chosen is not None else fallback_loc
    cam_ned = [round(loc.x / 100.0, 3), round(loc.y / 100.0, 3), round(-loc.z / 100.0, 3)]
    aim_ned = [focus.x / 100.0, focus.y / 100.0, -focus.z / 100.0]
    horiz = math.hypot(aim_ned[0] - cam_ned[0], aim_ned[1] - cam_ned[1])
    yaw = math.atan2(aim_ned[1] - cam_ned[1], aim_ned[0] - cam_ned[0])
    pitch = -math.atan2(aim_ned[2] - cam_ned[2], max(horiz, 0.1))
    return {"position": cam_ned, "pitch": pitch, "yaw": yaw}


def _recover_entities(world):
    for name in list(_entities.keys()):
        entry = _entities[name]
        actor = entry.get("actor")
        if not _valid(actor) or not actor.get_path_name().startswith(world.get_path_name() + ":"):
            _entities.pop(name, None)
    for cls in (unreal.Emitter, unreal.StaticMeshActor):
        for actor in unreal.GameplayStatics.get_all_actors_of_class(world, cls):
            if not _valid(actor):
                continue
            name = actor.get_name()
            m = _ENTITY_RE.match(name)
            if not m:
                continue
            if name not in _entities:
                kind = m.group(1)
                loc = actor.get_actor_location()
                gz = float(loc.z) - _VFX_SPECS[kind]["z_offset_cm"]
                _entities[name] = {
                    "actor": actor,
                    "kind": kind,
                    "ground_z_cm": gz,
                }


def _entity_payload(world, name, entry):
    actor = entry["actor"]
    loc = actor.get_actor_location()
    kind = entry["kind"]
    gz = float(loc.z) - _VFX_SPECS[kind]["z_offset_cm"]
    return {
        "actor": name,
        "kind": kind,
        "position": [round(loc.x / 100.0, 3), round(loc.y / 100.0, 3), round(-gz / 100.0, 3)],
        "camera": _best_camera_ned(world, actor, kind, float(loc.x), float(loc.y), gz),
    }


def _next_actor_name(kind, outer=None):
    used = set(_entities.keys()) | _reserved_names
    idx = _seq_by_kind.get(kind, 0) + 1
    while True:
        cand = "ForestFireEntity_%s_%03d" % (kind, idx)
        if cand not in used and (outer is None or unreal.find_object(outer, cand) is None):
            _seq_by_kind[kind] = idx
            _reserved_names.add(cand)
            return cand
        idx += 1


def _handle_list(world, data):
    _hide_level_effects(world, data.get("hideable_actors"))
    _recover_entities(world)
    items = [_entity_payload(world, name, _entities[name]) for name in sorted(_entities.keys())]
    return {"items": items}


def _handle_spawn(world, data):
    kind = data.get("kind")
    spec = _VFX_SPECS.get(kind)
    if not spec:
        raise ValueError("不支持的火情实体类型: " + str(kind))
    pos = data.get("position")
    if not isinstance(pos, (list, tuple)) or len(pos) != 3:
        raise ValueError("position 必须为 [x, y, z] 米")
    _hide_level_effects(world, data.get("hideable_actors"))
    _recover_entities(world)

    ps = unreal.load_asset(spec["path"])
    if not _valid(ps):
        raise RuntimeError("未找到火情粒子资产: " + spec["path"])

    x_cm = float(pos[0]) * 100.0
    y_cm = float(pos[1]) * 100.0
    fallback_z_cm = -float(pos[2]) * 100.0
    ground_z_cm = _ground_z_cm(world, x_cm, y_cm, fallback_z_cm)

    rot = unreal.Rotator()
    rot.pitch = 0.0
    rot.roll = 0.0
    loc = unreal.Vector(x_cm, y_cm, ground_z_cm + spec["z_offset_cm"])
    scale = unreal.Vector(*spec["scale"])
    transform = unreal.Transform(loc, rot, scale)

    gameplay = unreal.get_default_object(unreal.GameplayStatics)
    actor = gameplay.call_method(
        "BeginDeferredActorSpawnFromClass",
        (world, unreal.Emitter, transform, unreal.SpawnActorCollisionHandlingMethod.ALWAYS_SPAWN, None),
    )
    gameplay.call_method("FinishSpawningActor", (actor, transform))
    if not _valid(actor):
        raise RuntimeError("无法生成火情特效 Emitter")

    actor_name = _next_actor_name(kind, actor.get_outer())
    rot.yaw = float(abs(hash(actor_name)) % 360)

    try:
        if not actor.rename(actor_name):
            raise RuntimeError("火情实体名称冲突: " + actor_name)
        comp = actor.get_component_by_class(unreal.ParticleSystemComponent)
        if not _valid(comp):
            raise RuntimeError("Emitter 缺少 ParticleSystemComponent")
        comp.set_mobility(unreal.ComponentMobility.MOVABLE)
        comp.set_template(ps)
        try:
            comp.set_editor_property("seconds_before_inactive", 0.0)
        except Exception:
            pass
        try:
            comp.set_bounds_scale(10.0)
        except Exception:
            pass
        actor.set_actor_scale3d(scale)
        actor.set_actor_enable_collision(False)
        actor.set_actor_location_and_rotation(loc, rot, False, True)
        comp.activate(True)
    except Exception:
        if _valid(actor):
            actor.destroy_actor()
        raise

    _entities[actor_name] = {"actor": actor, "kind": kind, "ground_z_cm": ground_z_cm}
    return _entity_payload(world, actor_name, _entities[actor_name])


def _handle_remove(world, data):
    _recover_entities(world)
    actor_name = data.get("actor")
    if not actor_name:
        return {"removed": False}
    _reserved_names.add(actor_name)
    entry = _entities.pop(actor_name, None)
    actor = entry.get("actor") if entry else None
    if _valid(actor):
        actor.destroy_actor()
        return {"removed": True}
    return {"removed": False}


def _handle_clear(world, _data):
    _recover_entities(world)
    removed = 0
    for name in list(_entities.keys()):
        _reserved_names.add(name)
        entry = _entities.pop(name, None)
        actor = entry.get("actor") if entry else None
        if _valid(actor):
            actor.destroy_actor()
            removed += 1
    return {"removed": removed}


def _handle_camera(world, data):
    _recover_entities(world)
    actor_name = data.get("actor")
    entry = _entities.get(actor_name)
    if not entry or not _valid(entry.get("actor")):
        raise RuntimeError("该动态火点已移除或不在场景中")
    return _entity_payload(world, actor_name, entry)


def _handle_monitor_camera(data):
    vehicle_name = data["vehicle"]
    # In the editor, the runtime camera belongs to the PIE copy of Overview.
    for world in unreal.ObjectIterator(unreal.World):
        if not _MONITOR_WORLD_RE.fullmatch(world.get_path_name()):
            continue
        actors = unreal.GameplayStatics.get_all_actors_of_class(world, unreal.Actor)
        vehicle = next((actor for actor in actors if actor.get_name() == vehicle_name), None)
        if vehicle is None:
            continue
        mount = next((component for component in vehicle.get_components_by_class(unreal.ChildActorComponent)
                      if component.get_name() == "BackCenterCamera"), None)
        camera = mount.get_editor_property("child_actor") if mount else None
        if not _valid(camera):
            continue
        capture = next((component for component in camera.get_components_by_class(unreal.SceneCaptureComponent2D)
                        if component.get_name() == "SceneCaptureComponent"), None)
        if capture is None:
            continue

        # Tree crowns and trunks share meshes. Hide those components only in this capture.
        for actor in actors:
            for component in actor.get_components_by_class(unreal.StaticMeshComponent):
                mesh = component.get_editor_property("static_mesh")
                if mesh is None or not mesh.get_path_name().startswith(_TREE_MESH_PATH):
                    continue
                mesh_name = mesh.get_name()
                if (mesh_name.startswith(("SM_birch_", "SM_pine_"))
                        and not mesh_name.startswith(("SM_birch_ground_", "SM_birch_gound_"))):
                    capture.hide_component(component)
        return {}
    raise RuntimeError("未找到 {} 的第三人称监控相机".format(vehicle_name))


def dispatch(request_path, response_path):
    try:
        data = json.loads(Path(request_path).read_text(encoding="utf-8"))
        op = data.get("operation")
        if op == "monitor-camera":
            result = _handle_monitor_camera(data)
        else:
            world = _world()
            if op == "list":
                result = _handle_list(world, data)
            elif op == "spawn":
                result = _handle_spawn(world, data)
            elif op == "remove":
                result = _handle_remove(world, data)
            elif op == "clear":
                result = _handle_clear(world, data)
            elif op == "camera":
                result = _handle_camera(world, data)
            else:
                raise ValueError("未知操作: " + str(op))
        payload = {"ok": True, "result": result}
    except Exception as error:
        unreal.log_warning(traceback.format_exc())
        payload = {"ok": False, "error": str(error)}

    target = Path(response_path)
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(str(tmp), str(target))
