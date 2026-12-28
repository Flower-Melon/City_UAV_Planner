# LLM 功能说明

`planner.py` 通过 `Planner` 生成区域搜索计划，`vision.py` 通过 `VisionAnalyzer` 判断图片中的异常意图，`briefing.py` 通过 `MissionBriefing` 根据执行日志生成实时战报。`utils/` 提供模型连接和地图查询，`prompts/` 保存判断规则。网页流程编排和图片标注由 `server/` 负责。

## 1 主要接口

### 1.1 planner

根据任务描述、无人机状态和真实地图确定搜索区域并生成指令。执行无人机由 `UAV/utils/select_UAV.py` 在飞行前自动选择，规划结果不包含 `drone_id`。

先创建 `Planner(client, model, catalog)`：

| 初始化入参 | 类型 | 含义 |
|---|---|---|
| `client` | 模型客户端 | 由 `create_client()` 创建，负责调用模型 |
| `model` | `str` | 模型名称，由 `create_client()` 返回 |
| `catalog` | `ZoneCatalog` | 地图查询对象，通常使用 `ZoneCatalog()` |

规划分为两个阶段，合计最多调用模型 5 次：

- 查询阶段使用 `LLM/prompts/query_map.txt`，发送任务、地图目录摘要、无人机状态和查询工具定义。一次响应可提交多个必要查询；信息不足时返回 `question`，查询失败时仍在本阶段修正或澄清。
- 全部查询成功后，任务阶段使用 `LLM/prompts/search_area.txt`，只发送任务、历史条件、成功查询结果、必需目标 ID 和无人机状态。

区域目录固定读取 `Map/zones/zone_catalog.json`，按当前任务筛选后发送给模型；区域确认和空间查询由 `ZoneCatalog` 完成。

再调用 `plan(instruction, fleet, conversation=None)`：

| 入参 | 类型 | 含义 |
|---|---|---|
| `instruction` | `str` | 自然语言任务，1–4000 字，如“完整巡查第一学校所在街区” |
| `fleet` | `list[dict]` | 调用方提供的非空无人机列表，字段见下表 |
| `conversation` | `list[dict]` 或 `None` | 可选历史问答，默认 `None`；每条含 `role` 和 `content`，按 `user`、`assistant` 成对排列，最多 6 组 |

`fleet` 中每架无人机的字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `name` | `str` | 无人机名称，如 `"UAV_01"`，不能重复 |
| `available` | `bool` | 规划时的可用状态快照；执行时重新读取 AirSim 状态选机 |
| `position_m` | `[x, y, z]` 或 `None` | UE 世界坐标，单位米；未知时填 `None` |

历史问答与本次任务的总长度不超过 16000 字。

| 出参 | 类型 | 含义 |
|---|---|---|
| 返回值 | `dict` | 搜索规划，包含以下三个字段 |
| `status` | `str` | `ready` 表示已生成可执行计划；`needs_clarification` 表示需要补充信息或重新规划 |
| `commands` | `list[dict]` | 搜索指令列表；未生成有效计划时为空 |
| `message` | `str` | 规划说明或需要用户补充的信息 |

`commands` 中每条搜索指令的字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `sequence` | `int` | 区域任务的派发顺序，从 `1` 开始连续编号 |
| `target` | `dict` | 搜索目标，仅包含区域 ID |
| `target.zone_id` | `str` | 地图中的真实区域 ID |

`target` 可直接传给 `UAV.API.search_area()`。

入参样例与调用：

```python
from LLM.utils.catalog import ZoneCatalog
from LLM.utils.client import create_client
from LLM.planner import Planner

fleet = [
    {"name": "UAV_01", "available": True, "position_m": None},
]
client, model = create_client()
with client:
    result = Planner(client, model, ZoneCatalog()).plan(
        "完整巡查第一学校所在街区",
        fleet,
    )
```

出参样例：

```python
{
    "status": "ready",
    "message": "已规划第一学校所在街区的完整巡查任务。",
    "commands": [
        {
            "sequence": 1,
            "target": {"zone_id": "F-SCHOOL-1"},
        },
    ],
}
```

### 1.2 vision

分析一张本地图片，判断是否存在需要紧急医疗救援的病人或者疑似持刀危险人员。

先创建 `VisionAnalyzer(client=None, model=None)`：

| 初始化入参 | 类型 | 含义 |
|---|---|---|
| `client` | 模型客户端或 `None` | 默认 `None`，自动读取配置创建客户端 |
| `model` | `str` 或 `None` | 默认读取视觉模型配置；传入外部 `client` 时必须指定模型名称 |

提示词固定读取 `LLM/prompts/search_vision.txt`。

再调用 `analyzer(image_path, context=None)`：

| 入参 | 类型 | 含义 |
|---|---|---|
| `image_path` | `str` 或 `Path` | 本地 JPEG 或 PNG 图片路径 |
| `context` | `str` 或 `None` | 可选，通过参数名传入，说明本次需要判断的主要目标 |

| 出参 | 类型 | 含义 |
|---|---|---|
| 返回值 | `dict` | 单张图片的判断结果 |
| `status` | `str` | 三类目标标识：`normal` 正常、`patient` 病人、`armed_person` 持刀人员 |
| `description` | `str` | 中文判断说明 |

入参样例与调用：

