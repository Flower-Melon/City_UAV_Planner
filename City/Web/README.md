# 城市无人机巡查平台 Web 操作台

在网页上查看城区地图和无人机画面，提交巡查任务并回看结果。

## 启动

在 `City/` 目录下运行以下命令，然后打开终端显示的网页地址。

```powershell
node server/index.cjs
```

## 目录与文件

```text
Web/
├─ README.md                快速入门与文件索引
├─ index.html               操作台页面
├─ js/                      页面功能
│  ├─ workspace.js          工作台导航与工具面板切换
│  ├─ map.js                城区地图、区域选择与图层
│  ├─ airsim.js             机队状态、监控画面与飞行设置
│  ├─ llm.js                巡查指令、模型设置与异常照片
│  ├─ briefing.js           巡查进度、现场通报与助手研判
│  ├─ replay.js             实验回放、拍摄点连线与照片联动
│  ├─ traffic.js            车辆抓拍与追踪状态展示
│  └─ abnormal.js           场景选择与街区目标操作
├─ css/                     页面样式
│  ├─ styles.css            工作台通用样式
│  ├─ mission.css           巡查助手和通报样式
│  └─ rail.css              右侧机队、场景与地图对象面板样式
└─ assets/                  页面素材
   └─ city-map.png          城区地图底图

server/
├─ index.cjs               网页启动入口
├─ airsim.cjs            提供机队状态和实时画面
├─ llm.cjs               处理任务规划、执行和结果查询
├─ briefing.cjs          保存并提供巡查通报与历史记录
├─ abnormal.cjs          提供仿真场景与街区目标操作
├─ python.cjs            为网页服务调用 Python 工具
└─ utils/                   仿真连接与图像处理工具
   ├─ python_bridge.py      网页可调用的 Python 功能入口
   ├─ airsim_bridge.py      读取 AirSim 无人机状态和画面
   ├─ unreal_bridge.py      提供 Unreal 场景目标视角
   ├─ people_state.py       查询仿真人物的位置与状态
   ├─ vision_pipeline.py    识别并标注巡查照片中的目标
   └─ traffic_pipeline.py   车辆观测、测速与抓拍
```

多区域巡查时，探头检测到超速后，系统通过 `truth_id` 查询异常车辆绑定的街区。同一街区只派一架监控机。无法关联车辆或所属街区不在本轮范围内时，不触发派机。

## 输出结果

巡查按顺序编号，例如 `000001`、`000002`。巡查记录按编号保存在 `City/output/` 下，例如 `City/output/000001/`。打开 `mission.json` 查看任务概况，在 `briefings/` 查阅通报，在 `regions/` 按区域查找巡查照片。

在巡查助手右上角打开“实验回放”，选择任务后可播放、暂停或拖动时间轴。回放按记录逐步推进，地图连线只连接同一架无人机的拍摄点。点击人员通报可跳到关联照片，点击照片查看原图。
