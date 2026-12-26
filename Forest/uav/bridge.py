"""AirSim RPC bridge: input requests and output results in newline-delimited JSON."""
import base64
from concurrent.futures import ThreadPoolExecutor
import io
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time

import airsim
from PIL import Image

from flight import drop_run, pad_load, survey_leg, sample, vector


ROOT = Path(__file__).resolve().parents[1]
MAP = json.loads((ROOT / 'map' / 'forest.json').read_text(encoding='utf-8'))
TERRAIN_BOUNDS = MAP['terrain_bounds']
# Use an off-terrain, underground effect as immutable level verification anchor so all 74 terrain effects can be pooled.
ANCHOR = next(
    (p for p in MAP['points'] if p['actor'] == 'P_Fire21'),
    MAP['verification'],
)
INSPECTOR = 'forest_inspector'
CHASE_CAMERA = 'back_center'
FIRE_RUNTIME = Path(__file__).resolve().parent / 'fire_entities_runtime.py'
ENTITY_RE = re.compile(r'^ForestFireEntity_(fire_smoke|fire|smoke)_(\d+)$')
ALL_HIDEABLE_ACTORS = [p['actor'] for p in MAP['points'] if p['actor'] != ANCHOR['actor']]
BASE_ACTOR = 'ForestUAVBase'
# 停机位与 UE 插件 ForestUAV 的 ForestUAVBase 一致（12-18，Config/ForestUAVBase.json）：物体原点在平台中心顶面，
# 一排 5 位沿物体 +X 排开、间距 4 m，整排向路侧（-Y）偏 1.3 m；落在平台上的机体中心比平台顶高约 0.2 m。
BASE_PAD_COUNT = 5
BASE_PAD_PITCH_M = 4.0
BASE_PAD_ROW_OFFSET_M = -1.3
BASE_PAD_CLEARANCE_M = 0.2
_RUNTIME_LOCK = threading.Lock()
_RESET_LOCK = threading.Lock()
_STATION_LOCK = threading.Lock()
_station_pads = None
out = threading.Lock()
mission_lock = threading.Lock()
inspector_lock = threading.Lock()
scene_lock = threading.Lock()
stop = threading.Event()
active_legs = set()
previous_positions = {}
mission_id = None
port = int(sys.argv[1])
clients = threading.local()


def client():
    if not hasattr(clients, 'rpc'):
        clients.rpc = airsim.MultirotorClient(ip='127.0.0.1', port=port, timeout_value=4)
    return clients.rpc


def simulation_settings(rpc):
    # UE 的 -settings 参数可以覆盖 Documents 下的默认文件。以本次 Play 实际加载的配置为准。
    return json.loads(rpc.getSettingsString())


def uses_external_physics(settings):
    return settings.get('PhysicsEngineName') == 'ExternalPhysicsEngine'


def reset_connection():
    global _station_pads
    with _STATION_LOCK:
        _station_pads = None
    rpc = getattr(clients, 'rpc', None)
    if rpc is not None:
        del clients.rpc
        rpc.client.close()


def emit(value):
    with out:
        print(json.dumps(value, ensure_ascii=False, allow_nan=False), flush=True)


def assert_scene(rpc):
    for ref in (ANCHOR, MAP.get('verification')):
        if not ref:
            continue
        actual = vector(rpc.simGetObjectPose(ref['actor']).position)
        if all(map(math.isfinite, actual)) and math.dist(actual, ref['position']) <= 2:
            return
    landscape = vector(rpc.simGetObjectPose('Landscape_2').position)
    if (
        all(map(math.isfinite, landscape))
        and abs(landscape[0] - TERRAIN_BOUNDS[0]) <= 2
        and abs(landscape[1] - TERRAIN_BOUNDS[1]) <= 5
    ):
        return
    raise RuntimeError('AirSim 不是已标定的森林 Overview 关卡')


