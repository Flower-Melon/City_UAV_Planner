"""巡查照片处理：行人检测、异常识别、标注及地面定位。"""

import json
import math
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from Model.yolov26.predict import CROP_SIZE

LOG_TIMEZONE = timezone(timedelta(hours=8))
# 仅在仿真巡查使用，较低分数的框仍需与曝光时的场景人物唯一匹配。
SIMULATION_PERSON_CONFIDENCE = 0.45
SIMULATION_PATIENT_MATCH_MARGIN_M = 1.0
SIMULATION_REVIEW_PADDING_M = 1.25
SIMULATION_PERSON_ID = re.compile(r"(patient|armed_person)_[0-9]+")
PENDING_DESCRIPTION = "已取得人员线索，正在核验画面。"
REVIEW_DESCRIPTION = "视觉核验暂未取得结果，请查看原图。"


def target_context(target):
    """给大模型标明当前裁剪图中的主要目标，避免归因到周边其他对象。"""
    x1, y1, x2, y2 = target["bbox_xyxy"]
    left, top, right, bottom = target["crop_bbox_xyxy"]
    box = [round((x1 - left) / (right - left) * 1000),
           round((y1 - top) / (bottom - top) * 1000),
           round((x2 - left) / (right - left) * 1000),
           round((y2 - top) / (bottom - top) * 1000)]
    return (f"待核验人员在当前裁剪图中的大致区域为{box}，坐标已归一化到0–1000。"
            "请结合框内及附近可能延伸到框外的身体、手持物和周边环境判断。"
            "只描述该目标在画面中的可见线索，不输出坐标。")


def validate_detections(detections):
    """校验由 YOLO 框和意图结果组合的异常目标列表。"""
    if not isinstance(detections, list) or not detections:
        raise ValueError("异常图片需要非空目标列表")
    for detection in detections:
        if (not isinstance(detection, dict)
                or set(detection) - {"visual_status", "bbox_source"} != {"status", "label", "bbox"}
                or detection.get("visual_status", "confirmed") not in ("pending", "confirmed", "unconfirmed")
                or detection.get("bbox_source", "yolo") not in ("yolo", "frame_projection")
                or not isinstance(detection["label"], str) or not detection["label"].strip()
                or len(detection["label"]) > 120):
            raise ValueError("人员线索需要有效的类别、核验状态、说明和检测框")
        categories = ("patient", "armed_person") if detection.get("visual_status", "confirmed") == "confirmed" else ("person",)
        if detection["status"] not in categories:
            raise ValueError("人员线索类别与视觉核验状态不匹配")
        box = detection["bbox"]
        if (not isinstance(box, list) or len(box) != 4
                or any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1000 for v in box)
                or box[0] >= box[2] or box[1] >= box[3]):
            raise ValueError("bbox必须为0到1000的[x_min,y_min,x_max,y_max]，且具有正面积")
    return detections


