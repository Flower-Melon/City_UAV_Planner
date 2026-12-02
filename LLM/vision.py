"""分析本地目标图片，返回类别和中文说明。"""

import base64
import json
from pathlib import Path
import sys

from PIL import Image

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    __package__ = "LLM"

from .utils.client import create_client, error_message, read_settings

PROMPT_PATH = Path(__file__).resolve().parent / "prompts" / "search_vision.txt"
PERSON_STATUSES = ("patient", "armed_person")
GENERAL_STATUSES = ("normal", *PERSON_STATUSES)


class VisionAnalyzer:
    @staticmethod
    def _validate_analysis(value, statuses=GENERAL_STATUSES):
        """校验大模型返回的目标标识和中文说明。"""
        if (not isinstance(value, dict) or set(value) != {"status", "description"}
                or value["status"] not in statuses
                or not isinstance(value["description"], str) or not value["description"].strip()
                or len(value["description"]) > 2000):
            raise ValueError(f"视觉结果需要status（{'、'.join(statuses)}）和非空description")
        return value

    # 加载视觉提示词并准备可复用的模型连接，可注入已有客户端和模型。
    # 自行创建的连接由本实例负责关闭；此处不上传图片。
    def __init__(self, client=None, model=None, *, simulation=False):
        self.prompt = PROMPT_PATH.read_text(encoding="utf-8")
        self.statuses = PERSON_STATUSES if simulation else GENERAL_STATUSES
        if simulation:
            self.prompt += "\n本次送检对象属于上述两类之一。根据图片从 patient、armed_person 中选择一类。"
        else:
            self.prompt += "\n画面中未发现上述两类异常或无法辨认时，返回 normal 并说明可见情况。"
        self.owns_client = client is None
        self.api = "responses"
        if client is None:
            settings = read_settings()
            if settings.get("LLM_BACKEND", "openai").strip().lower() == "openai":
                self.api = settings.get("OPENAI_VISION_API", "responses").strip().lower()
                if self.api not in ("responses", "qwen_chat"):
                    raise ValueError("OPENAI_VISION_API 仅支持 responses 或 qwen_chat")
            client, default_model = create_client(timeout=25.0, max_retries=0, vision=True)
            # 超时分别应用于请求的各个网络阶段。
            model = model or default_model
        if not model:
            raise ValueError("视觉模型不能为空")
        self.client, self.model = client, model

    # 将本地 JPEG/PNG 编码后发送给视觉模型，校验其 JSON 结果。
    # 输入为图片路径和可选目标说明；同步等待并返回 status、description。
    def __call__(self, image_path, *, context=None):
        path = Path(image_path)
        suffix = path.suffix.lower()
        if suffix not in (".jpg", ".jpeg", ".png"):
            raise ValueError("视觉分析仅接收JPEG/PNG")
        mime = "image/png" if suffix == ".png" else "image/jpeg"
        with Image.open(path) as image:
            width, height = image.size
        encoded = base64.b64encode(path.read_bytes()).decode("ascii")
        question = (
            f"图片尺寸{width}×{height}像素。请从{'、'.join(self.statuses)}中选择主要目标的类别，"
            "返回status和description，不返回坐标。"
            + (f"\n{context}" if context else "")
        )
        url = f"data:{mime};base64,{encoded}"
        if self.api == "qwen_chat":
            response = self.client.chat.completions.create(
                model=self.model, store=False, temperature=0, max_tokens=160,
                extra_body={"enable_thinking": False}, response_format={"type": "json_object"},
                messages=[{"role": "system", "content": self.prompt}, {"role": "user", "content": [
                    {"type": "text", "text": question},
                    {"type": "image_url", "image_url": {"url": url}},
                ]}])
            if not response.choices or response.choices[0].finish_reason != "stop":
                raise RuntimeError("视觉模型响应未完成")
            output = response.choices[0].message.content
        else:
            response = self.client.responses.create(
                model=self.model, store=False, instructions=self.prompt, temperature=0,
                reasoning={"effort": "minimal"}, text={"format": {"type": "json_object"}},
                input=[{"role": "user", "content": [
                    {"type": "input_text", "text": question},
                    {"type": "input_image", "image_url": url, "detail": "high"},
                ]}])
            if response.status != "completed":
                raise RuntimeError("视觉模型响应未完成")
            output = response.output_text
        if not output:
            raise RuntimeError("视觉模型未返回判断内容")
        text = output.strip()
        if text.startswith("```json\n") and text.endswith("\n```"):
            text = text[8:-4]
        return self._validate_analysis(json.loads(text), self.statuses)

    # 释放本实例创建的模型连接，保留外部注入连接的所有权。
    # 无返回值；应在该实例的图片请求全部结束后调用。
    def close(self):
        if self.owns_client:
            self.client.close()


if __name__ == "__main__":
    # 修改下面的图片路径即可调试。
    image_path = Path(__file__).resolve().parents[1] / "巡查照片.jpg"
    output_dir = Path(__file__).resolve().parents[1] / "output" / "temp"
    try:
        if not image_path.is_file():
            raise ValueError(f"图片文件不存在：{image_path}")
        if image_path.suffix.lower() not in (".jpg", ".jpeg", ".png"):
            raise ValueError("视觉分析仅接收JPEG/PNG")
        analyzer = VisionAnalyzer()
        try:
            result = analyzer(image_path)
        finally:
            analyzer.close()
        output_dir.mkdir(parents=True, exist_ok=True)
        output_file = output_dir / "analysis.json"
        temporary = output_file.with_suffix(".part")
        temporary.write_text(
            json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8"
        )
        temporary.replace(output_file)
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as error:
        print(error_message(error), file=sys.stderr)
        raise SystemExit(1)
