# NBEX 页面水印联调

NBEX 公共布局挂载水印适配层。Node.js 保存追溯记录并返回纯点阵 SVG。本机免 Token 联调和服务端 API Key 签发均使用 4% 不透明度的点阵，页面水印不显示文字或追溯码。

## 本机启动

使用 Node.js 20.19+ 和两个项目各自的包管理配置。在水印仓库根目录启动后端。

```powershell
cd D:\Code\watermarkNew
pnpm install --frozen-lockfile
$env:WEB_ORIGIN = 'http://127.0.0.1:5174'
$env:PORT = '4174'
$env:WM_NBEX_LEASE_MODE = 'local-test'
# 在本机业务页评估点阵大小，可填 3、4 或 5，重启签发进程后刷新页面。
$env:WM_NBEX_PREVIEW_DOT_SIZE = '4'
$env:WM_NBEX_DB_PATH = Join-Path $PWD.Path 'artifacts/runtime/nbex-watermark-local.sqlite'
pnpm --filter @wm/api start:nbex
```

本机模式使用独立 SQLite 文件及固定虚构主体。浏览器可以用 `127.0.0.1` 或 `localhost`，协议和端口须与 `WEB_ORIGIN` 一致。升级后重启签发服务并刷新联调页面，取得新版租约，验证页面点阵、签发响应及截图自检。

本机 4×4 视觉预览沿用 4% 不透明度和 160×160 周期，点对的采样像素位于方点内部。每个点占 16 个像素，5×5 对照占 25 个。验收时从 8810 同源签发入口核对 128 个 4×4 矩形及空展示文字，刷新后核对布局使用本次签发的 SVG。旧设置 `WM_NBEX_PREVIEW_5PX=1` 仍可启用 5×5，新设置优先；两项均未设置时使用 3×3。

另开一个 PowerShell 窗口启动前端。默认开启 NBEX 公共布局内的页面，可先设置 `VITE_WATERMARK_ROUTE_PREFIXES` 为逗号分隔的授权测试路由路径，按路径段匹配。设置 `VITE_WATERMARK_ENABLED` 为 `false` 或删除该环境变量可关闭功能。更改构建环境变量后重新启动或构建前端。

```powershell
cd D:\Code\JY_NB\fix-new\NBEX_Front_Manage-fix-new
$env:VITE_WATERMARK_ENABLED = 'true'
$env:VITE_WATERMARK_NBEX_AUTH = 'false'
$env:VITE_OPEN = 'false'
pnpm dev --host 127.0.0.1 --port 5174 --strictPort
```

打开 `http://127.0.0.1:5174`，用所选环境的授权测试账号登录。开发代理默认把 `/api/watermark/v1/` 转发至 `http://127.0.0.1:4174`。自定义水印后端端口时同时设置前端进程的 `WM_DEV_PROXY_TARGET`。业务接口继续使用 NBEX 原来的代理规则。

水印仓库根目录的 `pnpm dev` 会启动演示后端（4173）和演示前端。NBEX 联调需要单独运行上面的 `pnpm --filter @wm/api start:nbex`。若 8810 的签发请求返回 500，先确认启动日志显示 `NBEX watermark API (local-test) listening on 127.0.0.1:4174`，再用下方的 POST 命令验证代理。

## 内网联调

从内网设备使用 NBEX 时，在水印进程启动前把前端实际地址加入 `WM_NBEX_LAN_ORIGIN`。接受逗号分隔的内网来源，按协议、IP、端口完整匹配。NBEX 当前集成站点使用 `8810`，备用 Vite 入口使用 `5174`。这两个入口通过同源代理调用回环地址 `127.0.0.1:4174`。

```powershell
# 水印进程启动前
$env:WM_NBEX_LAN_ORIGIN = 'http://192.168.10.36:8810,http://192.168.10.36:5174'

# NBEX 前端目录，沿用上面的 VITE_WATERMARK_ENABLED 等配置
pnpm exec vite --host 192.168.10.36 --port 5174 --strictPort
```

