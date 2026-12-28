"""Warm-model YOLO aerial observation worker reading JSON lines from stdin."""
from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import sys
import time

FOREST_ROOT = Path(__file__).resolve().parents[1]
UAV_DIR = Path(__file__).resolve().parent
DEFAULT_YOLO_WEIGHTS = FOREST_ROOT / "models" / "yolov8.pt"

if str(UAV_DIR) not in sys.path:
    sys.path.insert(0, str(UAV_DIR))

_models: dict[Path, object] = {}


def _resolve_weights_path() -> Path:
    custom = str(os.environ.get("FOREST_YOLO_WEIGHTS") or "").strip()
    if not custom:
        env_file = FOREST_ROOT.parent / ".env"
        if env_file.is_file():
            try:
                from dotenv import dotenv_values

                custom = str(dotenv_values(env_file, encoding="utf-8").get("FOREST_YOLO_WEIGHTS") or "").strip()
            except Exception:
                pass
    return Path(custom) if custom else DEFAULT_YOLO_WEIGHTS


def _render_yolo_preview(
    image_bgr,
    zones: list[dict],
    detections: list[dict],
    out_path: Path,
    width: int = 1280,
) -> None:
    import cv2
    from PIL import Image, ImageDraw

    h, w = image_bgr.shape[:2]
    scale = min(1.0, float(width) / max(1, w))
    resized = cv2.resize(image_bgr, (max(1, round(w * scale)), max(1, round(h * scale))))
    canvas = Image.fromarray(cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)).convert("RGBA")
    cw, ch = canvas.size

    if zones:
        overlay = Image.new("RGBA", canvas.size)
        draw = ImageDraw.Draw(overlay)
        colors = {"High": (255, 87, 34), "Low": (255, 213, 79), "Monitor": (144, 164, 174)}
        for zone in zones:
            color = colors.get(zone.get("risk_level"), (144, 164, 174))
            x0, y0 = zone["coordinates"][0]
            x1, y1 = zone["coordinates"][2]
            bounds = (
                round(x0 * cw),
                round(y0 * ch),
                max(round(x0 * cw) + 1, round(x1 * cw) - 1),
                max(round(y0 * ch) + 1, round(y1 * ch) - 1),
            )
            draw.rectangle(bounds, fill=(*color, 44), outline=(*color, 255), width=3)
            label = f"{zone['id']} {zone['risk_level']} (F:{len(zone.get('fire_points') or [])})"
            bx1 = min(cw - 4, bounds[0] + 195)
            draw.rectangle(
                (bounds[0] + 3, bounds[1] + 3, max(bounds[0] + 40, bx1), bounds[1] + 22),
                fill=(12, 20, 26, 210),
            )
            draw.text((bounds[0] + 7, bounds[1] + 5), label, fill=(*color, 255))
        canvas = Image.alpha_composite(canvas, overlay)

    canvas = canvas.convert("RGB")
    draw = ImageDraw.Draw(canvas)
    for det in detections:
        cls_name = str(det.get("class_name", "")).lower()
        x, y = det["point"][0] * cw, det["point"][1] * ch
        b = det["bbox"]
        box_px = (b[0] * cw, b[1] * ch, b[2] * cw, b[3] * ch)
        if cls_name == "fire":
            draw.rectangle(box_px, outline=(255, 80, 30), width=2)
            draw.line((x - 6, y - 6, x + 6, y + 6), fill=(255, 240, 120), width=2)
            draw.line((x - 6, y + 6, x + 6, y - 6), fill=(255, 240, 120), width=2)
        else:
            draw.rectangle(box_px, outline=(128, 222, 234), width=2)
            draw.ellipse((x - 4, y - 4, x + 4, y + 4), outline=(224, 247, 250), width=2)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, "JPEG", quality=90)


def _merge_partition_targets(fires: list[dict], smokes: list[dict], merge_radius: float = 0.05) -> list[dict]:
    merged = list(fires)
    for smoke in smokes:
        sp = smoke.get("point") or [0.5, 0.5]
        if any(((sp[0] - f["point"][0]) ** 2 + (sp[1] - f["point"][1]) ** 2) ** 0.5 < merge_radius for f in merged):
            continue
        item = dict(smoke)
        conf = float(item.get("confidence") or 0.7)
        item["evidence_strength"] = max(float(item.get("evidence_strength") or 0.0), conf, 0.7)
        merged.append(item)
    return merged


def _attach_smoke_notes(zones: list[dict], smokes: list[dict]) -> None:
    for zone in zones:
        x0, y0 = zone["coordinates"][0]
        x1, y1 = zone["coordinates"][2]
        smoke_in_zone = [
            s for s in smokes
            if x0 <= s["point"][0] <= x1 and y0 <= s["point"][1] <= y1
        ]
        s_cnt = len(smoke_in_zone)
        zone["smoke_count"] = s_cnt
        if zone.get("fire_points"):
            if s_cnt:
                zone["reason"] = f"{zone['reason']} 区域内另检出 {s_cnt} 处烟雾。"
        elif s_cnt:
            zone["reason"] = f"未见明显明火，但检出 {s_cnt} 处烟雾阴燃。"


