"""Direct per-frame pose control for the local UE4 forest demonstrator."""
import math
import time

import airsim


def vector(v):
    return [float(getattr(v, axis + '_val')) for axis in 'xyz']


def sample(client, name):
    state = client.getMultirotorState(vehicle_name=name)
    position = vector(client.simGetObjectPose(name).position)
    local = vector(state.kinematics_estimated.position)
    velocity = vector(state.kinematics_estimated.linear_velocity)
    if not all(math.isfinite(value) for value in position + local + velocity):
        raise RuntimeError('无人机坐标无效')
    return state, position, local, velocity


TICK = 1 / 60


def survey_leg(rpc, args, stop):
    name = args['vehicle']
    state, position, local, _ = sample(rpc, name)
    offset = [a - b for a, b in zip(position, local)]
    speed = min(90., max(3., float(args['speed'])))
    goal = [a - b for a, b in zip(args['position'], offset)]
    transit = args.get('transit_z', args['position'][2]) - offset[2]
    path = [local, [*local[:2], transit], [*goal[:2], transit], goal]
    segments = list(zip(path, path[1:]))
    external = args.get('external', False)
    hover_seconds = max(0.0, float(args.get('hover_seconds') or 0.0))
    land_pose = args.get('land_pose')
    landing_stages = []
    pad_local = None
    pad_orientation = None
    load_hover = 0.0
    if isinstance(land_pose, (list, tuple)) and len(land_pose) == 4:
        wx, wy, wz, pad_yaw = [float(v) for v in land_pose]
        pad_local = [wx - offset[0], wy - offset[1], wz - offset[2]]
        delta_yaw = (pad_yaw + math.pi) % (2.0 * math.pi) - math.pi
        pad_orientation = airsim.to_quaternion(0.0, 0.0, pad_yaw)
        hover_z = min(goal[2], pad_local[2] - 2.5)
        hover_point = [pad_local[0], pad_local[1], hover_z]
        approach_point = [pad_local[0], pad_local[1], pad_local[2] - 2.5]
        approach_speed = min(speed, 12.0)
        touchdown_speed = min(speed, 2.5)
        # 补弹（12-20）：停在停机位上方 load_hover_m 处悬停，不落地；随后由 pad_load 播补给动画再落地。
        load_hover = float(args.get('load_hover_m') or 0.0)
        final_point = [pad_local[0], pad_local[1], pad_local[2] - load_hover] if load_hover > 0 else pad_local
        landing_stages = [
            (goal, hover_point, approach_speed, 0.0, 0.0, False, True),
            (hover_point, approach_point, approach_speed, 0.0, delta_yaw, False, True),
            (approach_point, final_point, touchdown_speed, pad_yaw, pad_yaw, True, False),
        ]
    if stop.is_set():
        raise RuntimeError('任务已停止')
    collision_time = rpc.simGetCollisionInfo(vehicle_name=name).time_stamp
    if not rpc.isApiControlEnabled(vehicle_name=name):
        rpc.enableApiControl(True, vehicle_name=name)

    def check(check_collision=True):
        if not rpc.isApiControlEnabled(vehicle_name=name):
            raise RuntimeError(f'{name} 控制权已释放')
        if check_collision:
            info = rpc.simGetCollisionInfo(vehicle_name=name)
            if info.has_collided and info.time_stamp != collision_time:
                raise RuntimeError(f'{name} 检测到碰撞')
        if rpc.simIsPause():
            raise RuntimeError('仿真已暂停')

    check()
    if not external:
        if state.landed_state == airsim.LandedState.Landed:
            if not rpc.armDisarm(True, vehicle_name=name):
                raise RuntimeError(f'{name} 拒绝解锁')
        # Release SimpleFlight's previous altitude hold. Only pose writes move the vehicle.
        duration = sum(math.dist(a, b) for a, b in segments) / speed
        duration += sum(math.dist(s, e) / seg_speed for s, e, seg_speed, *_ in landing_stages)
        duration += hover_seconds
        rpc.moveByVelocityAsync(0, 0, 0, duration + 15, yaw_mode=airsim.YawMode(True, 0), vehicle_name=name)

    north = airsim.to_quaternion(0, 0, 0)
    next_check = time.monotonic() + .15
    landed = False

    def run_segment(start, end, seg_speed, yaw_start, yaw_end, ignore_collision, check_collision):
        nonlocal next_check
        duration = math.dist(start, end) / seg_speed
        if not duration:
            return
        # Absolute time drives each frame. Skip missed frames without feedback or easing.
        origin = time.monotonic()
        while True:
            if stop.is_set():
                raise RuntimeError('任务已停止')
            now = time.monotonic()
            if now >= next_check:
                check(check_collision)
                next_check = now + .15
            elapsed = now - origin + TICK
            last = elapsed >= duration
            xyz = end if last else [a + (b - a) * elapsed / duration for a, b in zip(start, end)]
            if yaw_start == yaw_end:
                attitude = north if yaw_end == 0.0 else airsim.to_quaternion(0.0, 0.0, yaw_end)
            else:
                yaw = yaw_end if last else yaw_start + (yaw_end - yaw_start) * elapsed / duration
                attitude = airsim.to_quaternion(0.0, 0.0, yaw)
            rpc.simSetVehiclePose(
                airsim.Pose(airsim.Vector3r(*xyz), attitude),
                ignore_collision,
                vehicle_name=name,
            )
            if last:
                break
            stop.wait(max(0, now + TICK - time.monotonic()))

    try:
        for start, end in segments:
            run_segment(start, end, speed, 0.0, 0.0, False, True)
        if hover_seconds > 0 and not landing_stages:
            hover_end = time.monotonic() + hover_seconds
            while True:
                if stop.is_set():
                    raise RuntimeError('任务已停止')
                now = time.monotonic()
                if now >= next_check:
                    check(True)
                    next_check = now + .15
                rpc.simSetVehiclePose(
                    airsim.Pose(airsim.Vector3r(*goal), north),
                    False,
                    vehicle_name=name,
                )
                remaining = hover_end - now
                if remaining <= 1e-6:
                    break
                stop.wait(min(TICK, remaining))
        if landing_stages:
            for start, end, seg_speed, yaw_start, yaw_end, ignore_collision, check_collision in landing_stages:
                run_segment(start, end, seg_speed, yaw_start, yaw_end, ignore_collision, check_collision)
            if stop.is_set():
                raise RuntimeError('任务已停止')
            if load_hover > 0:
                pass  # 悬停等补给，不落地（finally 里 hoverAsync 托住）
            elif not external:
                try:
                    rpc.cancelLastTask(vehicle_name=name)
                except Exception:
                    pass
                try:
                    rpc.armDisarm(False, vehicle_name=name)
                except Exception:
                    pass
                kin = airsim.KinematicsState()
                zero = airsim.Vector3r(0.0, 0.0, 0.0)
                kin.position = airsim.Vector3r(*pad_local)
                kin.orientation = pad_orientation
                kin.linear_velocity = zero
                kin.angular_velocity = zero
                kin.linear_acceleration = zero
                kin.angular_acceleration = zero
                rpc.simSetKinematics(kin, True, vehicle_name=name)
                try:
                    rpc.enableApiControl(False, vehicle_name=name)
                except Exception:
                    pass
                landed = True
                stop.wait(0.25)
            else:
                rpc.simSetVehiclePose(
                    airsim.Pose(airsim.Vector3r(*pad_local), pad_orientation),
                    True,
                    vehicle_name=name,
                )
                try:
                    rpc.armDisarm(False, vehicle_name=name)
                except Exception:
                    pass
                try:
                    rpc.enableApiControl(False, vehicle_name=name)
                except Exception:
                    pass
                landed = True
    finally:
        if not external and not landed and rpc.isApiControlEnabled(vehicle_name=name):
            rpc.hoverAsync(vehicle_name=name)