def ue_request(rpc, operation, **parameters):
    with _RUNTIME_LOCK:
        with tempfile.TemporaryDirectory(prefix='forest-fire-') as directory:
            source = Path(directory) / 'request.json'
            result = Path(directory) / 'response.json'
            result.with_suffix('.tmp').touch()
            source.write_text(json.dumps({'operation': operation, **parameters}, allow_nan=False), encoding='utf-8')
            bootstrap = '\n'.join([
                'import sys,os,importlib.util',
                'path=' + repr(str(FIRE_RUNTIME)),
                "name='forest_fire_entities_runtime'",
                'r=sys.modules.get(name)',
                'stamp=os.stat(path).st_mtime_ns',
                'if r is None or getattr(r,"_source_stamp",None)!=stamp:',
                '    spec=importlib.util.spec_from_file_location(name,path)',
                '    r=importlib.util.module_from_spec(spec)',
                '    sys.modules[name]=r',
                '    spec.loader.exec_module(r)',
                '    r._source_stamp=stamp',
                'r.dispatch(' + repr(str(source)) + ',' + repr(str(result)) + ')',
            ])
            wrapped = 'try:\n' + '\n'.join('    ' + line for line in bootstrap.splitlines()) + '\n' + '\n'.join([
                'except Exception as error:',
                '    import json,traceback,unreal',
                '    from pathlib import Path',
                '    target=Path(' + repr(str(result)) + ')',
                "    tmp=target.with_suffix('.tmp')",
                "    tmp.write_text(json.dumps({'ok':False,'error':str(error)},ensure_ascii=False),encoding='utf-8')",
                '    os.replace(str(tmp),str(target))',
                '    unreal.log_warning(traceback.format_exc())',
            ])
            accepted = rpc.simRunConsoleCommand('py exec(' + ascii(wrapped) + ')')
            if accepted is not True:
                raise RuntimeError('UE 未接受 Python 运行时命令，请确认已启用 PythonScriptPlugin')
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                if result.exists():
                    response = json.loads(result.read_text(encoding='utf-8'))
                    if not response.get('ok'):
                        raise RuntimeError(response.get('error', '火情实体操作失败'))
                    return response.get('result')
                time.sleep(0.05)
            raise RuntimeError('UE 未返回火情实体执行结果，请检查 Output Log')


def encode_frame(rgb, captured_at):
    buffer = io.BytesIO()
    rgb.thumbnail((960, 540))
    rgb.save(buffer, 'JPEG', quality=79)
    return {'jpeg': base64.b64encode(buffer.getvalue()).decode('ascii'), 'time': captured_at}


def jpeg_frame(data):
    captured_at = int(time.time() * 1000)
    if not data:
        raise RuntimeError('AirSim 尚无相机画面')
    with Image.open(io.BytesIO(bytes(data))) as image:
        return encode_frame(image.convert('RGB'), captured_at)


def chase_frame(rpc, args):
    name = args['name']
    if args.get('configure', True):
        # AirSim applies camera poses relative to the built-in camera's mount.
        rpc.simSetCameraPose(CHASE_CAMERA, airsim.Pose(), vehicle_name=name)
        vehicle = rpc.simGetVehiclePose(name)
        mount = rpc.simGetCameraInfo(CHASE_CAMERA, vehicle_name=name).pose

        # Place the camera behind and above the vehicle in NED, aimed at its center.
        distance, height = 3.0, 2.0
        camera_offset = airsim.Vector3r(-distance, 0.0, -height)
        camera_aim = airsim.to_quaternion(-math.atan2(height, distance), 0.0, 0.0)
        # Convert the desired vehicle-relative pose into the camera mount's axes.
        world_offset = vehicle.orientation * camera_offset.to_Quaternionr() * vehicle.orientation.conjugate()
        mount_inverse = mount.orientation.conjugate()
        delta = vehicle.position - mount.position + airsim.Vector3r(*vector(world_offset))
        local_offset = mount_inverse * delta.to_Quaternionr() * mount.orientation
        local_aim = mount_inverse * vehicle.orientation * camera_aim
        pose = airsim.Pose(airsim.Vector3r(*vector(local_offset)), local_aim)
        rpc.simSetCameraPose(CHASE_CAMERA, pose, vehicle_name=name)
        rpc.simSetCameraFov(CHASE_CAMERA, 75.0, vehicle_name=name)
        ue_request(rpc, 'monitor-camera', vehicle=name)

    # AirSim returns BGR pixels when compression is disabled. Encode them directly to JPEG.
    request = airsim.ImageRequest(CHASE_CAMERA, airsim.ImageType.Scene, pixels_as_float=False, compress=False)
    frames = rpc.simGetImages([request], vehicle_name=name)
    captured_at = int(time.time() * 1000)
    if frames:
        frame = frames[0]
        pixel_count = frame.width * frame.height
        pixels = frame.image_data_uint8
        if pixel_count > 0 and len(pixels) == pixel_count * 3:
            rgb = Image.frombytes('RGB', (frame.width, frame.height), bytes(pixels), 'raw', 'BGR')
            return encode_frame(rgb, captured_at)
    return jpeg_frame(rpc.simGetImage(CHASE_CAMERA, airsim.ImageType.Scene, vehicle_name=name))


