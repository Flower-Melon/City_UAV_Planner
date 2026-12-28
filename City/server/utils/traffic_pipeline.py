"""高空车辆监测：取图、道路定位、测速、空地融合和证据保存；由网页统一调度。

UE也会加载本文件执行道路测量，因此相机、模型和探头读取依赖在调用时导入。
"""

from collections import Counter, deque
import json
import math
import time
from pathlib import Path
import uuid


TRACK_MAX_GAP_S = 3.0
TRACK_WINDOW_S = 1.5
DETECTION_CONFIDENCE = 0.60
TRACK_CONFIDENCE = 0.35
SPEED_MIN_SPAN_S = 0.6
SPEED_CONFIRMATION_S = 0.5
CONFIRMATION_MAX_GAP_S = 1.5
CLOCK_SYNC_INTERVAL_S = 1.0
ROAD_CELL_M = 4.0
ROAD_PREFETCH_CELLS = 3
FUSION_WINDOW_S = 60.0
FUSION_SAMPLE_INTERVAL_S = 3.0
FUSION_ROUTE_GATE_M = 14.0
MONITOR_ROAD_MARGIN_M = 40.0
_surface_world = None
_road_surfaces = {}


class GroundTraffic:
    """Read new roadside speeding observations in the selected patrol areas."""

    def __init__(self, zone_ids, speed_limit_kmh):
        from UAV.runtime.airsim_state import editor_log
        from UAV.utils.plan_search_path import _scope_geometry, _search_zones

        if not isinstance(zone_ids, list) or len(zone_ids) < 2:
            raise ValueError('路口监测需要至少两个巡查区域')
        zones = _search_zones()
        self.zone_ids = set(zone_ids)
        for zone in self.zone_ids:
            _scope_geometry(zones.get(zone))
        self.speed_limit_kmh = speed_limit_kmh
        self.log_path = editor_log()
        self.events_dir = self.log_path.parent.parent / 'TrafficProbes'
        self.started_at = self.simulation_time()
        self.cursor = None

    def simulation_time(self):
        from UAV.runtime.airsim_client import AirSimClient

        with AirSimClient(timeout=15) as client:
            # 让首次超速记录也可用于监控机到位后的空地融合。
            client.call('simRunConsoleCommand', 'citynpc.ProbeTruthFields 1')
            context = geometry_request(client, 'fusion_context', log_path=self.log_path)
        return context['simulation_time_s']

    def step(self):
        from Scene.probe.get_probe_records import _read_probe_records
        from UAV.runtime.airsim_client import AirSimClient

        try:
            page = _read_probe_records(self.events_dir, start=self.started_at, cursor=self.cursor)
        except FileNotFoundError:
            return []
        if self.cursor is not None and page['session'] != self.cursor['session']:
            self.started_at = self.simulation_time()
            self.cursor = None
            return []
        speeding = [row for row in page['records'] if isinstance(row.get('truth_id'), str)
                    and row['truth_id'] and math.isfinite(row['speed_kmh'])
                    and row['speed_kmh'] > self.speed_limit_kmh]
        alerts = []
        if speeding:
            # 路口可能跨街区，按当前车辆绑定的街区派机，不用探头坐标猜测归属。
            with AirSimClient(timeout=15) as client:
                context = geometry_request(client, 'fusion_context', log_path=self.log_path)
            owners = {target['id']: target['zone_id'] for target in context['targets']}
            triggered = set()
            for row in speeding:
                zone = owners.get(row['truth_id'])
                if zone not in self.zone_ids or zone in triggered:
                    continue
                triggered.add(zone)
                alerts.append({'zone_id': zone, 'truth_id': row['truth_id'], 'probe_id': row['probe'],
                               'speed_kmh': row['speed_kmh'], 't': row['t'], 'session': page['session']})
        # 查询失败时保留原游标，下一轮重试同一批告警。
        self.cursor = page['cursor']
        return alerts


def start_session(drone_id, zone_id, directory, speed_limit_kmh=60.0, *, probe_trigger=None):
    """监控机到位后创建会话；不执行飞行或调用飞行API。"""
    from Model.yolov8.predict import YoloPredictor
    from UAV.runtime.airsim_client import AirSimClient
    from UAV.runtime.airsim_state import WorldFrame, editor_log, vehicle_name
    from UAV.runtime.flight_control import vehicle_lock
    from UAV.runtime.kill_trees import CameraTreeFilter
    from UAV.utils.plan_search_path import search_scope

    search_scope({'zone_id': zone_id})
    if not math.isfinite(speed_limit_kmh) or speed_limit_kmh <= 0:
        raise ValueError("车辆限速必须大于0")
    predictor = YoloPredictor()
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    session = {'client': AirSimClient(timeout=15), 'lock': None, 'filter': None,
               'predictor': predictor, 'directory': directory,
               'speed_limit_kmh': float(speed_limit_kmh), 'tracks': {},
               'next_track_id': 1, 'last_track_time': None,
               'zone_id': zone_id, 'frames': 0, 'last_stamp': None,
               'clock_anchor': None, 'clock_rate': None, 'clock_rate_error': 0.0,
               'clock_history': deque(), 'clock_synced_at': 0.0,
               'road_cache': {}, 'camera_reference': None, 'fusion_context': None}
    try:
        client = session['client']
        name = vehicle_name(drone_id, client.call('listVehicles'))
        session['name'] = name
        lock = vehicle_lock(name)
        if not lock.acquire(blocking=False):
            raise RuntimeError('监控无人机仍有飞行任务，无法开始测速')
        session['lock'] = lock
        session['log_path'] = editor_log()
        # 使用探头现成的评估字段辅助单车演示的身份归属，车牌仍来自实际读牌记录。
        client.call('simRunConsoleCommand', 'citynpc.ProbeTruthFields 1')
        session['fusion'] = VehicleFusion(zone_id, session['log_path'], speed_limit_kmh)
        if probe_trigger is not None:
            session['fusion'].started_at = probe_trigger['t']
            session['fusion'].probe_session = probe_trigger['session']
        frame = WorldFrame(client)
        _, _, session['origin'] = frame.vehicle(name)
        session['scale'] = frame.scale
        session['filter'] = CameraTreeFilter(client, name)
        session['filter'].start(reclaim_stale=True)
        info = client.call('simGetCameraInfo', 'bottom_center', name, False)
        session['fov'] = float(info['fov'])
        if not math.isfinite(session['fov']) or not 0 < session['fov'] < 180:
            raise RuntimeError('监控相机视场角无效')
    except BaseException:
        close_session(session)
        raise
    return session


