# 城市 / 森林共用网页文件

2026-12-19 从城市网页抽出，两边页面都按 `/shared/...` 引用：城市服务（`City/server/index.cjs`，8765）和森林服务（`Forest/server/index.cjs`，8775）都把 `/shared/` 映射到本目录。

| 文件 | 内容 | 用到的页面 |
|---|---|---|
| `css/tokens.css` | 颜色、字号、间距、圆角、栏宽等设计变量 | 城市、森林（森林另加 `Forest/web/css/forest-tokens.css` 放火情和地图符号颜色） |
| `css/shell.css` | 顶栏、三栏网格、左右栏分隔线、放大画面后的地图/画面分隔线 | 城市、森林（各自页面样式里仍可写差异和窄屏规则） |
| `js/splitters.js` | `UavSplitters.columns()` 左右栏拖宽；`UavSplitters.share()` 地图/画面比例。宽度存本机 localStorage，城市键名 `city-*`，森林 `forest-*` | 城市、森林 |
| `js/video-feed.js` | `UavVideoFeed.read()` 读服务端合并画面流（按 `X-Drone` 分机）；`UavVideoFeed.paint()` 画到画布 | 城市、森林 |

监控墙卡片、机载画面停靠等界面逻辑仍在各自 `airsim.js`，两边的机队数据和按钮不同，暂未合并。