def scene_frame(rpc, args):
    with inspector_lock:
        if args.get('configure', True):
            assert_scene(rpc)
            actor = 'external_' + INSPECTOR
            cur_pose = rpc.simGetObjectPose(actor)
            current = vector(cur_pose.position)
            if not all(map(math.isfinite, current)):
                raise RuntimeError('场景相机未启动，请用森林设置重启仿真')
            target_actor = args.get('actor')
            if not isinstance(target_actor, str) or not ENTITY_RE.match(target_actor):
                raise RuntimeError('缺少有效的动态火点对象')
            info = ue_request(rpc, 'camera', actor=target_actor)
            cam = info.get('camera') or args.get('camera')
            expected = [float(v) for v in cam['position']]
            pitch = float(cam['pitch'])
            yaw = float(cam['yaw'])
            attitude = airsim.to_quaternion(pitch, 0.0, yaw)
            cq = cur_pose.orientation
            same_rot = (
                (abs(cq.w_val - attitude.w_val) < 0.01 and abs(cq.z_val - attitude.z_val) < 0.01 and abs(cq.y_val - attitude.y_val) < 0.01) or
                (abs(cq.w_val + attitude.w_val) < 0.01 and abs(cq.z_val + attitude.z_val) < 0.01 and abs(cq.y_val + attitude.y_val) < 0.01)
            )
            if math.dist(current, expected) > .1 or not same_rot:
                # External camera commands consume a relative pose; the map uses global NED.
                local = vector(rpc.simGetCameraInfo(INSPECTOR, external=True).pose.position)
                destination = [n + a - b for n, a, b in zip(expected, local, current)]
                rpc.simSetCameraPose(INSPECTOR, airsim.Pose(airsim.Vector3r(*destination), attitude), external=True)
                placed = vector(rpc.simGetObjectPose(actor).position)
                if not all(map(math.isfinite, placed)) or math.dist(placed, expected) > .15:
                    raise RuntimeError('场景相机未对准点位')
            rpc.simSetCameraFov(INSPECTOR, 75.0, external=True)

        request = airsim.ImageRequest(INSPECTOR, airsim.ImageType.Scene, pixels_as_float=False, compress=False)
        frames = rpc.simGetImages([request], external=True)
        captured_at = int(time.time() * 1000)
        if frames:
            frame = frames[0]
            pixel_count = frame.width * frame.height
            pixels = frame.image_data_uint8
            if pixel_count > 0 and len(pixels) == pixel_count * 3:
                rgb = Image.frombytes('RGB', (frame.width, frame.height), bytes(pixels), 'raw', 'BGR')
                return encode_frame(rgb, captured_at)
        return jpeg_frame(rpc.simGetImage(INSPECTOR, airsim.ImageType.Scene, external=True))


def snapshot(rpc, vehicle, save_path, ref_ground_z, settings):
    # No forward-camera fallback: only calibrated nadir frames are geolocated.
    # Query only a named camera from settings, never an unconfigured forward view.
    cameras = settings.get('Vehicles', {}).get(vehicle, {}).get('Cameras', {})
    name = 'recon' if 'recon' in cameras or '0' not in cameras else '0'
    if stop.is_set():
        raise RuntimeError('任务已停止')
    info = rpc.simGetCameraInfo(name, vehicle_name=vehicle)
    raw = rpc.simGetImage(name, airsim.ImageType.Scene, vehicle_name=vehicle)
    if not raw:
        raise RuntimeError(f'{vehicle} 向下航拍相机未返回画面')

    pose = rpc.simGetObjectPose(vehicle)
    cam_pos = vector(pose.position)
    _, _, yaw_rad = airsim.to_eularian_angles(pose.orientation)
    # 12-21：同一时刻记下其他无人机的位置，规划器据此剔除画面里被当成火的友机（机身红色部件、挂弹）。
    others = []
    for other in settings.get('Vehicles', {}):
        if other == vehicle:
            continue
        try:
            p = vector(rpc.simGetObjectPose(other).position)
        except Exception:
            continue
        if all(math.isfinite(v) for v in p):
            others.append({'name': other, 'x': round(p[0], 3), 'y': round(p[1], 3), 'z': round(p[2], 3)})

    save_path.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(io.BytesIO(bytes(raw))) as image:
        rgb = image.convert('RGB')
        w, h = rgb.size
        rgb.save(save_path, 'PNG')

    return {
        'image_path': str(save_path),
        'width': w,
        'height': h,
        'vehicle': vehicle,
        'camera': {
            'cx': round(cam_pos[0], 3),
            'cy': round(cam_pos[1], 3),
            'cz': round(cam_pos[2], 3),
            'yaw_deg': round(math.degrees(yaw_rad), 2),
            'fov_deg': round(info.fov, 3),
            'name': name,
            'width': w,
            'height': h,
            'ref_ground_z': round(ref_ground_z, 3),
            'others': others,
        },
    }