```python
from LLM.vision import VisionAnalyzer

analyzer = VisionAnalyzer()
try:
    result = analyzer("巡查照片.jpg")
finally:
    analyzer.close()
```

出参样例：

```python
{"status": "armed_person", "description": "俯视图可见右手握持带刀柄的细长刀状物并呈举起姿态。"}
```

单独运行 `python LLM/vision.py` 时，只将意图识别结果保存到项目根目录下的 `output/temp/analysis.json`。

### 1.3 mission_briefing

`MissionBriefing(client, model).summarize(current, events, trigger_ids, previous_update=None)` 接收当前任务快照、按目标整理的线索、近期事件和本次触发事件编号。接口返回现场判断 `summary`、核验建议 `next_focus`、经校验的事件引用 `evidence`，以及可选的目标补充判断 `case_notes`。网页服务在关键事件发生后通过独立 Python 通道调用，事件及其证据会接着执行状态进入界面。

## 2 utils

### 2.1 catalog.py

固定读取 `Map/zones/functional_zones.json`。

| 入参 | 类型 | 含义 |
|---|---|---|
| `target` | `ZoneQuery` | 查询条件对象，从 `LLM.utils.catalog` 导入，主要字段见下表 |
| `fleet` | `list[dict]` 或 `None` | 默认 `None`；以无人机为参照时提供，每架只需 `name` 和 `position_m`（UE 世界坐标 `[x, y, z]`，单位米） |

`ZoneQuery` 的主要字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `zone_id`、`name`、`category`、`subtype` | `str` 或 `None` | 区域 ID、名称关键词、类别、子类；至少填写一项，多个条件同时填写时取交集 |
| `direction` | `str` | 方向：`north`、`south`、`east`、`west`、`northeast`、`northwest`、`southeast`、`southwest`；默认 `none` |
| `reference` | `str` 或 `None` | 参照对象：`map` 表示地图中心，也可填区域 ID、区域完整名称或无人机名称 |
| `radius_m` | `float` 或 `None` | 筛选距参照对象指定米数内的区域，大于 `0` |
| `selection` | `str` | `single` 唯一目标、`nearest` 最近目标、`all` 全部目标，默认 `single` |

方向、半径或最近查询需填写 `reference`。地图右为东（+X），上为北（-Y）。

| 出参 | 类型 | 含义 |
|---|---|---|
| 返回值 | `list[dict]` | 匹配区域的摘要列表 |
| `zone_id`、`name` | `str` | 区域 ID 与名称 |
| `category`、`subtype` | `str` 或 `None` | 区域类别与子类 |
| `distance_m` | `float` | 距离查询时返回的距离，单位米 |

入参样例与调用：

```python
from LLM.utils.catalog import ZoneCatalog, ZoneQuery

result = ZoneCatalog().query(ZoneQuery(name="第一学校"))
```

出参样例：

```python
[{"zone_id": "F-SCHOOL-1", "name": "第一学校", "category": "education", "subtype": "中学"}]
```

没有匹配区域、目标不唯一或最近目标并列时，抛出 `Clarification`。
### 2.2 client.py

`create_client()` 读取模型配置，返回模型客户端和模型名称，供 `Planner` 或 `VisionAnalyzer` 使用。

| 入参 | 类型 | 含义 |
|---|---|---|
| `timeout` | `float` | 请求超时设置，单位秒，默认 `60.0` |
| `max_retries` | `int` | 请求失败后的重试次数，默认 `1` |
| `vision` | `bool` | 默认 `False`；`VisionAnalyzer` 自动设为 `True`，读取对应后端的视觉模型 |

| 出参 | 类型 | 含义 |
|---|---|---|
| `(client, model)` | `tuple` | 模型客户端和模型名称 |

入参样例与调用：

```python
from LLM.utils.client import create_client

client, model = create_client(timeout=60.0, max_retries=1)
```

## 3 配置文件

配置读取仓库根目录的 `.env`，已有环境变量优先。配置项见[配置模板](../../.env.example)。

| 配置项 | 含义 |
|---|---|
| `LLM_BACKEND` | `openai` 为原有云端调用（默认），`ollama` 为远程 Ollama |
| `OPENAI_API_KEY` | 云端模型服务密钥，云端模式必填 |
| `OPENAI_MODEL` | 规划模型，默认 `gpt-4.1-mini` |
| `OPENAI_BASE_URL` | 模型服务地址，可选，留空使用官方服务 |
| `OPENAI_VISION_MODEL` | 视觉模型，可选，未设置时使用 `OPENAI_MODEL` |
| `OPENAI_VISION_API` | 视觉请求接口，默认 `responses`。支持 Qwen 图像输入和 JSON 输出的兼容服务可用 `qwen_chat`，关闭思考后直接返回分类及依据 |
| `OLLAMA_BASE_URL` | Ollama 服务根地址，默认 `http://127.0.0.1:11434` |
| `OLLAMA_MODEL` | Ollama 中的规划模型标签，默认 `qwen3.5:4b-q4_K_M` |
| `OLLAMA_VISION_MODEL` | 可选，未设置时使用 `OLLAMA_MODEL` |
| `OLLAMA_TIMEOUT` | 等待 Ollama 响应的超时秒数，默认 `120`，规划与视觉共用 |
| `OLLAMA_NUM_CTX` | Ollama 请求的上下文长度，默认 `16384`；按远程显存和任务长度调整 |