# ---- 第 6 步（12-20）：投放灭火弹、基站补给。动画由 UE 插件 ForestUAV 的 forestuav.fx 命令播放，这里只管飞行与时序。
GRAVITY = 9.8
RESUPPLY_PER_BALL_S = 1.55   # UE ForestFireFX：每枚飞行 1.2 s + 间隔 0.35 s


class _PoseFlight:
    """逐帧写位姿（同 survey_leg），供投放和补给两个短流程复用。"""

    def __init__(self, rpc, name, stop, budget_s):
        self.rpc, self.name, self.stop = rpc, name, stop
        state, position, local, _ = sample(rpc, name)
        self.offset = [a - b for a, b in zip(position, local)]
        self.local = local
        self.collision_time = rpc.simGetCollisionInfo(vehicle_name=name).time_stamp
        self.next_check = time.monotonic() + .15
        if stop.is_set():
            raise RuntimeError('任务已停止')
        if not rpc.isApiControlEnabled(vehicle_name=name):
            rpc.enableApiControl(True, vehicle_name=name)
        if state.landed_state == airsim.LandedState.Landed:
            if not rpc.armDisarm(True, vehicle_name=name):
                raise RuntimeError(f'{name} 拒绝解锁')
        rpc.moveByVelocityAsync(0, 0, 0, budget_s + 15, yaw_mode=airsim.YawMode(True, 0), vehicle_name=name)

    def to_local(self, world):
        return [a - b for a, b in zip(world, self.offset)]

    def check(self, check_collision=True):
        if self.stop.is_set():
            raise RuntimeError('任务已停止')
        now = time.monotonic()
        if now < self.next_check:
            return
        self.next_check = now + .15
        if not self.rpc.isApiControlEnabled(vehicle_name=self.name):
            raise RuntimeError(f'{self.name} 控制权已释放')
        if check_collision:
            info = self.rpc.simGetCollisionInfo(vehicle_name=self.name)
            if info.has_collided and info.time_stamp != self.collision_time:
                raise RuntimeError(f'{self.name} 检测到碰撞')
        if self.rpc.simIsPause():
            raise RuntimeError('仿真已暂停')

    def move(self, end, speed, yaw=0.0, ignore_collision=False):
        start = self.local
        duration = math.dist(start, end) / max(0.1, speed)
        attitude = airsim.to_quaternion(0.0, 0.0, yaw)
        origin = time.monotonic()
        while duration > 0:
            self.check(not ignore_collision)
            now = time.monotonic()
            elapsed = now - origin + TICK
            last = elapsed >= duration
            xyz = end if last else [a + (b - a) * elapsed / duration for a, b in zip(start, end)]
            self.rpc.simSetVehiclePose(airsim.Pose(airsim.Vector3r(*xyz), attitude), ignore_collision, vehicle_name=self.name)
            if last:
                break
            self.stop.wait(max(0, now + TICK - time.monotonic()))
        self.local = list(end)

    def hold(self, seconds, yaw=0.0, ignore_collision=False):
        attitude = airsim.to_quaternion(0.0, 0.0, yaw)
        end = time.monotonic() + seconds
        while True:
            self.check(not ignore_collision)
            self.rpc.simSetVehiclePose(airsim.Pose(airsim.Vector3r(*self.local), attitude), ignore_collision, vehicle_name=self.name)
            remaining = end - time.monotonic()
            if remaining <= 1e-6:
                break
            self.stop.wait(min(TICK, remaining))