def step_session(session):
    """处理一帧，同时读取本街区探头并更新联合判别。"""
    # 单次取图/推理失败不销毁轨迹；下次有效曝光按仿真时间淘汰过期观测。
    started = time.perf_counter()
    report = _step_session(session)
    fusion_started = time.perf_counter()
    # 身份和路线随每秒的时钟同步一起更新，不再为每帧单独往返 UE。
    context = session['fusion_context']
    if context is None:
        context = geometry_request(session['client'], 'fusion_context', log_path=session['log_path'])
        session['fusion_context'] = context
    context = {**context, 'simulation_time_s': max(context['simulation_time_s'],
               report.get('simulation_time_s', context['simulation_time_s']))}
    report['fusion'] = session['fusion'].step(context, report['vehicles'], report['alerts'],
                                             report.get('simulation_time_s'))
    report['timings_ms']['fusion'] = round((time.perf_counter() - fusion_started) * 1000, 2)
    report['timings_ms']['total'] = round((time.perf_counter() - started) * 1000, 2)
    _write_json(session['directory'] / 'latest.json', report)
    return report


def close_session(session):
    """结束监测，撤销相机过滤并释放无人机任务锁。"""
    try:
        if session['filter'] is not None:
            session['filter'].close()
    finally:
        session['filter'] = None
        session['client'].close()
        if session['lock'] is not None:
            session['lock'].release()
            session['lock'] = None


def _step_session(session):
    started = time.perf_counter()
    image, exposure = _read_frame(session)
    timings = {'capture': round((time.perf_counter() - started) * 1000, 2)}
    if image is None:
        return {**exposure, 'frames': session['frames'], 'vehicles': [], 'alerts': [], 'timings_ms': timings}
    started = time.perf_counter()
    result = session['predictor'].predict(image, conf=TRACK_CONFIDENCE, save=False)
    timings['inference'] = round((time.perf_counter() - started) * 1000, 2)
    can_recover = bool(session['tracks'])
    detections = [d for d in result['detections'] if can_recover or d['confidence'] >= DETECTION_CONFIDENCE]
    size = result['image_size']
    rays = [(exposure['position_m'], camera_ray(detection['center_xy'],
             (size['width'], size['height']), exposure['camera_fov_deg'], exposure['camera_orientation_ned']))
            for detection in detections]
    started = time.perf_counter()
    positions = _project(session, rays) if rays else []
    timings['projection'] = round((time.perf_counter() - started) * 1000, 2)
    localized = []
    for detection, position in zip(detections, positions):
        if position is not None:
            localized.append({**detection, 'position_m': position})
    started = time.perf_counter()
    vehicles, speeding = _update_tracks(session, localized, exposure['simulation_time_s'],
                                                 time_uncertainty_s=exposure['time_uncertainty_s'])
    timings['tracking'] = round((time.perf_counter() - started) * 1000, 2)
    session['frames'] += 1
    if speeding:
        # 告警前再校准一次，避免暂停/时间倍率变化期间的外推时间产生误报。
        started = time.perf_counter()
        changed = _sync_clock(session)
        timings['clock_check'] = round((time.perf_counter() - started) * 1000, 2)
        checked_time = None if changed else _frame_time(session, int(exposure['capture_time_ns']))[0]
        if changed or abs(checked_time - exposure['simulation_time_s']) > exposure['time_uncertainty_s']:
            _reset_tracks(session)
            return {'status': 'timing_unstable', 'frames': session['frames'], 'vehicles': [], 'alerts': [],
                    'timings_ms': timings}
    started = time.perf_counter()
    alerts = _save_evidence(session, image, exposure, speeding) if speeding else []
    timings['evidence'] = round((time.perf_counter() - started) * 1000, 2)
    report = {'status': 'running', 'frames': session['frames'], 'vehicles': vehicles, 'alerts': alerts,
              'detection_count': len(result['detections']), 'localized_count': len(localized), 'timings_ms': timings,
              'unlocated_count': len(detections) - len(localized), **exposure}
    return report


def _reset_tracks(session):
        # 不复用旧编号，避免网页把复位后的新轨迹当作之前的车辆。
        session['tracks'].clear()
        session['last_track_time'] = None


def _match_tracks(session, positions, indices, *, low_confidence=False, excluded=()):
    distances = {}
    for key, track in session['tracks'].items():
        history = track['history']
        if key in excluded:
            continue
        dt = session['last_track_time'] - history[-1][0]
        velocity, _ = _track_velocity(history)
        expected = [history[-1][axis + 1] + velocity[axis] * dt for axis in (0, 1)]
        gate = min(65.0, 2.0 + (55.0 if len(history) < 2 else 15.0) * dt)
        if low_confidence and len(history) >= 2:
            gate = min(gate, 2.0 + 5.0 * dt)
        for index in indices:
            distance = math.dist(expected, positions[index][:2])
            if distance <= gate and abs(positions[index][2] - track['z']) <= 1.5:
                distances[key, index] = distance
    matches = {}
    for key in session['tracks']:
        candidates = sorted((distance, index) for (other, index), distance in distances.items() if other == key)
        if not candidates or len(candidates) > 1 and candidates[1][0] - candidates[0][0] < 1.5:
            continue
        distance, index = candidates[0]
        rivals = sorted((value, other) for (other, target), value in distances.items() if target == index)
        if rivals[0][1] != key or len(rivals) > 1 and rivals[1][0] - distance < 1.5:
            continue
        matches[index] = key
    ambiguous = {key for key, _ in distances} - set(matches.values())
    return matches, ambiguous, {index for _, index in distances}


