"""网页与 Python 能力之间的通信适配；每条请求只完成一个操作。"""

from contextlib import ExitStack, contextmanager, redirect_stdout
import json
import logging
import math
import os
from pathlib import Path
import re
import sys
from threading import Event, Lock, Thread

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))


@contextmanager
def person_action_lock(person_id):
    """场景手动操作与巡查派发共用人物任务锁。"""
    from UAV.runtime.flight_control import vehicle_lock

    lock = vehicle_lock(f"person-action:{person_id}")
    if not lock.acquire(blocking=False):
        raise RuntimeError("该人物已有处置任务正在执行")
    try:
        yield
    finally:
        lock.release()


def get_backend():
    """读取网页选择的模型后端，不向浏览器返回密钥。"""
    from LLM.utils.client import read_settings

    settings = read_settings()
    backend = settings.get("LLM_BACKEND", "openai").strip().lower()
    if backend not in ("openai", "ollama"):
        raise ValueError("LLM_BACKEND 仅支持 openai 或 ollama")
    prefix = "OLLAMA" if backend == "ollama" else "OPENAI"
    default_model = "qwen3.5:4b-q4_K_M" if backend == "ollama" else "gpt-4.1-mini"
    model = settings.get(f"{prefix}_MODEL", default_model).strip()
    if not model:
        raise ValueError(f"{prefix}_MODEL 不能为空")
    return {"backend": backend, "model": model,
            "vision_model": settings.get(f"{prefix}_VISION_MODEL", "").strip() or model}


def set_backend(backend):
    """保存网页选择的模型后端。"""
    from dotenv import set_key
    from LLM.utils.client import ENV_PATH, read_settings

    if backend not in ("openai", "ollama"):
        raise ValueError("backend 仅支持 openai 或 ollama")
    if "LLM_BACKEND" in os.environ and os.environ["LLM_BACKEND"].strip().lower() != backend:
        raise ValueError("启动环境中的 LLM_BACKEND 正在覆盖配置，请先移除该环境变量再切换。")
    settings = read_settings()
    if backend == "openai" and not settings.get("OPENAI_API_KEY", "").strip():
        raise ValueError("请在桌面模型设置中填写 API Key。" if os.getenv("PLANNER_ROOT") else "请先在仓库根目录的 .env 填写 OPENAI_API_KEY，再切换云端模型。")
    prefix = "OLLAMA" if backend == "ollama" else "OPENAI"
    if f"{prefix}_MODEL" in settings and not settings[f"{prefix}_MODEL"].strip():
        raise ValueError(f"{prefix}_MODEL 不能为空")
    set_key(ENV_PATH, "LLM_BACKEND", backend)
    return get_backend()


def _is_region_directory(directory, output):
    if not directory.is_relative_to(output):
        return False
    relative = directory.relative_to(output).as_posix()
    return bool(re.fullmatch(r"[0-9]{6,}|(?:[0-9]{6,}|[a-f0-9]{12})/regions/[A-Za-z0-9][A-Za-z0-9_-]*", relative))


def region_directory(value):
    """定位已创建的区域目录，兼容旧编号目录。"""
    if not isinstance(value, str) or not value or Path(value).is_absolute():
        raise ValueError("需要项目内的区域输出目录")
    directory = (PROJECT_ROOT / value).resolve(strict=True)
    if not directory.is_dir() or not _is_region_directory(directory, (PROJECT_ROOT / "output").resolve()):
        raise ValueError("需要有效的任务区域目录")
    return directory