def drop_run(rpc, args, stop, fx):
    """已在火点上方：水平对准真实火点并降到离地 agl → 悬停 1.5 s → 投弹 → 等落地后熄灭 → 观察 2 s → 爬回 climb_z。
    到达投放点即发 focus：机载画面 1 s 内拉远、压低到投放镜头（下落和爆开进画面），落地 2.5 s 后 UE 自行切回追尾。"""
    name = args['vehicle']
    target_n, target_e = [float(v) for v in args['target'][:2]]
    ground = float(args['ground'])
    agl = float(args.get('agl') or 40.0)
    speed = min(15.0, max(3.0, float(args.get('speed') or 8.0)))
    climb_z = float(args.get('climb_z', ground - agl))
    fall_s = math.sqrt(2 * agl / GRAVITY)
    pf = _PoseFlight(rpc, name, stop, 60 + fall_s)
    drop_point = pf.to_local([target_n, target_e, ground - agl])
    focused = dropped = False
    try:
        pf.move(drop_point, speed)
        fx('forestuav.fx focus %s %.2f %.2f' % (name, target_n, target_e))
        focused = True
        pf.hold(1.5)
        fx('forestuav.fx drop %s %.2f %.2f' % (name, target_n, target_e))
        dropped = True
        pf.hold(fall_s + 0.1)
        if args.get('actor'):
            fx('forestuav.fx extinguish %s' % args['actor'])
        pf.hold(2.0)
        pf.move(pf.to_local([target_n, target_e, min(climb_z, ground - agl)]), min(speed, 12.0))
        return {'dropped': True, 'fall_s': round(fall_s, 2), 'agl_m': agl}
    finally:
        if focused and not dropped:
            try:
                fx('forestuav.fx focus %s off' % name)
            except Exception:
                pass
        if rpc.isApiControlEnabled(vehicle_name=name):
            rpc.hoverAsync(vehicle_name=name)


def pad_load(rpc, args, stop, fx, pad_pose, external=False):
    """停机位上方 hover_m 处悬停补给 count 枚（UE 弹药架逐枚飞到机腹），然后落回停机位。"""
    name = args['vehicle']
    count = max(0, int(args.get('count') or 0))
    hover_m = float(args.get('hover_m') or 1.0)
    wx, wy, wz, pad_yaw = [float(v) for v in pad_pose]
    load_s = count * RESUPPLY_PER_BALL_S + 0.6
    pf = _PoseFlight(rpc, name, stop, 20 + load_s)
    pad_local = pf.to_local([wx, wy, wz])
    landed = False
    try:
        pf.move([pad_local[0], pad_local[1], pad_local[2] - hover_m], 1.5, pad_yaw, ignore_collision=True)
        if count:
            fx('forestuav.fx resupply %s %d' % (name, count))
        pf.hold(load_s, pad_yaw, ignore_collision=True)
        pf.move(pad_local, 1.0, pad_yaw, ignore_collision=True)
        if stop.is_set():
            raise RuntimeError('任务已停止')
        if not external:
            try:
                rpc.cancelLastTask(vehicle_name=name)
            except Exception:
                pass
            try:
                rpc.armDisarm(False, vehicle_name=name)
            except Exception:
                pass
            kin = airsim.KinematicsState()
            zero = airsim.Vector3r(0.0, 0.0, 0.0)
            kin.position = airsim.Vector3r(*pad_local)
            kin.orientation = airsim.to_quaternion(0.0, 0.0, pad_yaw)
            kin.linear_velocity = zero
            kin.angular_velocity = zero
            kin.linear_acceleration = zero
            kin.angular_acceleration = zero
            rpc.simSetKinematics(kin, True, vehicle_name=name)
        try:
            rpc.enableApiControl(False, vehicle_name=name)
        except Exception:
            pass
        landed = True
        stop.wait(0.25)
        return {'loaded': count, 'load_s': round(load_s, 2)}
    finally:
        if not landed and rpc.isApiControlEnabled(vehicle_name=name):
            rpc.hoverAsync(vehicle_name=name)