def list_fires(rpc):
    with scene_lock:
        assert_scene(rpc)
        res = ue_request(rpc, 'list', hideable_actors=ALL_HIDEABLE_ACTORS)
        return {
            'actors': res.get('items', []),
            'capacity': {'fire_smoke': 60, 'fire': 60, 'smoke': 60},
        }


def spawn_fire(rpc, args):
    with scene_lock:
        assert_scene(rpc)
        kind = args.get('kind', '')
        position = args.get('position')
        if kind not in ('fire_smoke', 'fire', 'smoke'):
            raise ValueError('不支持的火情类型')
        if not isinstance(position, list) or len(position) != 3 or not all(map(math.isfinite, position)):
            raise ValueError('火点三维坐标无效')
        res = ue_request(
            rpc,
            'spawn',
            actor=args.get('actor'),
            kind=kind,
            position=[float(v) for v in position],
            hideable_actors=ALL_HIDEABLE_ACTORS,
        )
    time.sleep(0.8)
    return res


def remove_fire(rpc, args):
    with scene_lock:
        assert_scene(rpc)
        actor = args.get('actor', '')
        if not isinstance(actor, str) or not ENTITY_RE.match(actor):
            raise ValueError('无效的动态火点对象')
        res = ue_request(rpc, 'remove', actor=actor)
        return {'actor': actor, 'removed': bool(res.get('removed'))}


def station_pad_poses(rpc, refresh=False):
    global _station_pads
    with _STATION_LOCK:
        if _station_pads is not None and not refresh:
            return _station_pads
    try:
        bp = rpc.simGetObjectPose(BASE_ACTOR)
        base_pos = vector(bp.position)
        _, _, base_yaw = airsim.to_eularian_angles(bp.orientation)
    except Exception:
        return {}
    if not all(map(math.isfinite, base_pos)) or not math.isfinite(base_yaw):
        return {}
    # 12-21 用户定：机头朝基站背侧（+V，原来朝马路）。朝马路时 AirSim 跟随镜头在 UAV_01 机后，落进红色弹药架。
    pad_yaw = base_yaw + math.pi / 2.0
    poses = {}
    for idx in range(BASE_PAD_COUNT):
        local_x = (idx - (BASE_PAD_COUNT - 1) * 0.5) * BASE_PAD_PITCH_M
        local_y = BASE_PAD_ROW_OFFSET_M
        wx = base_pos[0] + local_x * math.cos(base_yaw) - local_y * math.sin(base_yaw)
        wy = base_pos[1] + local_x * math.sin(base_yaw) + local_y * math.cos(base_yaw)
        wz = base_pos[2] - BASE_PAD_CLEARANCE_M
        poses[f'UAV_{idx + 1:02d}'] = (wx, wy, wz, pad_yaw)
    with _STATION_LOCK:
        _station_pads = poses
    return poses


