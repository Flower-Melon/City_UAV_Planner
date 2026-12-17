# 无人机巡查平台

城市和森林场景各自包含地图、模型、任务规划代码和网页服务。以下命令均从仓库根目录执行。

## 启动仿真

双击桌面上的 **AirSim - 城市** 或 **AirSim - 森林**，待地图加载后点击 **Play**。城市使用工程默认地图，森林直接打开 `Overview`。切换场景时关闭当前编辑器，再用另一个快捷方式启动。

快捷方式通过 UE4 的 `-settings=` 参数指定各自的 AirSim 配置。直接双击 `.uproject` 或从编辑器的最近项目列表打开时，不会带上这个参数。

如需重建快捷方式，在 Windows PowerShell 中运行以下命令。脚本按 RPC 端口识别“文档”下 `AirSim` 目录中的 `settings.json` 和 `settings2.json`，不会改写配置。城市使用 41451（默认），森林使用 41452。交换文件名后需要重新运行脚本。

```powershell
.\tools\New-AirSimShortcuts.ps1
```

工程位置变化时，可用 `-Editor`、`-CityProject`、`-ForestProject` 和 `-SettingsDir` 指定本机路径。

## 启动网页服务

| 场景 | 启动命令 | 默认地址 | 本地配置 |
| --- | --- | --- | --- |
| [城市](City/README.md) | `node City/Web/serve.cjs` | [城市操作台](http://127.0.0.1:8765/web/index.html) | `City/LLM/.env` |
| [森林](Forest/README.md) | `node Forest/server/index.cjs` | [森林工作台](http://127.0.0.1:8775/index.html) | `Forest/.env` |

首次运行时，按所选场景的说明配置 AirSim，并在对应的 Python 环境中安装 `City/requirements.txt` 或 `Forest/requirements.txt` 中的依赖。

两份场景说明中的“项目根目录”分别指 `City/` 和 `Forest/`。运行记录保存在各自的 `output/` 目录中，本地配置和运行记录均由 Git 忽略。