def _observe_mosaic(payload: dict) -> dict:
    started = time.perf_counter()
    with redirect_stdout(sys.stderr):
        import cv2
        import numpy as np
        from fire_evidence import EVIDENCE_VERSION, influence_fields
        from scene_partition import PARTITION_VERSION, optimize_partition

        area_box = payload.get("area_box")
        if not isinstance(area_box, (list, tuple)) or len(area_box) != 4:
            raise ValueError("缺少有效的任务区边界 area_box")
        min_x, min_y, max_x, max_y = (float(v) for v in area_box)
        span_x = max(10.0, max_x - min_x)
        span_y = max(10.0, max_y - min_y)

        max_dim = 1600
        if span_y >= span_x:
            w = max_dim
            h = max(320, min(max_dim, round(max_dim * span_x / span_y)))
        else:
            h = max_dim
            w = max(320, min(max_dim, round(max_dim * span_y / span_x)))

        def world_to_canvas_px(wx: float, wy: float) -> list[float]:
            px = ((float(wy) - min_y) / span_y) * w
            py = ((max_x - float(wx)) / span_x) * h
            return [px, py]

        acc = np.zeros((h, w, 3), dtype=np.float32)
        wsum = np.zeros((h, w, 1), dtype=np.float32)

        for tile in payload.get("tiles") or []:
            img_path = Path(str(tile.get("image_path") or ""))
            corners = tile.get("corners_world") or []
            if not img_path.is_file() or len(corners) != 4:
                continue
            encoded = np.fromfile(str(img_path), dtype=np.uint8)
            img = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
            if img is None:
                continue
            th, tw = img.shape[:2]
            src = np.float32([[0, 0], [tw - 1, 0], [tw - 1, th - 1], [0, th - 1]])
            dst = np.float32([world_to_canvas_px(c[0], c[1]) for c in corners])
            mat = cv2.getPerspectiveTransform(src, dst)

            wy_weights = np.minimum(np.linspace(0.05, 1.0, th), np.linspace(1.0, 0.05, th))
            wx_weights = np.minimum(np.linspace(0.05, 1.0, tw), np.linspace(1.0, 0.05, tw))
            tile_w = np.outer(wy_weights, wx_weights).astype(np.float32)

            warped_img = cv2.warpPerspective(
                img.astype(np.float32),
                mat,
                (w, h),
                flags=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_CONSTANT,
                borderValue=(0.0, 0.0, 0.0),
            )
            warped_w = cv2.warpPerspective(
                tile_w,
                mat,
                (w, h),
                flags=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_CONSTANT,
                borderValue=0.0,
            )[..., None]
            acc += warped_img * warped_w
            wsum += warped_w

        mosaic = np.where(wsum > 1e-5, acc / np.maximum(wsum, 1e-5), 24.0).clip(0, 255).astype(np.uint8)

        mosaic_fires = []
        mosaic_smokes = []
        hsv = cv2.cvtColor(mosaic, cv2.COLOR_BGR2HSV)
        for idx, det in enumerate(payload.get("detections") or []):
            pos = det.get("position")
            if not isinstance(pos, (list, tuple)) or len(pos) < 2:
                continue
            wx, wy = float(pos[0]), float(pos[1])
            u = float(np.clip((wy - min_y) / span_y, 0.02, 0.98))
            v = float(np.clip((max_x - wx) / span_x, 0.02, 0.98))
            hu = float(np.clip(12.0 / span_y, 0.006, min(0.018, u - 0.003, 0.997 - u)))
            hv = float(np.clip(12.0 / span_x, 0.006, min(0.018, v - 0.003, 0.997 - v)))
            bbox = [u - hu, v - hv, u + hu, v + hv]
            conf = float(det.get("confidence") or 0.7)
            review = bool(det.get("review"))
            kind = str(det.get("kind") or det.get("class_name") or "").lower()

            x0p = max(0, int((u - hu * 1.5) * w))
            x1p = min(w, max(x0p + 1, int((u + hu * 1.5) * w)))
            y0p = max(0, int((v - hv * 1.5) * h))
            y1p = min(h, max(y0p + 1, int((v + hv * 1.5) * h)))
            patch = hsv[y0p:y1p, x0p:x1p]
            bright_mask = (patch[:, :, 2] >= 180) & (patch[:, :, 1] >= 70) & (patch[:, :, 0] <= 38)
            measured_bright = float(bright_mask.sum()) / float(max(1, w * h))
            entry = {
                "id": det.get("id") or f"M{idx + 1:02d}",
                "class_name": "fire" if kind == "fire" else "smoke",
                "point": [u, v],
                "bbox": bbox,
                "confidence": conf,
                "evidence_strength": float(np.clip(conf, 0.55, 1.0)),
                "bright_area_fraction": measured_bright,
                "review_required": review,
                "source": "mosaic_tile",
            }
            if kind == "fire":
                mosaic_fires.append(entry)
            elif kind == "smoke":
                mosaic_smokes.append(entry)

        max_zones = max(1, min(5, int(payload.get("max_zones") or 5)))
        complexity = float(payload.get("complexity") if payload.get("complexity") is not None else 0.065)
        mosaic_targets = _merge_partition_targets(mosaic_fires, mosaic_smokes)
        fields = influence_fields(mosaic, mosaic_fires, mosaic_smokes)
        zones, diagnostics = optimize_partition(
            mosaic_targets,
            fields,
            (w, h),
            max_zones=max_zones,
            complexity=complexity,
        )
        _attach_smoke_notes(zones, mosaic_smokes)

        visualized_raw = str(payload.get("visualized_path") or "").strip()
        if not visualized_raw:
            raise ValueError("缺少拼接可视化输出路径 visualized_path")
        visualized_path = Path(visualized_raw)
        detections = mosaic_fires + mosaic_smokes
        _render_yolo_preview(mosaic, zones, detections, visualized_path, width=1400)

    return {
        "ok": True,
        "algorithm": PARTITION_VERSION,
        "evidence_version": EVIDENCE_VERSION,
        "zones": zones,
        "detections": detections,
        "fire_count": len(mosaic_fires),
        "smoke_count": len(mosaic_smokes),
        "visualized_path": str(visualized_path),
        "checks": diagnostics.get("checks", {}),
        "seconds": round(time.perf_counter() - started, 2),
    }


