[CmdletBinding()]
param(
    [string]$Editor = 'D:\UE4\UE_4.27\Engine\Binaries\Win64\UE4Editor.exe',
    [string]$CityProject = 'D:\UE4\Project\City\citymap\projectt7_UE427\projectt7_UE427.uproject',
    [string]$ForestProject = 'D:\UE4\Project\Forest\PLEProceduralLandsc.uproject',
    [string]$SettingsDir = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'AirSim'),
    [string]$Destination = [Environment]::GetFolderPath('DesktopDirectory')
)

$ErrorActionPreference = 'Stop'
$forestMap = '/Game/Procedural_Ecosystem/Maps/Overview'
$mapFile = Join-Path (Split-Path -Parent $ForestProject) 'Content\Procedural_Ecosystem\Maps\Overview.umap'
foreach ($file in @($Editor, $CityProject, $ForestProject, $mapFile)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "找不到文件 $file" }
}

# 两个文件可能被手动对调过。按实际端口识别，城市使用 AirSim 默认端口。
$profiles = @{}
foreach ($name in 'settings.json', 'settings2.json') {
    $file = Get-Item -LiteralPath (Join-Path $SettingsDir $name)
    $config = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    $port = if ($null -eq $config.ApiServerPort) { 41451 } else { [int]$config.ApiServerPort }
    if ($port -notin 41451, 41452 -or $profiles.ContainsKey($port) -or
        $config.SimMode -ne 'Multirotor' -or -not $config.Vehicles.UAV_01) {
        throw "无法区分城市与森林配置，请检查 $file 的无人机设置和 RPC 端口。"
    }
    if ($port -eq 41452 -and -not $config.ExternalCameras.forest_inspector) {
        throw "森林配置 $file 缺少 forest_inspector 相机。"
    }
    $profiles[$port] = $file.FullName
}

$shell = New-Object -ComObject WScript.Shell
function Install-AirSimShortcut([string]$Scene, [string]$Project, [int]$Port, [string]$Map = '') {
    $path = Join-Path $Destination "AirSim - $Scene.lnk"
    $link = $shell.CreateShortcut($path)
    if ((Test-Path -LiteralPath $path) -and $link.TargetPath -ne $Editor) {
        throw "已有同名快捷方式指向其他程序，请先检查 $path"
    }
    $link.TargetPath = $Editor
    $link.WorkingDirectory = Split-Path -Parent $Project
    $argsList = @('"{0}"' -f $Project)
    if ($Map) { $argsList += $Map }
    $argsList += '-settings="{0}"' -f $profiles[$Port]
    $link.Arguments = $argsList -join ' '
    $link.Description = "AirSim $Scene · RPC $Port · $($profiles[$Port])"
    $link.Save()
    Write-Output "$path -> $($link.Arguments)"
}

# 城市沿用工程的 EditorStartupMap。森林工程默认打开空地图，需要指定 Overview。
Install-AirSimShortcut '城市' $CityProject 41451
Install-AirSimShortcut '森林' $ForestProject 41452 $forestMap