def park_on_station_pads(rpc, pad_poses):
    if not pad_poses:
        return
    external_physics = uses_external_physics(simulation_settings(rpc))
    was_paused = rpc.simIsPause()
    rpc.simPause(True)
    try:
        for name in rpc.listVehicles():
            if name not in pad_poses:
                continue
            wx, wy, wz, pad_yaw = pad_poses[name]
            obj_pos = vector(rpc.simGetObjectPose(name).position)
            veh_pos = vector(rpc.simGetVehiclePose(name).position)
            target_local = [w - o + v for w, o, v in zip((wx, wy, wz), obj_pos, veh_pos)]
            orientation = airsim.to_quaternion(0.0, 0.0, pad_yaw)
            rpc.enableApiControl(True, vehicle_name=name)
            try:
                rpc.armDisarm(False, vehicle_name=name)
            except Exception:
                pass
            if external_physics:
                rpc.simSetVehiclePose(airsim.Pose(airsim.Vector3r(*target_local), orientation), True, vehicle_name=name)
            else:
                kin = airsim.KinematicsState()
                zero = airsim.Vector3r(0.0, 0.0, 0.0)
                kin.position = airsim.Vector3r(*target_local)
                kin.orientation = orientation
                kin.linear_velocity = zero
                kin.angular_velocity = zero
                kin.linear_acceleration = zero
                kin.angular_acceleration = zero
                rpc.simSetKinematics(kin, True, vehicle_name=name)
            try:
                rpc.enableApiControl(False, vehicle_name=name)
            except Exception:
                pass
    finally:
        rpc.simPause(was_paused)
    if not was_paused:
        time.sleep(0.35)


def reset_fleet():
    global mission_id
    with _RESET_LOCK:
        with mission_lock:
            stop.set()
            mission_id = None
        deadline = time.monotonic() + 8.0
        canceled = False
        while time.monotonic() < deadline:
            with mission_lock:
                remaining = sorted(active_legs)
            if not remaining:
                break
            if not canceled and deadline - time.monotonic() <= 6.5:
                canceled = True
                cancel_rpc = None
                try:
                    cancel_rpc = airsim.MultirotorClient(ip='127.0.0.1', port=port, timeout_value=4)
                    for name in remaining:
                        try:
                            cancel_rpc.cancelLastTask(vehicle_name=name)
                        except Exception:
                            pass
                        try:
                            cancel_rpc.enableApiControl(False, vehicle_name=name)
                        except Exception:
                            pass
                except Exception:
                    pass
                finally:
                    if cancel_rpc is not None:
                        try:
                            cancel_rpc.client.close()
                        except Exception:
                            pass
            time.sleep(0.05)

        rpc = airsim.MultirotorClient(ip='127.0.0.1', port=port, timeout_value=20)
        try:
            assert_scene(rpc)
            rpc.reset()
            try:
                rpc.simRunConsoleCommand('forestuav.fx reset')
            except Exception:
                pass
            previous_positions.clear()
            pad_poses = station_pad_poses(rpc, refresh=True)
            park_on_station_pads(rpc, pad_poses)
            for name in rpc.listVehicles():
                if not name.startswith('UAV_'):
                    continue
                try:
                    rpc.enableApiControl(False, vehicle_name=name)
                except Exception:
                    pass
        finally:
            try:
                rpc.client.close()
            except Exception:
                pass
        with mission_lock:
            stop.clear()
        return {'reset': True}


def fx_command(rpc):
    """第 6 步（12-20）：UE 插件 ForestUAV 的灭火动画命令（forestuav.fx …），插件未装时 UE 只会忽略。"""
    def run(text):
        if rpc.simRunConsoleCommand(text) is not True:
            raise RuntimeError('UE 未接受灭火动画命令：' + text)
    return run


class leg_guard:
    """与 leg 相同的互斥：同一架机同一时刻只执行一个航段/动作。"""
    def __init__(self, args):
        self.name = args['vehicle']; self.mission = args['mission']

    def __enter__(self):
        with mission_lock:
            if self.mission != mission_id or stop.is_set() or self.name in active_legs:
                raise RuntimeError('任务已取消或无人机正在执行其他航段')
            active_legs.add(self.name)

    def __exit__(self, *exc):
        with mission_lock:
            active_legs.discard(self.name)