def save_annotated_image(image_path, detections, output_path):
    """按0–1000归一化坐标导出红框照片，保留原始巡查图片。"""
    validate_detections(detections)
    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(image_path) as source:
        image = source.convert("RGB")
    width, height = image.size
    draw = ImageDraw.Draw(image)
    line_width = max(2, min(width, height) // 300)
    try:
        font = ImageFont.truetype("msyh.ttc", max(14, min(width, height) // 45))
    except OSError:
        font = ImageFont.load_default()
    for detection in detections:
        x1, y1, x2, y2 = detection["bbox"]
        box = (x1 * width / 1000, y1 * height / 1000, x2 * width / 1000, y2 * height / 1000)
        draw.rectangle(box, outline="red", width=line_width)
        category = "人员线索"
        if detection.get("visual_status", "confirmed") == "confirmed":
            category = {"patient": "病人", "armed_person": "持刀人员"}[detection["status"]]
        label = f"{category}：{detection['label']}"[:40]
        bounds = draw.textbbox((0, 0), label, font=font)
        label_width, label_height = bounds[2] - bounds[0] + 8, bounds[3] - bounds[1] + 6
        left = max(0, min(box[0], width - label_width))
        top = max(0, box[1] - label_height)
        draw.rectangle((left, top, left + label_width, top + label_height), fill="red")
        draw.text((left + 4 - bounds[0], top + 3 - bounds[1]), label, font=font, fill="white")
    temporary = output.with_suffix(".part")
    image.save(temporary, format="JPEG", quality=95)
    temporary.replace(output)


def _camera_geometry(frame, width):
    fov = frame["camera_fov_deg"]
    if type(fov) not in (int, float) or not math.isfinite(fov) or not 0 < fov < 180:
        raise ValueError("曝光相机视场角无效")
    q = [frame["camera_orientation_ned"][key + "_val"] for key in "wxyz"]
    if any(type(v) not in (int, float) or not math.isfinite(v) for v in q):
        raise ValueError("曝光相机姿态无效")
    norm = math.hypot(*q)
    if norm < 1e-8:
        raise ValueError("曝光相机姿态无效")
    return tuple(v / norm for v in q), width / (2 * math.tan(math.radians(fov) / 2))


def _rotate(vector, quaternion):
    w, x, y, z = quaternion
    vx, vy, vz = vector
    tx, ty, tz = 2 * (y * vz - z * vy), 2 * (z * vx - x * vz), 2 * (x * vy - y * vx)
    return (vx + w * tx + y * tz - z * ty,
            vy + w * ty + z * tx - x * tz,
            vz + w * tz + x * ty - y * tx)


def capture_person_projections(frame, width, height):
    """将曝光时的人物范围投影到原图，供人物关联与漏检兜底共用。"""
    if not isinstance(frame, dict) or not frame.get("people_at_capture"):
        return {}
    try:
        cx, cy, cz = frame["position_m"]
        (w, x, y, z), focal = _camera_geometry(frame, width)
    except (ValueError, KeyError, TypeError):
        return {}
    inverse = (w, -x, -y, -z)
    projections = {}
    for person in frame["people_at_capture"]:
        if not isinstance(person, dict) or not SIMULATION_PERSON_ID.fullmatch(str(person.get("person_id", ""))):
            continue
        try:
            px, py, pz = person["center_m"]
            movement = person["movement_m"]
            if movement < 0 or not all(math.isfinite(value) for value in (cx, cy, cz, px, py, pz, movement)):
                continue
        except (KeyError, TypeError, ValueError):
            continue
        person_id = person["person_id"]
        radius = SIMULATION_PATIENT_MATCH_MARGIN_M if person_id.startswith("patient_") else 0.85
        points = []
        # 俯拍时，站姿和倒地姿态可能落在胶囊不同高度的投影上。
        for offset in (-0.85, 0, 0.85):
            depth, rightward, downward = _rotate((px - cx, py - cy, cz - pz - offset), inverse)
            if depth > 0:
                scale = focal / depth
                points.append((width / 2 + scale * rightward, height / 2 + scale * downward, scale))
        if points:
            projections[person_id] = (points, radius + movement / 2, movement <= 2.0)
    return projections


def capture_person_matches(frame, detections, width, height, *, projections=None):
    """按曝光位置在每个原图框内查找唯一人物，匹配过程不使用分类结果。"""
    if projections is None:
        projections = capture_person_projections(frame, width, height)
    matches = []
    for detection in detections:
        left, top, right, bottom = (value * size / 1000
                                    for value, size in zip(detection["bbox"], (width, height, width, height)))
        candidates = [person_id for person_id, (points, radius, stable) in projections.items() if stable and any(
            math.hypot(max(left - u, 0, u - right), max(top - v, 0, v - bottom)) <= scale * radius
            for u, v, scale in points)]
        matches.append(candidates[0] if len(candidates) == 1 else None)
    return matches


def projected_person_bounds(projection, width, height, *, padding=0):
    points, radius, _ = projection
    radius += padding
    left = max(0, math.floor(min(u - scale * radius for u, _, scale in points)))
    top = max(0, math.floor(min(v - scale * radius for _, v, scale in points)))
    right = min(width, math.ceil(max(u + scale * radius for u, _, scale in points)))
    bottom = min(height, math.ceil(max(v + scale * radius for _, v, scale in points)))
    return [left, top, right, bottom] if left < right and top < bottom else None


def locate_target(image_path, bbox):
    """bbox为原图0–1000归一化框；返回地面UE世界XYZ米制坐标。

    不使用模型猜测世界坐标，也不以分析时无人机的位置代替曝光位置。
    缺少相机记录或射线未命中静态地面时直接报错，不派发投递。
    """
    from UAV.runtime.airsim_client import AirSimClient
    from UAV.runtime.airsim_state import _run_ue_json
    from UAV.utils.plan_flight_path import _xyz

    path = Path(image_path)
    if (not isinstance(bbox, list) or len(bbox) != 4
            or any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1000 for v in bbox)
            or bbox[0] >= bbox[2] or bbox[1] >= bbox[3]):
        raise ValueError("目标框必须为0–1000归一化的有效bbox")
    frames = json.loads((path.parent / "frame.json").read_text(encoding="utf-8"))
    frame = next((item for item in frames if item.get("image") == path.name), None)
    if not frame or "camera_orientation_ned" not in frame or "camera_fov_deg" not in frame:
        raise ValueError("目标照片缺少曝光相机姿态或视场角，无法定位地面位置")
    position = _xyz(frame["position_m"], "曝光位置")
    with Image.open(path) as image:
        width, height = image.size
    quaternion, focal = _camera_geometry(frame, width)
    # AirSim相机局部轴：X向前、Y向右、Z向下。使用原图框中心。
    vx, vy, vz = (1.0, ((bbox[0] + bbox[2]) / 2000 * width - width / 2) / focal,
                  ((bbox[1] + bbox[3]) / 2000 * height - height / 2) / focal)
    ned = _rotate((vx, vy, vz), quaternion)
    length = math.hypot(*ned)
    direction = (ned[0] / length, ned[1] / length, -ned[2] / length)
    if direction[2] >= -0.1:
        raise RuntimeError("目标定位射线未朝向地面")
    end = [p + d * 2000 for p, d in zip(position, direction)]
    start_cm, end_cm = ([v * 100 for v in point] for point in (position, end))
    token = "WEB_TARGET_GROUND_" + uuid.uuid4().hex + ":"
    # WorldStatic对象射线排除病人和无人机，取得药箱所需的地面高度。
    code = (
        "import unreal,json; w=unreal.EditorLevelLibrary.get_game_world(); "
        "o=unreal.GameplayStatics.get_world_origin_location(w); "
        "a=" + repr(start_cm) + "; b=" + repr(end_cm) + "; "
        "s=unreal.Vector(a[0]-o.x,a[1]-o.y,a[2]-o.z); "
        "e=unreal.Vector(b[0]-o.x,b[1]-o.y,b[2]-o.z); "
        "hit=unreal.SystemLibrary.line_trace_single_for_objects(w,s,e,"
        "[unreal.ObjectTypeQuery.OBJECT_TYPE_QUERY1],False,[],unreal.DrawDebugTrace.NONE,True); "
        "d=hit.to_tuple() if hit else None; p=d[5] if d and d[0] else None; "
        "unreal.log(" + repr(token) + "+json.dumps({'target_position':"
        "[(p.x+o.x)/100,(p.y+o.y)/100,(p.z+o.z)/100] if p is not None else None}))"
    )
    with AirSimClient() as client:
        result = _run_ue_json(client, code, token, "目标地面定位命令未执行", "UE未返回目标地面定位结果")
    target = result.get("target_position")
    if target is None:
        raise RuntimeError("目标框投射未命中静态地面")
    return list(_xyz(target, "地面投递点"))


def locate_patient(image_path, bbox):
    """保留病人定位入口；两类异常人员共用同一坐标计算方法。"""
    return locate_target(image_path, bbox)


def _analyze_target(analyzer, crop, target, record):
    context = target_context(target)
    record["llm_request_started_at"] = datetime.now(LOG_TIMEZONE).isoformat(timespec="milliseconds")
    started = time.perf_counter()
    try:
        return analyzer(crop, context=context)
    finally:
        record["llm_duration_ms"] = round((time.perf_counter() - started) * 1000, 3)
        record["llm_request_finished_at"] = datetime.now(LOG_TIMEZONE).isoformat(timespec="milliseconds")


def _write_report(image_path, output_dir, report):
    output_dir.mkdir(parents=True, exist_ok=True)
    if report["detections"]:
        annotation = output_dir / "abnormal" / image_path.name
        save_annotated_image(image_path, report["detections"], annotation)
        report["annotated_image"] = f"abnormal/{image_path.name}"
    report_path = output_dir / f"{image_path.stem}.json"
    temporary = report_path.with_suffix(".json.part")
    temporary.write_text(json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(report_path)


def describe_simulation_target(image_path, index, get_analyzer):
    """复核当前照片中的指定人员线索并更新本次照片记录。"""
    output_dir = image_path.parent.parent / "llm_analysis"
    report = json.loads((output_dir / f"{image_path.stem}.json").read_text(encoding="utf-8"))
    if (report.get("analysis_source") != "simulation" or type(index) is not int
            or not 0 <= index < len(report["detections"])):
        raise ValueError("需要本次巡查中有效的人员线索编号")
    detection = report["detections"][index]
    person_id = report["person_matches"][index]
    expected = person_id.rsplit("_", 1)[0]
    target = next(target for target in report["targets"]
                  if target.get("person_id") == person_id and target["status"] != "duplicate")
    if detection["visual_status"] == "pending":
        state, category, description = "unconfirmed", "person", REVIEW_DESCRIPTION
        try:
            crop = (output_dir / target["crop_image"]).resolve(strict=True)
            crop_directories = (output_dir / "crops", output_dir.parent / "yolo_detection")
            if not any(crop.is_relative_to(directory.resolve()) for directory in crop_directories):
                raise ValueError("裁剪图不属于本次巡查区域")
            analysis = _analyze_target(get_analyzer(), crop, target, target)
            visual_description = analysis["description"].strip()
            if not visual_description:
                raise ValueError("视觉核验需要画面描述")
            target["visual_analysis"] = analysis
            description = visual_description
            if analysis["status"] == expected:
                state, category = "confirmed", analysis["status"]
        except Exception as error:
            from LLM.utils.client import error_message

            target["visual_error"] = error_message(error)
        target.update(status=category, description=description, visual_status=state)
        detection.update(status=category, visual_status=state, label=description[:120])
        targets = report["targets"]
        report["llm_requested"] = any(target.get("llm_request_started_at") for target in targets)
        report["llm_skipped"] = not report["llm_requested"]
        report["llm_duration_ms"] = round(sum(target.get("llm_duration_ms", 0) for target in targets), 3)
        report["description"] = "；".join(item["label"] for item in report["detections"])[:2000]
        _write_report(image_path, output_dir, report)
    return {"status": detection["visual_status"], "category": detection["status"], "description": detection["label"],
            "reviewed": bool(target.get("visual_analysis")),
            "llm_requested": bool(target.get("llm_request_started_at"))}


class SearchVisionPipeline:
    def __init__(self):
        from Model.yolov26.predict import YoloPredictor

        self.predictor = YoloPredictor()
        self.analyzer = None
        self.warmed = False

    def _get_analyzer(self):
        if self.analyzer is None:
            from LLM.vision import VisionAnalyzer

            self.analyzer = VisionAnalyzer()
        return self.analyzer

    def warmup(self):
        if not self.warmed:
            self.predictor.warmup()
            self.warmed = True

    def __call__(self, image_path, *, frame=None):
        image_path = Path(image_path).resolve()
        simulation = frame is not None
        output_dir = image_path.parent.parent / "llm_analysis"
        options = {"conf": SIMULATION_PERSON_CONFIDENCE} if simulation else {}
        try:
            yolo = self.predictor.predict(image_path, dual_scale=True, **options)
        except Exception as error:
            if not simulation:
                raise
            with Image.open(image_path) as source:
                width, height = source.size
            result = self._simulation_result(image_path, output_dir, [], frame, width, height, yolo_error=type(error).__name__)
            if result["detections"]:
                return result
            raise
        width, height = yolo["image_size"]["width"], yolo["image_size"]["height"]
        if simulation:
            return self._simulation_result(image_path, output_dir, yolo["detections"], frame, width, height)
        if not yolo["detections"]:
            # 只向网页返回计数信息，不创建任何检测或大模型输出文件。
            return {
                "status": "normal", "description": "", "detections": [],
                "yolo_detection_count": 0, "llm_skipped": True,
                "llm_requested": False, "analysis_failed": False, "target_errors": [],
                "llm_duration_ms": 0,
            }
        yolo_dir = Path(yolo["artifacts"]["json"]).parent
        boxes = [
            {"bbox": [x * 1000 / size for x, size in zip(target["bbox_xyxy"], (width, height, width, height))]}
            for target in yolo["detections"]
        ]
        targets, detections, errors = [], [], []
        for index, target in enumerate(yolo["detections"], 1):
            record = dict(target)
            record["crop_image"] = f"../yolo_detection/{target['crop_image']}"
            record["llm_duration_ms"] = None
            record["llm_request_started_at"] = None
            record["llm_request_finished_at"] = None
            try:
                analysis = _analyze_target(self._get_analyzer(), yolo_dir / target["crop_image"], target, record)
                record.update(analysis)
                if analysis["status"] in ("patient", "armed_person"):
                    # 只转换 YOLO 原图像素框，大模型不生成或修正定位信息。
                    detections.append({
                        "status": analysis["status"],
                        "label": analysis["description"][:120],
                        **boxes[index - 1],
                    })
            except Exception as error:
                from LLM.utils.client import error_message

                message = error_message(error)
                record.update(status="error", error=message)
                errors.append({"target_index": index, "error": message})
            targets.append(record)

        if detections:
            status = "abnormal"
        elif errors:
            status = "uncertain"
        else:
            status = "normal"
        descriptions = [f"目标{index}：{target['description']}" for index, target in enumerate(targets, 1)
                        if target.get("description")]
        if errors:
            descriptions.append(f"{len(errors)}个目标未完成意图识别，详见目标记录。")
        description = "；".join(descriptions)[:2000]
        llm_requested = any(target["llm_request_started_at"] is not None for target in targets)

        result = {
            "status": status, "description": description, "detections": detections,
            "yolo_detection_count": len(targets), "llm_skipped": False,
            "llm_requested": llm_requested, "analysis_failed": len(errors) == len(targets),
            "target_errors": errors,
            "llm_duration_ms": round(sum(target["llm_duration_ms"] for target in targets
                                         if target["llm_duration_ms"] is not None), 3),
        }
        if not llm_requested:
            return result

        self._write_result(image_path, output_dir, result, targets)
        return result

    def _simulation_result(self, image_path, output_dir, yolo_targets, frame, width, height, *, yolo_error=None):
        sizes = (width, height, width, height)
        boxes = [{"bbox": [value * 1000 / size for value, size in zip(target["bbox_xyxy"], sizes)]}
                 for target in yolo_targets]
        projections = capture_person_projections(frame, width, height)
        associations = capture_person_matches(frame, boxes, width, height, projections=projections)
        targets, clues, detections = [], {}, []
        for target, person_id in zip(yolo_targets, associations):
            record = {**target, "crop_image": f"../yolo_detection/{target['crop_image']}"}
            targets.append(record)
            if person_id is None or person_id in clues:
                record.update(status="unmatched" if person_id is None else "duplicate", person_id=person_id)
            else:
                record["source"] = "yolo"
                clues[person_id] = record
        for person_id, projection in projections.items():
            if person_id in clues:
                continue
            bounds = projected_person_bounds(projection, width, height)
            if bounds:
                record = {"class_name": "person", "bbox_xyxy": bounds, "source": "frame_projection"}
                targets.append(record)
                clues[person_id] = record
        if clues:
            crop_dir = output_dir / "crops"
            crop_dir.mkdir(parents=True, exist_ok=True)
            with Image.open(image_path) as source:
                for index, (person_id, record) in enumerate(clues.items(), 1):
                    crop_box = projected_person_bounds(projections[person_id], width, height,
                                                       padding=SIMULATION_REVIEW_PADDING_M)
                    yolo_crop = record.get("crop_bbox_xyxy")
                    if yolo_crop and crop_box:
                        crop_box = [min(a, b) if axis < 2 else max(a, b)
                                    for axis, (a, b) in enumerate(zip(crop_box, yolo_crop))]
                    elif yolo_crop:
                        crop_box = yolo_crop
                    crop = source.crop(crop_box).convert("RGB")
                    scale = max(1.0, CROP_SIZE / max(crop.size))
                    if scale > 1:
                        crop = crop.resize(tuple(max(1, round(size * scale)) for size in crop.size),
                                           Image.Resampling.LANCZOS)
                    crop_name = f"{image_path.stem}_{index:03d}_person.jpg"
                    crop.save(crop_dir / crop_name, format="JPEG", quality=95)
                    record.update(status="person", description=PENDING_DESCRIPTION, visual_status="pending", person_id=person_id,
                                  crop_image=f"crops/{crop_name}", crop_bbox_xyxy=crop_box,
                                  crop_size={"width": crop.width, "height": crop.height})
                    box = [value * 1000 / size for value, size in zip(record["bbox_xyxy"], sizes)]
                    detections.append({"status": "person", "label": PENDING_DESCRIPTION, "visual_status": "pending",
                                       "bbox": box, "bbox_source": record["source"]})
        result = {
            "status": "abnormal" if detections else "normal",
            "description": "；".join(detection["label"] for detection in detections)[:2000],
            "detections": detections, "person_matches": list(clues), "analysis_source": "simulation",
            "yolo_detection_count": len(yolo_targets), "llm_skipped": True, "llm_requested": False,
            "analysis_failed": False, "target_errors": [], "llm_duration_ms": 0,
        }
        if yolo_error:
            result["yolo_error"] = yolo_error
        if targets:
            self._write_result(image_path, output_dir, result, targets)
        return result

    @staticmethod
    def _write_result(image_path, output_dir, result, targets):
        report = {
            "source_image": f"../capture/{image_path.name}",
            "yolo_report": f"../yolo_detection/{image_path.stem}.json" if result["yolo_detection_count"] else None,
            **result, "targets": targets,
        }
        _write_report(image_path, output_dir, report)

    def close(self):
        if self.analyzer is not None:
            self.analyzer.close()
            self.analyzer = None
