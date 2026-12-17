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
        landing_stages = [
            (goal, hover_point, approach_speed, 0.0, 0.0, False, True),
            (hover_point, approach_point, approach_speed, 0.0, delta_yaw, False, True),
            (approach_point, pad_local, touchdown_speed, pad_yaw, pad_yaw, True, False),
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