def operation(op, args):
    global mission_id
    if op == 'begin':
        with mission_lock:
            if active_legs:
                raise RuntimeError('前一任务仍在停止')
            mission_id = args['mission']
            stop.clear()
        payloads = args.get('payloads') or {}
        if payloads:
            rpc = client()
            fx = fx_command(rpc)
            fx('forestuav.fx reset')
            for name, count in payloads.items():
                fx('forestuav.fx payload %s %d' % (name, int(count)))
        return {}
    if op == 'stop':
        with mission_lock:
            if args.get('mission') == mission_id:
                stop.set()
        return {}
    if op == 'reset':
        return reset_fleet()
    rpc = client()
    if op == 'leg':
        name = args['vehicle']
        with mission_lock:
            if args['mission'] != mission_id or stop.is_set() or name in active_legs:
                raise RuntimeError('任务已取消或无人机正在执行其他航段')
            active_legs.add(name)
        try:
            assert_scene(rpc)
            if rpc.simIsPause():
                raise RuntimeError('仿真已暂停')
            settings = simulation_settings(rpc)
            leg_args = dict(args, external=uses_external_physics(settings))
            if args.get('land'):
                pad = station_pad_poses(rpc).get(name)
                if pad:
                    leg_args['land_pose'] = list(pad)
            survey_leg(rpc, leg_args, stop)
            if args.get('frame') and not stop.is_set():
                recon_dir_arg = str(args.get('recon_dir') or '').strip()
                mission_arg = str(args.get('mission') or '').strip()
                if recon_dir_arg:
                    target_recon_dir = Path(recon_dir_arg)
                elif mission_arg and re.fullmatch(r'[a-zA-Z0-9_-]+', mission_arg):
                    target_recon_dir = ROOT / 'output' / mission_arg / 'recon'
                else:
                    target_recon_dir = ROOT / 'output' / 'recon'
                path = target_recon_dir / (args['frame'] + '_raw.png')
                return snapshot(rpc, name, path, args['ground'], settings)
            return {}
        finally:
            with mission_lock:
                active_legs.discard(name)
    if op == 'drop':
        with leg_guard(args):
            assert_scene(rpc)
            if rpc.simIsPause():
                raise RuntimeError('仿真已暂停')
            return drop_run(rpc, args, stop, fx_command(rpc))
    if op == 'load':
        with leg_guard(args):
            assert_scene(rpc)
            if rpc.simIsPause():
                raise RuntimeError('仿真已暂停')
            pad = station_pad_poses(rpc).get(args['vehicle'])
            if not pad:
                raise RuntimeError('找不到停机位')
            external = uses_external_physics(simulation_settings(rpc))
            return pad_load(rpc, args, stop, fx_command(rpc), list(pad), external)
    if op == 'state':
        if not rpc.ping():
            raise RuntimeError('AirSim 连接失败')
        assert_scene(rpc)
        external_physics = uses_external_physics(simulation_settings(rpc))
        paused = rpc.simIsPause()
        pad_poses = station_pad_poses(rpc)
        drones = []

        for name in rpc.listVehicles():
            if not name.startswith('UAV_'):
                continue
            try:
                state, position, local, velocity = sample(rpc, name)
                speed = math.hypot(*velocity)
                now = time.monotonic()
                last = previous_positions.get(name)
                if last and name in active_legs and now-last[0] > .01:
                    speed = math.dist(last[1], position)/(now-last[0])
                previous_positions[name] = (now, position)
                pad = pad_poses.get(name)
                base_m = list(pad[:3]) if pad else [a - b for a, b in zip(position, local)]
                on_pad = bool(
                    pad
                    and name not in active_legs
                    and math.hypot(position[0] - pad[0], position[1] - pad[1]) <= 1.2
                    and abs(position[2] - pad[2]) <= 0.8
                    and speed <= 0.5
                )
                airborne = (
                    False if on_pad else
                    position[2] < pad[2] - 1.0 if external_physics and pad else
                    local[2] < -1 if external_physics else
                    state.landed_state == airsim.LandedState.Flying
                )
                drones.append({'name': name, 'position_m': position,
                               'base_m': base_m, 'speed_m_s': speed,
                               'airborne': airborne, 'available': not paused and name not in active_legs and speed <= 2.0})
            except (ValueError, RuntimeError):
                continue
        return {'connected': True, 'drones': drones, 'paused': paused}
    if op == 'camera':
        return chase_frame(rpc, args)
    if op == 'scene-camera':
        return scene_frame(rpc, args)
    if op == 'fire-spawn':
        return spawn_fire(rpc, args)
    if op == 'fire-remove':
        return remove_fire(rpc, args)
    if op == 'fire-list':
        return list_fires(rpc)
    raise ValueError('Unknown bridge operation')


def run_request(request):
    try:
        emit({'id': request['id'], 'result': operation(request['op'], request['args'])})
    except Exception as error:
        reset_connection()
        emit({'id': request['id'], 'error': str(error)})


with ThreadPoolExecutor(max_workers=16) as pool:
    for line in sys.stdin:
        pool.submit(run_request, json.loads(line))
    stop.set()