def _observe_frame(payload: dict) -> dict:
    image_path = Path(str(payload.get("image_path") or ""))
    if not image_path.is_file():
        raise FileNotFoundError(f"找不到待识别航拍图：{image_path}")

    weights_path = _resolve_weights_path()
    if not weights_path.is_file():
        raise FileNotFoundError(f"找不到 YOLO 模型权重：{weights_path}")

    visualized_raw = str(payload.get("visualized_path") or "").strip()
    visualized_path = (
        Path(visualized_raw)
        if visualized_raw
        else image_path.with_name(f"{image_path.stem}_visualized.jpg")
    )
    max_zones = max(1, min(5, int(payload.get("max_zones") or 5)))
    complexity = float(payload.get("complexity") if payload.get("complexity") is not None else 0.065)

    started = time.perf_counter()
    with redirect_stdout(sys.stderr):
        import cv2
        import numpy as np
        import torch
        from ultralytics import YOLO
        from fire_evidence import EVIDENCE_VERSION, detect_evidence, influence_fields
        from scene_partition import PARTITION_VERSION, optimize_partition

        encoded = np.fromfile(str(image_path), dtype=np.uint8)
        image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"无法解码图像：{image_path}")

        device = "0" if torch.cuda.is_available() else "cpu"
        if weights_path not in _models:
            _models[weights_path] = YOLO(str(weights_path))
        model = _models[weights_path]
        evidence = detect_evidence(model, image, device=device, imgsz=int(payload.get("imgsz") or 1280))
        fires = evidence["fire"]
        smokes = evidence["smoke"]
        rejected = evidence["rejected_candidates"]
        passes = int(evidence.get("inference_passes") or 0)

        if payload.get("observations_only"):
            zones, diagnostics, algorithm = [], {}, None
        else:
            partition_targets = _merge_partition_targets(fires, smokes)
            fields = influence_fields(image, fires, smokes)
            zones, diagnostics = optimize_partition(
                partition_targets,
                fields,
                (image.shape[1], image.shape[0]),
                max_zones=max_zones,
                complexity=complexity,
            )
            algorithm = PARTITION_VERSION
            _attach_smoke_notes(zones, smokes)

        detections = fires + smokes
        _render_yolo_preview(image, zones, detections, visualized_path)

    return {
        "ok": True,
        "algorithm": algorithm,
        "evidence_version": EVIDENCE_VERSION,
        "zones": zones,
        "detections": detections,
        "rejected_count": len(rejected),
        "fire_count": len(fires),
        "smoke_count": len(smokes),
        "passes": passes,
        "visualized_path": str(visualized_path),
        "checks": diagnostics.get("checks", {}),
        "device": device,
        "seconds": round(time.perf_counter() - started, 2),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="FOREST warm YOLO observer")
    parser.add_argument("--action", default="observe", help="Optional compatibility flag")
    parser.parse_args()

    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            payload = json.loads(line)
            result = _observe_mosaic(payload) if payload.get("mosaic_partition") else _observe_frame(payload)
        except Exception as error:
            result = {"ok": False, "error": str(error)}
        print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