def read_uav_base():
    """读取 UE 当前项目配置中的屋顶基站位置。"""
    from UAV.runtime.airsim_state import editor_project

    try:
        project = editor_project()
    except RuntimeError:
        return None
    try:
        config = json.loads((project.parent / "Config" / "UAVBase.json").read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    if config.get("enabled") is False:
        return None
    center = config.get("center_ue_m")
    if not isinstance(center, list) or len(center) != 2 or not all(
        type(value) in (int, float) and math.isfinite(value) for value in center
    ):
        raise ValueError("无人机基站配置中的 center_ue_m 无效")
    z = config.get("deck_z_m")
    return {"xy_m": center, "xyz_m": [*center, z] if type(z) in (int, float) and math.isfinite(z) else None,
            "building_id": config.get("building_id")}


class PythonBridge:
    """复用模型连接，提供规划、搜索监控和异常人物任务。"""

    def __init__(self):
        self.client = None
        self.planner = None
        self.briefing = None
        self.vision = None
        self.vision_reviewer = None
        self.traffic = None
        self.ground_traffic = None

    def _get_vision_reviewer(self):
        if self.vision_reviewer is None:
            from LLM.vision import VisionAnalyzer
            self.vision_reviewer = VisionAnalyzer(simulation=True)
        return self.vision_reviewer

    def handle(self, request, *, on_event=None, stop=None, start_stop_reader=None):
        if not isinstance(request, dict):
            raise ValueError("请求必须是 JSON 对象")
        operation = request.get("operation")
        if operation in ("deliver_medicine", "respond_armed_person"):
            if not isinstance(request.get("person_id"), str) or not request["person_id"]:
                raise ValueError("人物任务需要person_id")
        if operation == "model_backend":
            return set_backend(request["backend"]) if "backend" in request else get_backend()
        if operation == "uav_base":
            return read_uav_base()
        if operation == "mission_briefing":
            if self.briefing is None:
                from LLM.briefing import MissionBriefing
                from LLM.utils.client import create_client

                client, model = create_client(timeout=40, max_retries=0)
                try:
                    self.briefing = MissionBriefing(client, model)
                except Exception:
                    client.close()
                    raise
            return self.briefing.summarize(request["current"], request["events"], request["trigger_ids"],
                                           request.get("previous_update"))
        if operation == "ground_traffic_start":
            from server.utils.traffic_pipeline import GroundTraffic

            self.ground_traffic = GroundTraffic(request["zone_ids"], request["speed_limit_kmh"])
            return {'started': True}
        if operation == "ground_traffic_step":
            if self.ground_traffic is None:
                raise RuntimeError("路口监测尚未启动")
            return self.ground_traffic.step()
        if operation == "traffic_start":
            from server.utils.traffic_pipeline import start_session

            if self.traffic is not None:
                raise RuntimeError("该通道已有车辆测速会话")
            mission_id, task_id = request.get("mission_id"), request.get("task_id")
            if (not isinstance(mission_id, str) or not re.fullmatch(r'[0-9]{6,}|[a-f0-9]{32}', mission_id)
                    or not isinstance(task_id, str) or not re.fullmatch(r'task_[1-9]\d*', task_id)):
                raise ValueError("车辆测速需要有效任务编号")
            directory = region_directory(request.get("output_directory")) / "monitor"
            self.traffic = start_session(request.get('drone_id'), request.get('zone_id'), directory,
                                         request.get('speed_limit_kmh', 60.0),
                                         probe_trigger=request.get('probe_trigger'))
            return {'started': True, 'drone_id': self.traffic['name']}
        if operation == "traffic_step":
            if self.traffic is None:
                raise RuntimeError("车辆测速会话尚未启动")
            from server.utils.traffic_pipeline import step_session
            return step_session(self.traffic)
        if operation == "traffic_stop":
            if self.traffic is not None:
                session, self.traffic = self.traffic, None
                from server.utils.traffic_pipeline import close_session
                close_session(session)
            return {'stopped': True}
        if operation == "track_vehicle":
            from UAV.API.track_vehicle import _track_vehicle

            stop = stop or Event()
            if start_stop_reader is not None:
                # Windows 上，NumPy 初始化会被正在阻塞读取 stdin 的线程卡住。
                start_stop_reader()

            def publish_pursuit(event):
                if on_event is not None:
                    try:
                        on_event(event)
                    except BrokenPipeError:
                        stop.set()

            class PursuitHandler(logging.Handler):
                def emit(self, record):
                    state = getattr(record, 'pursuit_state', None)
                    if state is not None:
                        publish_pursuit({'type': 'pursuit_state', 'state': state})

            logger = logging.getLogger(_track_vehicle.__module__)
            handler, previous_level = PursuitHandler(), logger.level
            logger.addHandler(handler)
            logger.setLevel(logging.INFO)
            try:
                return _track_vehicle(request['target_id'], request['observer_id'], stop, auto_observer=False,
                                      flight_speed=request.get('flight_speed', 30.0), by_drone=request.get('by_drone'),
                                      start_escape=request.get('start_escape') is True,
                                      on_frame=lambda frame: publish_pursuit({'type': 'pursuit_frame', 'frame': frame}))
            finally:
                logger.removeHandler(handler)
                logger.setLevel(previous_level)
                handler.close()
        if operation == "plan":
            if self.planner is None:
                from LLM.utils.catalog import ZoneCatalog
                from LLM.utils.client import create_client
                from LLM.planner import Planner
                client, model = create_client()
                try:
                    planner = Planner(client, model, ZoneCatalog())
                except BaseException:
                    client.close()
                    raise
                self.client, self.planner = client, planner
            return self.planner.plan(request.get("instruction"), request.get("fleet"),
                                     conversation=request.get("conversation"))
        if operation == "fleet":
            from UAV.runtime.airsim_state import AirSimFleet
            fleet = AirSimFleet().read()
            if request.get("idle_only") is True:
                from UAV.runtime.flight_control import vehicle_lock
                for drone in fleet:
                    drone['available'] = drone['available'] and not vehicle_lock(drone['name']).locked()
            return fleet
        if operation == "reset":
            from UAV.API.reset_uav import reset_uav
            from UAV.API.deliver_medicine import _Delivery, _DELIVERY_LOCK
            from UAV.API.respond_armed_person import _Response, _RESPONSE_LOCK
            from UAV.runtime.airsim_client import AirSimClient
            # 先拿齐设备锁再复位机队，避免只复位了一部分。
            with ExitStack() as locks:
                for lock, device in ((_DELIVERY_LOCK, "药箱"), (_RESPONSE_LOCK, "投网设备")):
                    if not lock.acquire(blocking=False):
                        raise RuntimeError(f"{device}仍在使用，无法复位")
                    locks.callback(lock.release)
                reset_uav()
                # 同时清理历史或手动演示留下的部件，不依赖当前网页的任务记录。
                with AirSimClient() as client:
                    _Delivery(client).command("reset")
                    _Response(client).command("reset")
            return {"reset": True}
        if operation == "respond_armed_person":
            from UAV.API.respond_armed_person import respond_armed_person
            from server.utils.people_state import get_person_state
            if "drone_id" in request:
                raise ValueError("网页处置不接受drone_id，必须自动选择空闲机")
            flight = request.get("flight")
            if not isinstance(flight, dict) or set(flight) - {"by_drone"} != {"max_height", "flight_speed"}:
                raise ValueError("投网处置需要max_height和flight_speed")
            drone_id = None

            class ResponseHandler(logging.Handler):
                def emit(self, record):
                    nonlocal drone_id
                    selected = getattr(record, "selected_drone_id", None)
                    if selected is not None:
                        drone_id = selected
                        if on_event is not None:
                            on_event({"type": "drone_selected", "drone_id": drone_id})
                    phase = getattr(record, "response_phase", None)
                    if phase is not None and on_event is not None:
                        on_event({"type": "response_phase", "phase": phase, "failure": getattr(record, "failure", None)})

            logger = logging.getLogger(respond_armed_person.__module__)
            handler = ResponseHandler()
            previous_level = logger.level
            logger.addHandler(handler)
            logger.setLevel(logging.INFO)
            try:
                with person_action_lock(request["person_id"]):
                    respond_armed_person(None, request["person_id"], **flight)
            finally:
                logger.removeHandler(handler)
                logger.setLevel(previous_level)
                handler.close()
            return {"resolved": True, "returned": True, "drone_id": drone_id, "person_id": request["person_id"],
                    "target_position": get_person_state(request["person_id"])["position_m"]}
        if operation == "deliver_medicine":
            from UAV.API.deliver_medicine import deliver_medicine
            if "drone_id" in request:
                raise ValueError("网页救援不接受drone_id，每次必须重新自动选机")
            flight = request.get("flight")
            if not isinstance(flight, dict) or set(flight) - {"by_drone"} != {"max_height", "flight_speed"}:
                raise ValueError("药品投递需要max_height和flight_speed")
            drone_id = None
            target_position = None

            class RescueHandler(logging.Handler):
                def emit(self, record):
                    nonlocal drone_id, target_position
                    selected = getattr(record, "selected_drone_id", None)
                    if selected is not None:
                        drone_id = selected
                        if on_event is not None:
                            on_event({"type": "drone_selected", "drone_id": drone_id})
                    patient_position = getattr(record, "patient_position_m", None)
                    if patient_position is not None and on_event is not None:
                        on_event({"type": "patient_position_selected", "target_position": list(patient_position)})
                    actual = getattr(record, "delivery_position_m", None)
                    if actual is not None:
                        target_position = list(actual)
                        if on_event is not None:
                            on_event({"type": "delivery_target_selected", "target_position": target_position})
                    phase = getattr(record, "delivery_phase", None)
                    if phase is not None and on_event is not None:
                        on_event({"type": "delivery_phase", "phase": phase, "failure": getattr(record, "failure", None)})

            logger = logging.getLogger(deliver_medicine.__module__)
            handler = RescueHandler()
            previous_level = logger.level
            logger.addHandler(handler)
            logger.setLevel(logging.INFO)
            try:
                with person_action_lock(request["person_id"]):
                    deliver_medicine(None, request["person_id"], **flight)
            finally:
                logger.removeHandler(handler)
                logger.setLevel(previous_level)
                handler.close()
            return {"delivered": True, "returned": True, "drone_id": drone_id, "target_position": target_position,
                    "person_id": request["person_id"]}
        if operation == "monitor":
            from UAV.API.monitor_area import monitor_area

            drone_id, position, height = None, None, None

            class MonitorHandler(logging.Handler):
                def emit(self, record):
                    nonlocal drone_id, position, height
                    selected = getattr(record, "selected_drone_id", None)
                    if selected is not None:
                        drone_id = selected
                        if on_event is not None:
                            on_event({"type": "drone_selected", "drone_id": drone_id})
                    actual = getattr(record, "monitor_position_m", None)
                    if actual is not None:
                        position, height = actual, record.monitor_height_m

            logger = logging.getLogger(monitor_area.__module__)
            handler = MonitorHandler()
            previous_level = logger.level
            logger.addHandler(handler)
            logger.setLevel(logging.INFO)
            try:
                drone_id = monitor_area(request.get("zone_id"), request.get("drone_id"),
                                        **request.get("flight", {"by_drone": request.get("by_drone")}))
            finally:
                logger.removeHandler(handler)
                logger.setLevel(previous_level)
                handler.close()
            return {"hovering": True, "drone_id": drone_id, "position_m": position, "flight_height": height}
        if operation == "search_plan":
            from UAV.utils.plan_search_path import prepare_search
            return prepare_search(request["zone_ids"])
        if operation == "search":
            from UAV.API.search_area import search_area

            if "drone_id" in request:
                raise ValueError("搜索不接受drone_id，由执行端自动选机")
            flight = request.get("flight")
            if not isinstance(flight, dict):
                raise ValueError("搜索需要飞行参数")
            flight = {key: value for key, value in flight.items() if key != "capture_interval_m"}
            target = request.get("target")
            result = {"completed": True, "capture_directory": None, "drone_id": None}

            def publish(event):
                if event["type"] == "drone_selected":
                    result["drone_id"] = event["drone_id"]
                if event["type"] == "capture_directory":
                    directory = str(Path(event["capture_directory"]).resolve().relative_to(PROJECT_ROOT))
                    result["capture_directory"] = directory
                    event = dict(event, capture_directory=directory)
                if on_event is not None:
                    on_event(event)

            if isinstance(target, dict) and "zone_ids" in target:
                directories = {zone: region_directory(directory) / "search"
                               for zone, directory in request["output_directories"].items()}
                return search_area(target, **flight, output_dir=directories,
                                   excluded_drone_ids=request.get("excluded_drone_ids", ()),
                                   use_all_available=True, on_event=publish)
            search_area(target, **flight, output_dir=region_directory(request.get("output_directory")) / "search",
                        on_event=publish)
            return result
        if operation == "person_identity":
            from server.utils.people_state import get_person_state

            person_id = request.get("person_id")
            if not isinstance(person_id, str) or not re.fullmatch(r"(patient|armed_person)_[0-9]+", person_id):
                raise ValueError("需要曝光画面中的仿真人物ID")
            person = get_person_state(person_id)
            return {"person_id": person["person_id"], "zone_id": person["zone_id"],
                    "kind": person["kind"], "target_position": person["position_m"]}
        if operation == "vision_warmup":
            from server.utils.vision_pipeline import SearchVisionPipeline
            if self.vision is None:
                self.vision = SearchVisionPipeline()
            self.vision.warmup()
            return {"ready": True}
        if operation in ("vision", "vision_description", "locate_patient", "locate_target"):
            image_path = request.get("image_path")
            if not isinstance(image_path, str) or not image_path:
                raise ValueError("视觉分析需要本次任务的图片路径")
            path = (PROJECT_ROOT / image_path).resolve(strict=True)
            output_root = (PROJECT_ROOT / "output").resolve()
            if (not path.is_file() or path.parent.name != "capture"
                    or path.parent.parent.name != "search"
                    or not _is_region_directory(path.parents[2], output_root)
                    or path.suffix.lower() not in (".jpg", ".jpeg", ".png")):
                raise ValueError("仅允许分析任务区域search/capture目录内的巡查图片")
            if operation in ("locate_patient", "locate_target"):
                from server.utils.vision_pipeline import locate_target
                return {"target_position": locate_target(path, request.get("bbox"))}
            if operation == "vision_description":
                from server.utils.vision_pipeline import describe_simulation_target

                return describe_simulation_target(path, request.get("detection_index"), self._get_vision_reviewer)
            from server.utils.vision_pipeline import SearchVisionPipeline
            if self.vision is None:
                self.vision = SearchVisionPipeline()
            frame = request.get("frame")
            if frame is not None and (not isinstance(frame, dict) or frame.get("image") != path.name):
                raise ValueError("曝光记录与巡查图片不一致")
            return self.vision(path, frame=frame)
        if operation == "abnormal_spawn":
            from Scene import spawn_vehicle, spawn_armed_person, spawn_patient, set_vehicle_behavior
            from Scene import get_zone, zone_at

            zone = get_zone(request.get("zone_id"))
            factories = {"vehicle": spawn_vehicle, "armed_person": spawn_armed_person, "patient": spawn_patient}
            kind = request["kind"]
            if kind == "vehicle":
                name = spawn_vehicle(zone_id=zone["id"])
            else:
                position = request.get("position")
                if position is not None and zone_at(position)["id"] != zone["id"]:
                    raise ValueError("生成位置与所选街区不一致，请重新选点")
                name = factories[kind](position, zone_id=zone["id"])
            result = {"target_id": name, "zone_id": zone["id"], "zone_name": zone["properties"]["name"]}
            if kind == "vehicle":
                try:
                    set_vehicle_behavior(name, request.get("behavior", "speeding"))
                except Exception as error:
                    result["warning"] = "车辆已生成，但设置行为失败：" + str(error)
            return result
        if operation == "abnormal_behavior":
            from Scene import set_vehicle_behavior
            set_vehicle_behavior(request["target_id"], request["behavior"])
            return {"target_id": request["target_id"]}
        if operation == "abnormal_escape":
            from Scene.vehicle.escape_vehicle import escape_vehicle
            escape_vehicle(request["target_id"])
            return {"target_id": request["target_id"]}
        if operation == "abnormal_remove":
            from Scene.vehicle.spawn_vehicle import AirSimClient, request as ue_request
            target_id = request["target_id"]
            with AirSimClient(timeout=45) as client:
                def removal_info():
                    return ue_request(client, "remove_info", target_id=target_id,
                                      _controller=Path(__file__).with_name("unreal_bridge.py"),
                                      _module_name="city_abnormal_web", _registry="_targets")
                # 仅移除 UE 注册表确认由异常 API 创建的对象；刀具先于人物清除。
                info = removal_info()
                for name in info["object_ids"]:
                    client.call("simDestroyObject", name, timeout=45)
                if removal_info()["object_ids"]:
                    raise RuntimeError("目标未能完全移除，请重试")
            return {"target_id": target_id, "removed": True}
        if operation in ("abnormal_state", "abnormal_frame"):
            from Scene.vehicle.spawn_vehicle import AirSimClient, request as ue_request
            import base64
            import io
            import tempfile
            from PIL import Image
            with AirSimClient() as client, tempfile.TemporaryDirectory(prefix="city-observer-") as directory:
                result = ue_request(client, "frame" if operation == "abnormal_frame" else "state",
                                    _controller=Path(__file__).with_name("unreal_bridge.py"),
                                    _module_name="city_abnormal_web", _registry="_targets",
                                    target_id=request.get("target_id"), watch=request.get("watch", False),
                                    directory=directory)
                if operation == "abnormal_frame":
                    with Image.open(Path(directory) / result["filename"]) as source:
                        output = io.BytesIO()
                        source.convert("RGB").save(output, format="JPEG", quality=80)
                    return {"data": base64.b64encode(output.getvalue()).decode("ascii"), "session": result["session"]}
                return result
        raise ValueError("不支持的operation")

    def serve(self, stream, output):
        publish_lock = Lock()
        try:
            for line in stream:
                request_id, operation = None, None
                stop = stop_reader = None
                try:
                    request = json.loads(line)
                    if not isinstance(request, dict):
                        raise ValueError("请求必须是 JSON 对象")
                    request_id, operation = request.get("id"), request.get("operation")
                    def publish(event):
                        with publish_lock:
                            print(json.dumps({"id": request_id, "event": event}, ensure_ascii=False,
                                             allow_nan=False), file=output, flush=True)
                    if operation == 'track_vehicle':
                        stop = Event()

                        # 追踪使用独占通道。网页关闭输入时，让当前追踪完成返航。
                        def watch_stop():
                            stream.read()
                            stop.set()

                        stop_reader = Thread(target=watch_stop, name='track-stop')
                    # 能力内部的普通输出不进入 JSON 通信通道。
                    with redirect_stdout(sys.stderr):
                        result = self.handle(request, on_event=publish, stop=stop,
                                             start_stop_reader=stop_reader.start if stop_reader else None)
                    response = {"id": request_id, "result": result}
                except Exception as error:
                    message = str(error) if isinstance(error, (ValueError, RuntimeError, OSError)) else type(error).__name__
                    if isinstance(error, ModuleNotFoundError):
                        message = f"Python无法导入模块 {error.name}，请检查目录大小写及当前Python环境的依赖。"
                    elif operation in ("plan", "vision", "vision_description", "vision_warmup", "mission_briefing"):
                        try:
                            from LLM.utils.client import error_message
                            message = error_message(error)
                        except ImportError:
                            # 错误格式化依赖缺失时仍返回原始错误，不能再次异常导致进程退出。
                            pass
                    response = {"id": request_id, "error": message, "error_type": type(error).__name__}
                print(json.dumps(response, ensure_ascii=False, allow_nan=False), file=output, flush=True)
                if stop_reader is not None:
                    if stop_reader.ident is not None:
                        stop_reader.join()
                    break
        finally:
            self.close()

    def close(self):
        if self.briefing is not None:
            self.briefing.client.close()
            self.briefing = None
        if self.traffic is not None:
            from server.utils.traffic_pipeline import close_session
            close_session(self.traffic)
            self.traffic = None
        if self.vision is not None:
            self.vision.close()
            self.vision = None
        if self.vision_reviewer is not None:
            self.vision_reviewer.close()
            self.vision_reviewer = None
        if self.client is not None:
            self.client.close()
            self.client = self.planner = None


if __name__ == "__main__":
    try:
        PythonBridge().serve(sys.stdin, sys.stdout)
    except BrokenPipeError:
        raise SystemExit(1)
