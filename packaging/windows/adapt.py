from pathlib import Path
import shutil


def adapt(app):
    def inject(path, signature, body):
        f = app / path
        s = f.read_text(encoding="utf8")
        assert s.count(signature) == 1, signature
        f.write_text(s.replace(signature, signature + "\n" + body), encoding="utf8")

    module = Path(__file__).with_name("planner_runtime.py")
    shutil.copyfile(module, app / "City/UAV/runtime/planner_runtime.py")
    shutil.copyfile(module, app / "Forest/uav/planner_runtime.py")

    state = "City/UAV/runtime/airsim_state.py"
    inject(state, "def editor_project():",
           '    return Path(os.environ["PLANNER_ROOT"]) / "sim/City/projectt7_UE427/projectt7_UE427.uproject"')
    inject(state, "def calibrate(rpc, *, log_path=None):",
           '    from .planner_runtime import anchor\n    return anchor(rpc)')
    inject(state, "    def ground_z(self, point, vehicle_name=None, remember=False):",
           '        from .planner_runtime import request\n        return float(request(self.client,"ground",*point,vehicle_name or "-",int(remember)))')

    inject("City/UAV/API/reset_uav.py", "def _clear_ground_reference(client, names):",
           '    from UAV.runtime.planner_runtime import request\n    return request(client,"clear",*names)')
    inject("City/UAV/runtime/kill_trees.py", "    def _command(self, operation, *, reclaim_stale=False):",
           '        from .planner_runtime import request\n        return dict(tree_components=int(request(self.client,"trees",self.vehicle,"bottom",operation)))')

    # Redirect ALL remaining City UE Editor Python calls to native planner.city C++ bridge
    inject("City/Scene/vehicle/spawn_vehicle.py",
           'def request(client, operation, _controller=None, _module_name="city_abnormal_runtime",\n            _registry="_vehicles", **parameters):',
           '    from UAV.runtime.planner_runtime import city_scene_request\n    return city_scene_request(client, operation, _controller=_controller, _module_name=_module_name, _registry=_registry, **parameters)')
    inject("City/server/utils/traffic_pipeline.py",
           "def geometry_request(client, operation, *, rays=(), log_path=None, prefetch_cells=None):",
           '    from UAV.runtime.planner_runtime import city_traffic_geometry\n    return city_traffic_geometry(client, operation, rays=rays, log_path=log_path, prefetch_cells=prefetch_cells)')
    inject("City/UAV/API/respond_armed_person.py",
           "def _external(client, person_id, enabled):",
           '    from UAV.runtime.planner_runtime import city_person_external\n    return city_person_external(client, person_id, enabled)')

    vp = app / "City/server/utils/vision_pipeline.py"
    vp_text = vp.read_text(encoding="utf8")
    target_line = '        result = _run_ue_json(client, code, token, "目标地面定位命令未执行", "UE未返回目标地面定位结果")'
    assert vp_text.count(target_line) == 1, "vision_pipeline locate_target hook missing"
    vp.write_text(vp_text.replace(
        target_line,
        '        from UAV.runtime.planner_runtime import city_trace_static\n'
        '        result = city_trace_static(client, start_cm, end_cm)'
    ), encoding="utf8")

    # Forest native bridge
    inject("Forest/uav/bridge.py", "def ue_request(rpc, operation, **parameters):",
           '    from planner_runtime import fire\n    with _RUNTIME_LOCK:\n        return fire(rpc,operation,parameters)')

    # Dynamic config reload for City Python workers
    inject("City/server/python.cjs", "    let fingerprint = '';",
           "    fingerprint = String(process.env.UAV_CONFIG_REV || '');")
    py_cjs = app / "City/server/python.cjs"
    py_cjs.write_text(
        py_cjs.read_text(encoding="utf8").replace(
            "fingerprint = `${stat.mtimeMs}:${stat.size}`;",
            "fingerprint += `|${stat.mtimeMs}:${stat.size}`;"
        ),
        encoding="utf8"
    )
