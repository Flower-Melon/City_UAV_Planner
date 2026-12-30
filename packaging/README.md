# Windows 打包说明

面向开发者：如何从源码重新构建包含城市与森林双场景的 Windows 安装程序。所有命令均在**仓库根目录**执行。

## 前置环境

- Windows x64、Git、Node.js
- 已安装 `requirements.txt` 依赖的 Python 环境

## 构建步骤

在仓库根目录运行以下命令，复用现有场景和 Python 包，构建成功后覆盖 `packaging/dist/UAV_Planner_Setup`。

```powershell
python -B packaging/windows/release.py
```