在 `http://192.168.10.36:8810/#/home` 登录后可测试页面。开发代理支持项目使用的 `POST /api/watermark/v1/leases` 及短路径 `POST /watermark/v1/leases`。从 PowerShell 或 Postman 单独调试时附带同一个 `Origin`。浏览器地址栏发起 GET，签发接口会返回 `405` 和 `Allow: POST`。

```powershell
$origin = 'http://192.168.10.36:8810'
Invoke-RestMethod "$origin/api/watermark/v1/leases" -Method Post -Headers @{ Origin = $origin }
```

## 正式系统测试环境部署

在 NBEX 业务后端实现同源 `POST /api/watermark/v1/leases`。业务后端用自己的会话认证，取得已验证的主体和租户，再调用 Node.js 同路径签发。部署时将浏览器路由指向 NBEX 业务后端，构建设置 `VITE_WATERMARK_ENABLED=true` 和 `VITE_WATERMARK_NBEX_AUTH=true`。NBEX 业务后端根据认证结果构造下面的三个请求头，并转回 `{ watermark }` 响应。

```http
POST /api/watermark/v1/leases
X-Watermark-Api-Key: <服务端密钥>
X-Watermark-Subject: <NBEX 已认证用户 ID>
X-Watermark-Tenant: <NBEX 已授权租户 ID>
```

水印进程设置 `WM_NBEX_LEASE_MODE=api-key` 和 `WM_NBEX_API_KEY`，使用两端配置的同一个随机密钥，例如 32 字节随机值的十六进制表示。保持 API Key 只在服务器环境变量或密钥管理中。签发无需配置 NBEX 用户信息接口。服务默认监听 `127.0.0.1`，跨主机部署时用 `WM_NBEX_HOST` 指定内网地址，经内部 HTTPS 通道转发。SQLite 使用受控本地磁盘、单进程写入。

1. 登录后打开测试列表，检查 `POST /api/watermark/v1/leases` 返回 200、背景图块覆盖列表和普通弹窗，并测试滚动、点击和录入。
2. 切换账号或租户时核对旧码清除，退出后检查登录页未叠加水印。停用签发服务时检查过期水印清除且显示重试状态。
3. 如需追溯码核验，在 Node.js 侧配置 `WM_NBEX_VERIFY_PERMISSION` 为 NBEX 登记的专用权限标识，并配置调查页面的 `WEB_ORIGIN` 与核验用 `WM_NBEX_USERINFO_URL`。授权调查员可以用签发响应中的 `watermark.code` 调用 `POST /api/watermark/v1/verify`，附调查员请求头和 `{ "code": "签发追溯码", "caseId": "CASE-NBEX-001" }`。通过同租户查询、越权拒绝及重启后再查确认闭环。

当前签发服务不读取业务列表数据。签发失败时页面提示并重试，业务 API 保持已有行为。高敏感列表要在业务 API 内完成资源授权及签发门禁，再进入相应上线验收。正式调查案件权限、原图整体验收和平台转发仍需独立验证。

## NBEX 截图自检

本机试验台的「截图水印自检」可输入截图对应的 `watermark.signalId`，然后选择原始截图。签发标识在该截图对应时刻的 NBEX `POST /api/watermark/v1/leases` 响应中。截图后如果水印已续期，使用截图时那次签发的响应。图片与输入标识都在浏览器本地处理。输入留空会使用试验台当前演示租约的标识，适用于试验台页面自己的截图。

## npm 迁移

通用入口为 `packages/watermark-vue/src/index.ts`，导出 `WatermarkOverlay`、`useWatermarkLease` 和 `WatermarkTile`。本次 NBEX 在 `src/watermark/sdk` 使用同一份源码，Vue 组件和租约生命周期不引用 NBEX 源码。NBEX 自有的登录、路由范围及同源请求保留在 `src/watermark/NbexWatermark.vue`。发布时由 npm 包提供同名导出，将适配层的 `./sdk` 导入换成发布后的包名即可。打包、注册表、版本和发布凭证待发布任务确定。
