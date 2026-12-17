# 无人机巡查平台

城市和森林场景各自包含地图、模型、任务规划代码和网页服务。以下命令均从仓库根目录执行。

| 场景 | 启动命令 | 默认地址 | 本地配置 |
| --- | --- | --- | --- |
| [城市](City/README.md) | `node City/Web/serve.cjs` | [城市操作台](http://127.0.0.1:8765/web/index.html) | `City/LLM/.env` |
| [森林](Forest/README.md) | `node Forest/server/index.cjs` | [森林工作台](http://127.0.0.1:8775/index.html) | `Forest/.env` |

首次运行时，按所选场景的说明配置 AirSim，并在对应的 Python 环境中安装 `City/requirements.txt` 或 `Forest/requirements.txt` 中的依赖。

两份场景说明中的“项目根目录”分别指 `City/` 和 `Forest/`。运行记录保存在各自的 `output/` 目录中，本地配置和运行记录均由 Git 忽略。