def _track_velocity(history):
        if len(history) < 2:
            return (0.0, 0.0), math.inf
        times = [sample[0] - history[-1][0] for sample in history]
        mean_t = sum(times) / len(times)
        means = [sum(sample[axis] for sample in history) / len(history) for axis in (1, 2)]
        denominator = sum((t - mean_t) ** 2 for t in times)
        if denominator < 1e-8:
            return (0.0, 0.0), math.inf
        velocity = tuple(sum((t - mean_t) * (sample[axis] - means[axis - 1])
                             for t, sample in zip(times, history)) / denominator for axis in (1, 2))
        residual = math.sqrt(sum(sum((sample[axis + 1] - means[axis] - velocity[axis] * (t - mean_t)) ** 2
                                    for axis in (0, 1)) for t, sample in zip(times, history)) / len(history))
        return velocity, residual


def _update_tracks(session, detections, timestamp_s, *, time_uncertainty_s=0.0):
        """detections需包含position_m；只对连续、无歧义的观测生成超速事件。"""
        if not math.isfinite(timestamp_s) or timestamp_s < 0:
            raise ValueError("拍摄时间无效")
        if not math.isfinite(time_uncertainty_s) or not 0 <= time_uncertainty_s <= 1.0:
            raise ValueError("拍摄时间误差过大")
        if session['last_track_time'] is not None and timestamp_s <= session['last_track_time']:
            _reset_tracks(session)
        session['last_track_time'] = timestamp_s
        session['tracks'] = {key: track for key, track in session['tracks'].items()
                       if timestamp_s - track['history'][-1][0] <= TRACK_MAX_GAP_S}
        positions = []
        for detection in detections:
            point = detection["position_m"]
            if len(point) != 3 or any(not math.isfinite(v) for v in point):
                raise ValueError("车辆世界坐标无效")
            positions.append(point)

        # 高置信度优先关联；低置信度也可续接初始观测，已有速度时收紧门限。
        high = [i for i, d in enumerate(detections) if d.get('confidence', 1.0) >= DETECTION_CONFIDENCE]
        low = [i for i, d in enumerate(detections)
               if TRACK_CONFIDENCE <= d.get('confidence', 1.0) < DETECTION_CONFIDENCE]
        matches, ambiguous, high_candidates = _match_tracks(session, positions, high)
        recovered, low_ambiguous, _ = _match_tracks(session, positions, low, low_confidence=True,
                                                   excluded=set(matches.values()) | ambiguous)
        matches.update(recovered)
        for key, track in session['tracks'].items():
            if (key in ambiguous | low_ambiguous or track.get('last_over_time') is not None
                    and timestamp_s - track['last_over_time'] > CONFIRMATION_MAX_GAP_S):
                track['over_since'] = None

        measurements, alerts = [], []
        for index, (detection, position) in enumerate(zip(detections, positions)):
            key = matches.get(index)
            if key is None:
                # 关联有歧义时等待后续观测，不为同一辆车反复创建重叠轨迹。
                if index not in high or index in high_candidates:
                    continue
                key = session['next_track_id']
                session['next_track_id'] += 1
                session['tracks'][key] = {'history': deque(), 'z': position[2], 'over_since': None,
                                         'last_over_time': None, 'alerted': False}
            track = session['tracks'][key]
            history = track['history']
            history.append((timestamp_s, *position[:2], time_uncertainty_s))
            # 使用较短窗口跟随加减速和转弯；低帧率时仍保留最近3次观测。
            while len(history) > 3 and timestamp_s - history[0][0] > TRACK_WINDOW_S:
                history.popleft()
            track['z'] = position[2]
            velocity, residual = _track_velocity(history)
            span = timestamp_s - history[0][0]
            speed = math.hypot(*velocity)
            ready = len(history) >= 3 and span >= SPEED_MIN_SPAN_S and residual <= 0.75 and speed <= 55
            # 位置抖动和曝光时间区间都进入速度误差；以速度下界持续超限才告警。
            error = (3.6 * (max(0.4, 2 * residual) + 2 * speed * max(p[3] for p in history)) / span
                     if ready else None)
            kmh = speed * 3.6 if ready else None
            overspeed = ready and kmh - error > session['speed_limit_kmh']
            if overspeed:
                if track['over_since'] is None:
                    track['over_since'] = timestamp_s
                track['last_over_time'] = timestamp_s
            elif ready:
                # 可靠的未超速观测立即中断确认；短暂无法测速不等同于车辆减速。
                track['over_since'] = None
                track['last_over_time'] = None
            measurement = {
                **detection, 'track_id': key, 'speed_kmh': round(kmh, 1) if ready else None,
                'speed_error_kmh': round(error, 1) if ready else None,
                'speed_limit_kmh': session['speed_limit_kmh'],
                'overspeed': bool(overspeed and timestamp_s - track['over_since'] >= SPEED_CONFIRMATION_S),
                'trajectory': [[round(p[0], 6), round(p[1], 3), round(p[2], 3)] for p in history],
            }
            measurements.append(measurement)
            if measurement['overspeed'] and not track['alerted']:
                track['alerted'] = True
                alerts.append(measurement)
        return measurements, alerts


