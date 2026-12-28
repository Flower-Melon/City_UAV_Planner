# 森林无人机巡查平台

本项目基于 AirSim 森林场景，提供火情侦察、多机协同灭火与实验回放。

本文中的项目根目录指 `Forest/`，仓库根目录指其上一级目录。

## 文件结构

```text
├─ README.md
├─ map/                       森林地图、地形高程与林道
├─ uav/
│  ├─ bridge.py                AirSim 通信与相机控制
│  ├─ flight.py                仿真飞行控制
│  ├─ fire_entities_runtime.py 明火与烟雾生成
│  ├─ observe.py               航拍图像检测
│  ├─ fire_evidence.py         火情识别与复核
│  ├─ rectangular_zoning.py    火情区域划分
│  └─ scene_partition.py       场景分区
├─ llm/
│  ├─ client.cjs               模型连接与配置
│  └─ planner.cjs              任务分配与巡查通报
├─ models/
│  └─ yolov8.pt                火情检测模型权重
├─ server/
│  ├─ index.cjs                网页服务入口
│  ├─ config.cjs               路径与环境配置
│  ├─ airsim.cjs               仿真连接与机队状态
│  ├─ fleet-profiles.cjs       机型与载荷配置
│  ├─ forest-video.cjs         机载画面传输
│  ├─ scene-camera.cjs         场景俯瞰相机
│  ├─ camera-projection.cjs    图像坐标与地面位置换算
│  ├─ dem.cjs                  地形高程查询
│  ├─ coverage.cjs             巡查覆盖率估算
│  ├─ fires.cjs                场景火点管理
│  ├─ missions.cjs             任务调度与执行
│  ├─ route-planner.cjs        巡查航线规划
│  ├─ observer.cjs             调用图像检测进程
│  ├─ incidents.cjs            火情事件管理
│  └─ mission-store.cjs        任务记录与回放数据
├─ web/
│  ├─ index.html               网页入口
│  ├─ js/                      浏览器脚本
│  ├─ css/                     页面样式
│  └─ assets/                  森林地图底图
└─ output/                     任务记录与航拍图像，运行时自动生成
```

## 0 项目统一管理注意事项

与城市项目共用[项目管理规范](../City/README.md#0-项目统一管理注意事项)。

## 1 可视化`web`

网页服务建议使用 Node.js 22.12 及以上版本。首次配置时，若仓库根目录没有 `.env`，将[配置模板](../.env.example)复制为同目录下的 `.env`，填写模型配置。

在 `Forest/` 目录下使用 Python 3.10 及以上版本安装依赖：

```powershell
python -m pip install -r ../requirements.txt
```

单独启动森林网页，在 `Forest/` 下运行：

```powershell
node server/index.cjs
```

默认打开[森林工作台](http://127.0.0.1:8775/index.html)。同时启动城市和森林网页，在仓库根目录运行 `node start.cjs`。两个场景共用 [Shared](../Shared/README.md) 下的样式和脚本。

## 2 无人机控制`uav`

启动森林仿真，待 UE4 加载 `Overview` 关卡后点击 Play。森林默认使用 RPC 端口 `41452`，机载下视相机为 `recon` 或 `0`，外置俯瞰相机为 `forest_inspector`。

| 无人机 | 分工 |
|---|---|
| `UAV_01`～`UAV_03` | 灭火支援，每架携带 2 枚灭火弹，用完后自动返回基站补给 |
| `UAV_04`、`UAV_05` | 高空侦察、疑似火情复查与灭火后复核 |

## 3 地图数据`map`

以下路径相对于 `map/`：

```text
forest.json          森林场景与地图边界
forest-roads.json    林道路网
forest-dem.json      高程数据的范围与采样参数
forest-dem.bin       地形高程数据
```

地图采用 AirSim 全局 NED 坐标系，X 向北、Y 向东、Z 向下，单位为米。网页底图位于 `web/assets/forest-map.webp`。

## 4 大模型`llm`

`client.cjs` 从仓库根目录的 `.env` 读取 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 和 `OPENAI_MODEL`。`planner.cjs` 负责初始任务分配、分区调度、动态调整与巡查通报。

## 5 仿真场景与任务执行

1. 在「场景编辑」中划定巡查范围，按需添加明火、烟雾或组合标记。确认后点击「应用场景」，同步到 UE4 并锁定场景。
2. 在「任务指挥」中核对任务范围与可用机队，点击「启动高空侦察与协同灭火」。
3. 在「实验回放」中选择历史任务，查看航拍图像、火情事件与处置过程。

每次任务按编号保存在 `output/` 下。例如 `output/000001/` 中的 `mission.json` 保存任务记录，`recon/` 保存航拍图像，`briefings/` 保存巡查通报。

## 6 目标检测`models`

`uav/observe.py` 加载 `models/yolov8.pt` 检测航拍图像中的火情，`uav/fire_evidence.py` 对候选区域进行复核。使用其他权重时，在仓库根目录的 `.env` 中设置 `FOREST_YOLO_WEIGHTS`。
