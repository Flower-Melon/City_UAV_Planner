# Windows 打包说明

面向开发者：如何从源码重新构建包含城市与森林双场景的 Windows 安装程序。所有命令均在**仓库根目录**执行。

## 前置环境

- Windows x64、Git、Node.js、`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（系统自带）
- 已安装 `requirements.txt` 依赖的 Python 环境
- 如需重新编译/Cook UE4 场景：UE 4.27 与 VS2019 C++ 工具链

## 核心文件（`packaging/windows/`）

- `PlannerBridge.inl` / `CityRuntimeBridge.inl`：注入 UE4 C++ 的原生运行时桥接（替代打包后不可用的 Editor Python API）
- `runtime.py`：导出可迁移的独立 Python 运行时（自动隔离旧版 AirSim `msgpack`）
- `adapt.py` / `planner_runtime.py` / `service.cjs` / `desktop.js`：应用打包适配、统一本地服务与顶栏控制条
- `Planner.cs` / `Setup.cs` / `uav_planner.ico`：桌面启动入口与安装/卸载向导
- `assemble.py`：组装 `City.zip`、`Forest.zip`、`Python.zip`、`Planner.zip` 及校验清单

## 构建步骤

### 1. 构建 UE4 场景包（仅首次或修改 UE4 工程时）

1. 在城市 UE4 工程引入 `PlannerBridge.inl` 与 `CityRuntimeBridge.inl`（`Build.cs` 需包含 `Json`、`JsonUtilities`、`ImageWrapper`、`RenderCore`、`RHI`、`CityAbnormalPeople`），在森林 UE4 工程引入 `PlannerBridge.inl`，分别编译并打包为独立目录放到：
   - `packaging/dist/CityPreview/`（含 `settings.json`，并保留 `CityCalibration/` 与 `Plugins/CityAbnormalPeople/Resources/` 下的外部 JSON 数据）
   - `packaging/dist/ForestPreview/`（含 `settings.json`）
2. 打包场景 ZIP：

```powershell
python -B packaging/windows/assemble.py scenes
```

### 2. 导出 Python 运行时包（仅首次或依赖变更时）

使用项目对应的 Python 解释器导出依赖并打包（第二个参数为提供 `msgpack 1.0.3` 的 `site-packages` 目录）：

```powershell
<目标python.exe> -B packaging/windows/runtime.py packaging/work/release1/payload/python <modern_site_packages>
python -B packaging/windows/assemble.py runtime
```

### 3. 编译入口并生成安装程序（改前端/Python/启动器时只需此步）

```powershell
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$ico = 'packaging\windows\uav_planner.ico'
New-Item -ItemType Directory -Force packaging\work\release1\payload | Out-Null

# 编译桌面入口
& $csc /nologo /target:winexe /optimize+ /platform:x64 /utf8output /win32icon:$ico `
  /out:packaging\work\release1\payload\UAV_Planner.exe `
  /r:System.Windows.Forms.dll /r:System.Security.dll packaging\windows\Planner.cs

# 打包应用并生成 SHA256 与文件清单（只打包 Git 跟踪文件，不复制 .env 和 output）
python -B packaging\windows\assemble.py app manifest

# 编译安装向导
& $csc /nologo /target:winexe /optimize+ /platform:x64 /utf8output /win32icon:$ico `
  /out:packaging\dist\UAV_Planner_Setup\UAV_Planner_Setup.exe `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:Microsoft.CSharp.dll `
  /resource:packaging\work\release1\payloads.txt,payloads `
  /resource:packaging\work\release1\files.txt,files packaging\windows\Setup.cs
```

## 构建产物

最终输出位于 `packaging/dist/UAV_Planner_Setup/`，包含 `UAV_Planner_Setup.exe` 与 `Planner.zip`、`Python.zip`、`Forest.zip`、`City.zip`，整目录分发即可。