def _read_frame(session):
    import numpy as np
    from UAV.runtime.airsim_state import vector

    motion = session['client'].call('simGetGroundTruthKinematics', session['name'])
    if math.hypot(*vector(motion['linear_velocity'])) * session['scale'] > 0.5:
        _reset_tracks(session)
        session['road_cache'].clear()
        session['camera_reference'] = None
        return (None, {'status': 'stabilizing'})
    if session['client'].call('simIsPaused'):
        session['clock_anchor'] = session['clock_rate'] = None
        return (None, {'status': 'paused'})
    if session['clock_anchor'] is None or time.monotonic() - session['clock_synced_at'] >= CLOCK_SYNC_INTERVAL_S:
        _sync_clock(session)
    responses = session['client'].call('simGetImages', [
        {'camera_name': 'bottom_center', 'image_type': 0, 'pixels_as_float': False, 'compress': False}
    ], session['name'], False)
    if len(responses) != 1:
        raise RuntimeError('监控相机未返回图片')
    response = responses[0]
    stamp = int(response.get('time_stamp') or 0)
    if stamp <= 0:
        raise RuntimeError('监控图片缺少曝光时间戳')
    if session['last_stamp'] is not None and stamp <= session['last_stamp']:
        if stamp < session['last_stamp']:
            _reset_tracks(session)
            session['road_cache'].clear()
        session['clock_anchor'] = session['clock_rate'] = None
        session['last_stamp'] = stamp
        return (None, {'status': 'paused'})
    session['last_stamp'] = stamp
    if session['clock_rate'] is None:
        _sync_clock(session)
    if session['clock_rate'] is None:
        return (None, {'status': 'timing_unstable'})
    timestamp, uncertainty = _frame_time(session, stamp)
    if uncertainty > _timing_tolerance(session):
        _sync_clock(session)
        if session['clock_rate'] is None:
            return (None, {'status': 'timing_unstable'})
        timestamp, uncertainty = _frame_time(session, stamp)
        if uncertainty > _timing_tolerance(session):
            return (None, {'status': 'timing_unstable', 'time_uncertainty_s': uncertainty})
    raw = response.get('image_data_uint8')
    if isinstance(raw, str):
        raw = raw.encode('utf-8', 'surrogateescape')
    width, height = response.get('width', 0), response.get('height', 0)
    if not raw or width <= 0 or height <= 0 or len(raw) != width * height * 3:
        raise RuntimeError('监控相机返回空图片')
    # AirSim未压缩的Scene图像为BGR，避免4K PNG编码/解码阻塞下一帧采样。
    image = np.frombuffer(bytes(raw), dtype=np.uint8).reshape(height, width, 3)
    local = vector(response['camera_position'])
    position = [session['origin'][0] + local[0] * session['scale'],
                session['origin'][1] + local[1] * session['scale'],
                session['origin'][2] - local[2] * session['scale']]
    orientation = response['camera_orientation']
    q = [orientation[k] for k in ('w_val', 'x_val', 'y_val', 'z_val')]
    reference = session['camera_reference']
    if reference is not None and (math.dist(position, reference[0]) > 0.5
            or abs(sum(a * b for a, b in zip(q, reference[1]))) < math.cos(math.radians(1) / 2)):
        _reset_tracks(session)
        session['road_cache'].clear()
        reference = None
    if reference is None:
        session['camera_reference'] = (position, q)
    return image, {
        'status': 'running', 'position_m': position,
        'camera_orientation_ned': response['camera_orientation'], 'camera_fov_deg': session['fov'],
        'capture_time_ns': str(stamp), 'simulation_time_s': timestamp, 'time_uncertainty_s': uncertainty,
    }


def _sync_clock(session):
    """定期以UE时间校准AirSim曝光时钟；变化或回退时重新建立映射。"""
    current = _clock(session)
    if 'capture_clock_ns' not in current:
        raise RuntimeError('AirSim与UE时钟未能对齐')
    previous = session['clock_anchor']
    changed = False
    current['error_s'] = (current['frame_delta_s'] +
                          current['clock_error_ns'] / 1e9 * max(current['dilation'], 1.0))
    if previous is not None:
        dt = (int(current['capture_clock_ns']) - int(previous['capture_clock_ns'])) / 1e9
        elapsed = current['simulation_time_s'] - previous['simulation_time_s']
        changed = (dt <= 0 or elapsed <= 0 or current['dilation'] != previous['dilation'])
        if not changed and session['clock_rate'] is not None:
            changed = abs(elapsed - dt * session['clock_rate']) > max(0.15, current['error_s'] + previous['error_s'])
    if changed:
        _reset_tracks(session)
        session['road_cache'].clear()
        session['clock_rate'] = None
    history = session['clock_history']
    if previous is None or changed:
        history.clear()
    history.append(current)
    while len(history) > 2 and current['simulation_time_s'] - history[0]['simulation_time_s'] > 5.0:
        history.popleft()
    if len(history) >= 2:
        reference = history[0]
        dt = (int(current['capture_clock_ns']) - int(reference['capture_clock_ns'])) / 1e9
        session['clock_rate'] = (current['simulation_time_s'] - reference['simulation_time_s']) / dt
        session['clock_rate_error'] = (current['error_s'] + reference['error_s']) / dt
    session['clock_anchor'] = current
    session['clock_synced_at'] = time.monotonic()
    return changed


def _timing_tolerance(session):
    # 低帧率时允许一帧量级的曝光误差，误差仍进入测速下界计算。
    return min(1.0, max(0.15, session['clock_anchor']['frame_delta_s'] * 1.5))


def _frame_time(session, stamp):
    anchor = session['clock_anchor']
    elapsed = (stamp - int(anchor['capture_clock_ns'])) / 1e9
    return (anchor['simulation_time_s'] + elapsed * session['clock_rate'],
            anchor['error_s'] + abs(elapsed) * session['clock_rate_error'])


