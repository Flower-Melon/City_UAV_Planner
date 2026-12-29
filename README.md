# 无人机任务规划平台

城市和森林场景各自包含地图、模型、任务规划代码和网页服务。以下命令均从仓库根目录执行。

## 安装 Python 依赖

城市和森林共用仓库根目录的 [requirements.txt](requirements.txt)。在运行两个场景的 Python 环境中执行以下命令。若两个场景使用不同环境，分别执行一次。

```powershell
python -m pip install -r requirements.txt
```

## 统一启动网页

复制 `.env.example` 为根目录 `.env` 并填写在线模型配置。安装 Node.js 后，在仓库根目录运行：

```powershell
node start.cjs
```

两个服务就绪后，浏览器会自动打开[城市巡查](http://127.0.0.1:8765/web/index.html)。点击顶部的「森林救火」或「城市巡查」切换场景。按 Ctrl+C 同时停止两个服务。只想启动服务时可用 `node start.cjs --no-open`。

顶部标签使用固定端口 8765 和 8775。统一启动时会忽略单独配置的 `FOREST_PORT`。如果端口占用，请先关闭对应服务再启动。

## 单独启动网页服务

| 场景 | 启动命令 | 默认地址 | 本地配置 |
| --- | --- | --- | --- |
| [城市](City/README.md) | `node City/server/index.cjs` | [城市操作台](http://127.0.0.1:8765/web/index.html) | `.env` |
| [森林](Forest/README.md) | `node Forest/server/index.cjs` | [森林工作台](http://127.0.0.1:8775/index.html) | `.env` |

首次运行时，按所选场景的说明配置 AirSim。两份场景说明中的“项目根目录”分别指 `City/` 和 `Forest/`。运行记录保存在各自的 `output/` 目录中，本地配置和运行记录均由 Git 忽略。

## Windows 打包

如需将城市与森林双场景、Python 运行时及桌面入口打包为独立的 Windows 安装程序，构建说明见 [packaging/README.md](packaging/README.md)。
