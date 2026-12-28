# 城市无人机巡查平台

本项目基于 AirSim 城市场景，提供无人机任务规划。

本文中的项目根目录指 `City/`，仓库根目录指其上一级目录。

## 文件结构

```text
├─ README.md
├─ Map/
│  ├─ roads/                  车道、巡查道路与分层飞行路网
│  ├─ objects/                建筑、任务点与探头布设
│  └─ zones/                  功能区与模型目录
├─ UAV/
│  ├─ API/                    无人机飞行、巡查与复位接口
│  ├─ runtime/                AirSim 通信、状态读取与飞行执行
│  └─ utils/                  路径与速度规划
├─ Scene/
│  ├─ __init__.py             仿真场景接口导出
│  ├─ vehicle/                异常车辆生成与行为控制
│  ├─ armed_person/           持刀人员生成
│  ├─ patient/                病人生成
│  └─ probe/                  交通探头过车记录查询
├─ LLM/
│  ├─ __init__.py             Python 包入口
│  ├─ planner.py              自然语言任务规划
│  ├─ vision.py               图片分析
│  ├─ briefing.py             实时巡查通报
│  ├─ prompts/                规划与视觉提示词
│  └─ utils/                  模型连接与地图查询
├─ Model/                    目标检测模型与权重
│  ├─ yolov26/                行人检测
│  └─ yolov8/                 高空车辆检测
├─ server/                    网页后端
│  ├─ index.cjs               网页服务入口
│  ├─ airsim.cjs              机队状态与实时画面
│  ├─ llm.cjs                 任务规划与执行
│  ├─ briefing.cjs            巡查通报与历史记录
│  ├─ abnormal.cjs            异常场景操作
│  ├─ python.cjs              Python 进程管理
│  └─ utils/                  Python 与仿真桥接工具
├─ Web/
│  ├─ index.html              网页入口
│  ├─ js/                     浏览器脚本
│  ├─ css/                    页面样式
│  └─ assets/                 地图底图等静态素材
└─ output/                    巡查记录与照片，运行时自动生成
```

## 0 项目统一管理注意事项

1. 一定注意，开发一个功能时不能直接在根目录下进行，至少要单独新建一个子文件夹开发
2. `git`提交时，统一的格式是`git commit -m "xxxx年x月x日：开发了什么功能"`
3. 开发新功能时，先`git fetch`查看有无新的提交再进行代码的改动，如果有则`git pull`
4. 一定要注意功能的解耦，严禁一个文件近千行来完成一个完备的流程，必须进行功能的拆分
5. 此说明文档的内容严禁使用`AI`覆写，最好可以手写

## 1 可视化`Web`

网页服务需要 Node.js。首次配置时，若仓库根目录没有 `.env`，将 [配置模板](../.env.example) 复制为同目录下的 `.env`，填写模型配置。执行无人机任务前，先启动 AirSim 仿真。

在 `City/` 目录中使用仓库根目录的统一依赖清单安装 Python 依赖：

```powershell
python -m pip install -r ../requirements.txt
```

单独启动城市网页，在 `City/` 下运行：

```powershell
node server/index.cjs
```

同时启动城市和森林网页，在仓库根目录运行 `node start.cjs`。两个场景共用 [Shared](../Shared/README.md) 下的样式和脚本。

具体文件分工见[Web/README.md](Web/README.md)。

## 2 无人机功能函数库`UAV`

接口参数与调用示例见[UAV/README.md](UAV/README.md)。

## 3 地图数据`Map`

以下路径相对于 `Map/`：

```text
roads/road_network.json        原始车道级道路拓扑及通行规则
roads/uav_road_network.json    完整街区道路巡查使用的二维路网
roads/uav_flight_network.json  支持绕楼、穿楼间通道和跨楼的分层飞行路网
zones/functional_zones.json    城市功能区与设施边界
zones/zone_catalog.json        供模型读取的区域目录
objects/buildings.json        建筑轮廓与高度
objects/task_points.json      任务点与道路接入信息
objects/traffic_probes.json   交通探头位置与朝向
```

`zones/zone_catalog.json` 是供模型读取的静态目录，由同目录下的脚本生成：

```powershell
python Map/zones/generate_catalog.py
```

具体细节见[Map/README.md](Map/README.md)。

## 4 大模型`LLM`

`planner.py` 将自然语言任务转换为区域搜索指令，`vision.py` 分析本地巡查图片，`briefing.py` 根据执行日志生成实时巡查通报。`utils/` 提供模型连接和地图查询，`prompts/` 保存提示词，模型配置位于 `../.env`。

具体细节参见[LLM/README.md](LLM/README.md)。

## 5 仿真场景`Scene`

提供异常行为的生成和操控，以及交通探头信息获取接口。

具体情况见[Scene/README.md](Scene/README.md)。

## 6 目标检测`Model`

`yolov26/` 用于行人检测，`yolov8/` 用于高空车辆检测。各目录下的 `predict.py` 提供检测接口，`weights.pt` 为模型权重。

接口参数与调用示例见[Model/README.md](Model/README.md)。