def _clock(session):
    first = _clock_sample(session)
    result = geometry_request(session['client'], 'clock', log_path=session['log_path'])
    second = _clock_sample(session)
    value = result['simulation_time_s']
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise RuntimeError('UE仿真时间无效')
    session['fusion_context'] = {'simulation_time_s': value, 'targets': result['targets']}
    wall = int(result['wall_time_ns'])
    elapsed = second[0] - first[0]
    delta = second[1] - first[1]
    if elapsed > 0 and delta > 0 and (first[0] <= wall <= second[0]):
        fraction = (wall - first[0]) / elapsed
        result['capture_clock_ns'] = str(round(first[1] + fraction * delta))
        result['clock_error_ns'] = (max(first[2], second[2]) / 2 + 16000000) * delta / elapsed
    return result


def _clock_sample(session):
    wall = time.time_ns()
    start = time.perf_counter_ns()
    state = session['client'].call('getMultirotorState', session['name'])
    elapsed = time.perf_counter_ns() - start
    timestamp = int(state.get('timestamp') or 0)
    if timestamp <= 0:
        raise RuntimeError('AirSim状态时间戳无效')
    return (wall + elapsed // 2, timestamp, elapsed)


def _project(session, rays):
    points = [None] * len(rays)
    missing = []
    for index, (position, direction) in enumerate(rays):
        hits = []
        for patch in session['road_cache'].values():
            normal, point = patch['normal'], patch['point_m']
            denominator = sum(a * b for a, b in zip(normal, direction))
            if abs(denominator) < 1e-8:
                continue
            distance = sum(n * (p - v) for n, p, v in zip(normal, point, position)) / denominator
            if distance <= 0:
                continue
            projected = [p + distance * d for p, d in zip(position, direction)]
            x0, y0, x1, y1 = patch['bounds_m']
            if x0 <= projected[0] <= x1 and y0 <= projected[1] <= y1:
                hits.append((distance, projected))
        if hits:
            points[index] = min(hits, key=lambda hit: hit[0])[1]
        else:
            missing.append(index)
    if missing:
        result = geometry_request(session['client'], 'project', rays=[rays[i] for i in missing],
                                  log_path=session['log_path'])
        if len(result['points']) != len(missing):
            raise RuntimeError('道路定位结果数量不一致')
        for index, point in zip(missing, result['points']):
            points[index] = point
        for patch in result['surfaces']:
            session['road_cache'][tuple(patch['key'])] = patch
    return points


def exposure_time(before, after, stamp):
    start, end = (before['simulation_time_s'], after['simulation_time_s'])
    clock_key = 'capture_clock_ns' if 'capture_clock_ns' in before and 'capture_clock_ns' in after else 'wall_time_ns'
    wall_start = int(before.get(clock_key, 0))
    wall_end = int(after.get(clock_key, 0))
    deltas = [before.get('frame_delta_s', 0), after.get('frame_delta_s', 0)]
    # 图像时间戳先与AirSim时钟对齐，再换算成UE游戏时间。
    if (wall_start <= stamp <= wall_end and wall_end > wall_start and end - start <= 2.0
            and all(math.isfinite(v) and v > 0 for v in deltas)
            and before.get('dilation') == after.get('dilation')):
        fraction = (stamp - wall_start) / (wall_end - wall_start)
        sync_error = max(before.get('clock_error_ns', 0), after.get('clock_error_ns', 0))
        uncertainty = max(deltas) + sync_error / (wall_end - wall_start) * (end - start)
        return (start + fraction * (end - start), uncertainty)
    return ((start + end) / 2, (end - start) / 2)


def camera_ray(center, size, fov, orientation):
    width, height = size
    if not 0 < fov < 180 or min(width, height) <= 0:
        raise ValueError('相机尺寸或视场角无效')
    q = [float(orientation[key]) for key in ('w_val', 'x_val', 'y_val', 'z_val')]
    if not all((math.isfinite(v) for v in (*q, *center))) or math.hypot(*q) < 1e-08:
        raise ValueError('曝光相机姿态或目标中心无效')
    norm = math.hypot(*q)
    w, x, y, z = (v / norm for v in q)
    focal = width / (2 * math.tan(math.radians(fov) / 2))
    vx, vy, vz = (1.0, (center[0] - width / 2) / focal, (center[1] - height / 2) / focal)
    tx, ty, tz = (2 * (y * vz - z * vy), 2 * (z * vx - x * vz), 2 * (x * vy - y * vx))
    direction = (vx + w * tx + y * tz - z * ty, vy + w * ty + z * tx - x * tz, -(vz + w * tz + x * ty - y * tx))
    length = math.hypot(*direction)
    if direction[2] / length > -0.5:
        raise ValueError('监控相机未朝向下方')
    return [v / length for v in direction]


def geometry_request(client, operation, *, rays=(), log_path=None, prefetch_cells=None):
    from UAV.runtime.airsim_state import _run_ue_json

    source = Path(__file__).resolve()
    token = 'WEB_TRAFFIC_GEOMETRY_' + uuid.uuid4().hex + ':'
    request = {'operation': operation, 'rays': list(rays)}
    if prefetch_cells is not None:
        request['prefetch_cells'] = prefetch_cells
    script = '\n'.join([
        'import importlib.util,sys,unreal,json',
        "name='city_traffic_pipeline'",
        'module=sys.modules.get(name)',
        'stamp=' + repr(source.stat().st_mtime_ns),
        "if module is None or getattr(module,'_stamp',None)!=stamp:",
        '    spec=importlib.util.spec_from_file_location(name,' + repr(str(source)) + ')',
        '    module=importlib.util.module_from_spec(spec)',
        '    spec.loader.exec_module(module)',
        '    module._stamp=stamp; sys.modules[name]=module',
        'try:',
        "    result={'ok':True,'result':module._dispatch(" + repr(request) + ')}',
        'except Exception as error:',
        "    result={'ok':False,'error':str(error)}",
        'unreal.log(' + repr(token) + '+json.dumps(result))',
    ])
    response = _run_ue_json(client, 'exec(' + repr(script) + ')', token,
                           'UE未接受车辆测量请求', 'UE未返回车辆测量结果', log_path=log_path,
                           poll_interval_s=0.01)
    if not response['ok']:
        raise RuntimeError(response['error'])
    return response['result']


def _save_evidence(session, image, exposure, speeding):
    from PIL import Image, ImageDraw, ImageFont

    capture = session['directory'] / 'capture'
    capture.mkdir(exist_ok=True)
    stem = f"{session['frames']:06d}"
    filename = stem + '.jpg'
    source = Image.fromarray(image[..., ::-1])
    source.save(capture / filename, quality=95)
    annotated = source.copy()
    draw = ImageDraw.Draw(annotated)
    try:
        font = ImageFont.truetype('arial.ttf', 18)
    except OSError:
        font = ImageFont.load_default()
    width, height = source.size
    alerts = []
    for target in speeding:
        x1, y1, x2, y2 = target['bbox_xyxy']
        box = [max(0, min(1000, x1 / width * 1000)), max(0, min(1000, y1 / height * 1000)),
               max(0, min(1000, x2 / width * 1000)), max(0, min(1000, y2 / height * 1000))]
        label = f"ID {target['track_id']}: {target['speed_kmh']:.1f} km/h"
        draw.line([tuple(p) for p in target['bbox_xyxyxyxy']] + [tuple(target['bbox_xyxyxyxy'][0])], fill='red', width=3)
        draw.text((max(0, x1), max(0, y1 - 24)), label, fill='red', font=font)
        alerts.append({
            **exposure, 'camera_position_m': exposure['position_m'],
            'event_id': f"vehicle_{target['track_id']}", 'track_id': target['track_id'],
            'image': filename, 'source_image': f'capture/{filename}',
            'speed_kmh': target['speed_kmh'], 'speed_limit_kmh': target['speed_limit_kmh'],
            'speed_error_kmh': target['speed_error_kmh'],
            'position_m': target['position_m'], 'trajectory': target['trajectory'],
            'description': f"车辆 {target['track_id']} 车速 {target['speed_kmh']:.1f} km/h，限速 {target['speed_limit_kmh']:g} km/h",
            'detections': [{'status': 'speeding', 'label': label, 'bbox': box}],
        })
    annotated.save(session['directory'] / (stem + '.annotated.jpg'), quality=95)
    _write_json(session['directory'] / (stem + '.json'), {'alerts': alerts})
    return alerts


def _write_json(path, value):
    temporary = path.with_suffix('.json.part')
    temporary.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2) + '\n', encoding='utf-8')
    for attempt in range(5):
        try:
            temporary.replace(path)
            break
        except PermissionError:
            # Windows 状态查看器可能短暂持有不允许替换的文件句柄。
            if attempt == 4:
                raise
            time.sleep(0.02)


def route_distance(point, route):
    return min(segment_distance(point, a, b) for a, b in zip(route, route[1:]))


def segment_distance(point, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = dx * dx + dy * dy
    fraction = max(0.0, min(1.0, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / length)) if length else 0.0
    return math.hypot(point[0] - a[0] - fraction * dx, point[1] - a[1] - fraction * dy)


def wrong_way(row, route):
    # 通行方向 approaching/departing 只表示相对镜头的方向，不等同于逆行。
    # 探头给出的车头方向与最近外围车道方向相反时，才认作逆行。
    a, b = min(zip(route, route[1:]), key=lambda pair: segment_distance(row['xy_m'], *pair))
    heading = math.radians(row['heading_deg'])
    return math.cos(heading) * (b[0] - a[0]) + math.sin(heading) * (b[1] - a[1]) < 0


class VehicleFusion:
    """单街区车辆融合：探头负责身份，高空 YOLO 负责沿途测速。"""

    def __init__(self, zone_id, log_path, speed_limit_kmh):
        from shapely.prepared import prep
        from UAV.utils.plan_search_path import search_scope

        root = Path(__file__).resolve().parents[2]
        self.events_dir = Path(log_path).parent.parent / 'TrafficProbes'
        self.zone_id = zone_id
        geometry, _ = search_scope({'zone_id': zone_id})
        self.coverage = prep(geometry.buffer(MONITOR_ROAD_MARGIN_M))
        self.probes = json.loads((root / 'Map/objects/traffic_probes.json').read_text(encoding='utf-8-sig'))['probes']
        self.limit = speed_limit_kmh
        self.cursor = None
        self.started_at = None
        self.last_time = None
        self.targets = {}
        self.probe_session = None
        self.pending_records = []

    def step(self, context, vehicles, alerts, observation_time=None):
        from Scene.probe.get_probe_records import _read_probe_records
        from shapely.geometry import LineString, Point

        now = context['simulation_time_s']
        if self.last_time is not None and now < self.last_time:
            self.targets.clear()
            self.cursor = self.started_at = None
            self.pending_records.clear()
        self.last_time = now
        if self.started_at is None:
            self.started_at = now
        demos = {item['id']: item for item in context['targets'] if item['zone_id'] == self.zone_id or
                 self.coverage.intersects(LineString(item['route']))}
        self.targets = {key: value for key, value in self.targets.items() if key in demos}
        for key, demo in demos.items():
            if key not in self.targets:
                self.targets[key] = {'target_id': key, 'plate': None, 'events': [], 'recent_events': [],
                                     'confirmed_at': None, 'confirmed_evidence': [],
                                     'position_m': None, 'last_seen_s': None, 'trail': [],
                                     'local_probes': [p for p in self.probes
                                                      if route_distance(p['xy_m'], demo['route']) <= 65
                                                      and (demo['zone_id'] == self.zone_id or
                                                           self.coverage.covers(Point(p['xy_m'][:2])))]}
        error = None
        try:
            page = _read_probe_records(events_dir=self.events_dir, cursor=self.cursor,
                                       start=self.started_at)
            if self.probe_session is not None and page['session'] != self.probe_session:
                # 新 Play 场次的历史不能与上一场混合。
                self.targets.clear()
                self.cursor = self.started_at = None
                self.pending_records.clear()
                self.probe_session = page['session']
                return self.snapshot(now, demos, '探头场次已变化，正在重新关联')
            self.cursor, self.probe_session = page['cursor'], page['session']
            rows = self.pending_records + page['records']
            # UE查询时钟后探头仍可能写入；稍晚的记录留到下一帧，不能推进游标后丢弃。
            self.pending_records = [row for row in rows if row['t'] > now]
            for row in rows:
                key = row.get('truth_id')
                if key not in demos or row['t'] > now or now - row['t'] > FUSION_WINDOW_S:
                    continue
                state, demo = self.targets[key], demos[key]
                if demo['zone_id'] != self.zone_id and not self.coverage.covers(Point(row['xy_m'][:2])):
                    continue
                if route_distance(row['xy_m'], demo['route']) > 65:
                    continue
                if row.get('read_ok') and row.get('plate'):
                    state['plate'] = row['plate']
                violations = []
                if row['speed_kmh'] > self.limit:
                    violations.append('speeding')
                if wrong_way(row, demo['route']):
                    violations.append('wrong_way')
                if violations:
                    self.add_event(state, {'source': 'probe', 't': row['t'], 'probe_id': row['probe'],
                                           'position_m': row['xy_m'], 'plate': row.get('plate'),
                                           'speed_kmh': row['speed_kmh'], 'violations': violations,
                                           'direction': row['direction']})
        except (OSError, ValueError) as failure:
            error = str(failure)
        matches = {}
        for key, demo in demos.items():
            # 使用实际图像的超速结果，结合路线与监控范围关联车辆。
            matches[key] = [v for v in vehicles if v['overspeed']
                            and route_distance(v['position_m'], demo['route']) <= FUSION_ROUTE_GATE_M
                            and (demo['zone_id'] == self.zone_id or
                                 self.coverage.covers(Point(v['position_m'][:2])))]
        owners = Counter(v['track_id'] for candidates in matches.values() for v in candidates)
        for key, candidates in matches.items():
            if len(candidates) != 1 or owners[candidates[0]['track_id']] != 1:
                continue
            state = self.targets[key]
            vehicle = candidates[0]
            stamp = observation_time if observation_time is not None else now
            state.update(position_m=vehicle['position_m'], last_seen_s=stamp,
                         speed_kmh=vehicle['speed_kmh'], track_id=vehicle['track_id'])
            state['trail'].append(vehicle['position_m'][:2])
            state['trail'] = state['trail'][-80:]
            evidence = next((a for a in alerts if a['track_id'] == vehicle['track_id']), None)
            if evidence:
                state['uav_event_id'] = evidence['event_id']
            self.add_event(state, {'source': 'uav', 't': stamp, 'track_id': vehicle['track_id'],
                                   'position_m': vehicle['position_m'], 'speed_kmh': vehicle['speed_kmh'],
                                   'violations': ['speeding'], 'uav_event_id': state.get('uav_event_id')})
        return self.snapshot(now, demos, error)

    @staticmethod
    def add_event(state, event):
        previous = next((e for e in reversed(state['events']) if e['source'] == event['source']), None)
        if previous and event['t'] - previous['t'] < FUSION_SAMPLE_INTERVAL_S:
            return
        state['events'].append(event)
        state['events'].sort(key=lambda e: e['t'])
        state['recent_events'] = sorted(state['recent_events'] + [event], key=lambda e: e['t'])[-2:]

    def snapshot(self, now, demos, error):
        records = []
        for key, state in self.targets.items():
            events = [event for event in state['events'] if now - event['t'] <= FUSION_WINDOW_S]
            state['events'] = events
            counts = Counter(event['source'] for event in events)
            if state['confirmed_at'] is None and counts['uav'] and counts['probe']:
                state['confirmed_at'] = now
                state['confirmed_evidence'] = list(events)
            status = 'confirmed' if state['confirmed_at'] is not None else 'observing' if events else 'waiting'
            records.append({**state, 'plate': state['plate'] if status == 'confirmed' else None,
                            'status': status, 'zone_id': self.zone_id,
                            'source_counts': {'uav': counts['uav'], 'probe': counts['probe']}})
        return {'window_s': FUSION_WINDOW_S, 'simulation_time_s': now, 'targets': records,
                'probe_session': self.probe_session, 'error': error,
                'association': '监控范围与车道关联 · 探头 truth_id 辅助归属'}


def _dispatch(request):
    import unreal
    global _surface_world

    world = unreal.EditorLevelLibrary.get_game_world()
    if world is None:
        raise RuntimeError('请先启动UE Play仿真')
    if request['operation'] in ('fusion_context', 'clock'):
        import sys
        module = sys.modules.get('city_abnormal_runtime')
        targets = []
        for name, item in getattr(module, '_vehicles', {}).items():
            if unreal.SystemLibrary.is_valid(item.actor) and item.actor.get_world() == world:
                targets.append({'id': name, 'zone_id': item.route['zone_id'],
                                'route': item.motion.loop.points})
        context = {'simulation_time_s': unreal.GameplayStatics.get_time_seconds(world), 'targets': targets}
        if request['operation'] == 'fusion_context':
            return context
    if request['operation'] == 'clock':
        import time
        return {**context,
                'wall_time_ns': str(time.time_ns()),
                'frame_delta_s': unreal.GameplayStatics.get_world_delta_seconds(world),
                'dilation': unreal.GameplayStatics.get_global_time_dilation(world)}
    if request['operation'] != 'project':
        raise ValueError('未知车辆测量操作')
    if world != _surface_world:
        _road_surfaces.clear()
        _surface_world = world
    origin = unreal.GameplayStatics.get_world_origin_location(world)
    ignored = unreal.GameplayStatics.get_all_actors_of_class(world, unreal.Pawn)
    points, surfaces = [], {}
    prefetched = False
    for position, direction in request['rays']:
        start = unreal.Vector(position[0] * 100 - origin.x, position[1] * 100 - origin.y, position[2] * 100 - origin.z)
        end = unreal.Vector(start.x + direction[0] * 200000, start.y + direction[1] * 200000, start.z + direction[2] * 200000)
        hit = _trace_road(unreal, world, ignored, origin, start, end)
        points.append(hit[0] if hit is not None else None)
        if hit is not None:
            point, normal = hit
            key = (math.floor(point[0] / ROAD_CELL_M), math.floor(point[1] / ROAD_CELL_M), round(point[2]))
            cells = [key]
            if not prefetched:
                # 每批最多预热一个28米邻域，避免高速车辆下一帧已离开当前4米单元。
                radius = request.get('prefetch_cells', ROAD_PREFETCH_CELLS)
                cells += [(key[0] + dx, key[1] + dy, key[2])
                          for dx in range(-radius, radius + 1)
                          for dy in range(-radius, radius + 1) if dx or dy]
                prefetched = True
            for cell in cells:
                view_key = (*cell, *(round(v * 2) for v in position))
                if view_key not in _road_surfaces:
                    patch = _measure_road_patch(unreal, world, ignored, origin, cell, point, normal, position)
                    if patch is not None or cell == key:
                        _road_surfaces[view_key] = patch
                if _road_surfaces.get(view_key) is not None:
                    surfaces[cell] = _road_surfaces[view_key]
    return {'points': points, 'surfaces': list(surfaces.values())}


def _trace_road(unreal, world, ignored, origin, start, end):
    direction = end - start
    # UE4.27内置Python 3.7：hypot仅接受两个参数，且没有math.dist。
    length = math.sqrt(direction.x ** 2 + direction.y ** 2 + direction.z ** 2)
    for _ in range(24):
        hit = unreal.SystemLibrary.line_trace_single_for_objects(
            world, start, end, [unreal.ObjectTypeQuery.OBJECT_TYPE_QUERY1],
            True, ignored, unreal.DrawDebugTrace.NONE, True)
        h = hit.to_tuple() if hit is not None else None
        if not h or not h[0]:
            return None
        component = h[10]
        mesh = component.get_editor_property('static_mesh') if isinstance(component, unreal.StaticMeshComponent) else None
        description = str(mesh)
        road = 'Roads_Road_' in description or 'Roads_Marking_' in description
        if not road and any(name in description for name in ('RN_R', 'RN_J', 'SM_RoadBake', 'SM_CityRoadSection')):
            material, _ = component.get_material_from_collision_face_index(h[14])
            road = any(word in str(material).lower() for word in ('road', 'asphalt', 'marking'))
        if road and h[7].z >= 0.65:
            return ([(h[5].x + origin.x) / 100, (h[5].y + origin.y) / 100, (h[5].z + origin.z) / 100],
                    [h[7].x, h[7].y, h[7].z])
        if not any(word in description.lower() for word in ('tree', 'vegetation', 'lamp', 'pole', '/static/car/', '/vehicles/')):
            return None
        start = unreal.Vector(h[5].x + direction.x / length * 5,
                              h[5].y + direction.y / length * 5, h[5].z + direction.z / length * 5)
    return None


def _measure_road_patch(unreal, world, ignored, origin, key, point, normal, camera_position):
    """只缓存九个采样点都属于同一局部路面的4米网格，坡度突变和路缘仍走射线。"""
    x0, y0 = key[0] * ROAD_CELL_M, key[1] * ROAD_CELL_M
    for fx in (0.01, 0.5, 0.99):
        for fy in (0.01, 0.5, 0.99):
            x, y = x0 + fx * ROAD_CELL_M, y0 + fy * ROAD_CELL_M
            z = point[2] - (normal[0] * (x - point[0]) + normal[1] * (y - point[1])) / normal[2]
            # 从监控相机检验可见性，防止把桥面/屋檐下方的道路误当成可见路面。
            start = unreal.Vector(*(v * 100 - o for v, o in zip(camera_position, (origin.x, origin.y, origin.z))))
            target = unreal.Vector(x * 100 - origin.x, y * 100 - origin.y, z * 100 - origin.z)
            direction = target - start
            length = math.sqrt(direction.x ** 2 + direction.y ** 2 + direction.z ** 2)
            end = unreal.Vector(target.x + direction.x / length * 50,
                                target.y + direction.y / length * 50, target.z + direction.z / length * 50)
            hit = _trace_road(unreal, world, ignored, origin, start, end)
            if (hit is None or sum((a - b) ** 2 for a, b in zip(hit[0], (x, y, z))) > 0.05 ** 2
                    or sum(a * b for a, b in zip(normal, hit[1])) < 0.999):
                return None
    return {'key': list(key), 'point_m': point, 'normal': normal,
            'bounds_m': [x0 + 0.04, y0 + 0.04, x0 + ROAD_CELL_M - 0.04, y0 + ROAD_CELL_M - 0.04]}
