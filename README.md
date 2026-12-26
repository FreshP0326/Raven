# Raven

Raven 是独立开发的本地素材管理与浏览工具，与 Eagle 官方无隶属关系。可打开已有的 Eagle `.library`，也可使用 Vault-V1 `.vault` 管理新素材、画师订阅、快照和异盘备份。桌面端与浏览器共用同一套图库，局域网访问需手动开启。

第一次使用请在下载仓库后打开 [快速入门与灾难恢复指南](docs/guide.html)。升级前阅读 [更新日志](CHANGELOG.md)。**当前为 1.0 候选版**，重要素材请先在另一块磁盘保留完整备份。

升级至 Raven 后需要重新登录。自定义客户端请将管理请求头改为 `X-Raven-Admin: 1`。Eagle 素材库路径和 API 地址仍用 `EAGLE_LIBRARY_PATH` 和 `EAGLE_API_URL`。

### Pixiv 直连授权

使用 Pixiv 直连授权时，请在服务端环境或本地 `.env` 中设置已获授权的 `PIXIV_CLIENT_ID`、`PIXIV_CLIENT_SECRET` 和 `PIXIV_HASH_SECRET`，然后重启服务。公开仓库不附带客户端密钥。这些参数与个人账号的刷新令牌用途不同。未配置时无法使用依赖该授权的接口，仍可使用本地图库。

## Windows x64 安装版

运行 `Raven-<版本>-win-x64-Setup.exe`，首次打开 Raven 时设置访问口令，随后进入首次启动向导。安装版自带 Electron 和 Node.js，无需另外安装开发工具。关闭窗口后应用保留在托盘，更新或卸载前请在托盘选择“退出 Raven”。

默认仅本机可访问 `http://127.0.0.1:4178`。安装版使用独立配置，不会自动迁移源码版的设置和索引。首次启动会沿用 Eagle 自动发现逻辑。请勿同时用两个实例写入同一素材库。

全新安装的配置保存在 `%LOCALAPPDATA%\Raven\.env`。从旧版升级时，如果新目录没有配置，会沿用原来的 `%LOCALAPPDATA%\Eagle Web` 目录（包括索引和桌面设置）。旧版配置可能包含明文访问口令，新安装的管理员口令以加盐哈希保存，请勿分享。需要局域网访问时，在可信网络中完全退出应用，修改该文件中的 `HOST=0.0.0.0` 后重启。日志和索引在同目录的 `data` 下。覆盖安装和卸载均保留这些数据。素材库请放在程序安装目录之外。

### 在新电脑上构建安装包

使用 Windows x64、Git、Node.js 24 x64（验证版本 24.18.0）、pnpm 10.32.1、Inno Setup 6.5+ 和系统自带的 curl.exe。可运行 `npm install -g pnpm@10.32.1`。非默认安装位置请将环境变量 `ISCC_PATH` 指向 ISCC.exe。建议检出到短路径。

需要联网访问 npm、GitHub Releases 和 raw.githubusercontent.com，以下载依赖、better-sqlite3 预编译模块、Electron、Node.js 许可证和中文安装语言文件。若 SQLite 需要本地编译，请安装 Python 3 和 Visual Studio Build Tools 的“使用 C++ 的桌面开发”工作负载后运行 `pnpm rebuild better-sqlite3`。

在全新检出的仓库根目录打开 PowerShell，逐条执行，任何一步失败都应停止。无需复制 .env、素材库、缓存或旧构建目录。

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test --maxWorkers=2 --minWorkers=1
pnpm build
pnpm verify:entries
pnpm package:win
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$exe = "release/Raven-$version-win-x64-Setup.exe"
if ((Get-FileHash $exe -Algorithm SHA256).Hash -ne ((Get-Content "$exe.sha256" -Raw) -split ' ')[0]) { throw 'SHA-256 校验失败' }
```

`package:win` 自行编译前后端，在临时目录安装生产依赖并用随包 Node.js 检查原生模块。公开分发须同时交付同版本的 EXE、SHA-256 文件和原生源码归档。未指定证书时保留未签名包，签名配置见下文。gallery-dl 等可选工具、第三方账号和在线标签词典不随包分发。词典首次使用时联网获取。

### 1.0 发布约定

已实现功能见 [更新日志](CHANGELOG.md)。macOS 与 Linux 已提供源码运行、系统集成适配（钥匙串/密钥环、系统代理、自启动、桌面身份验证、macOS 原生菜单栏与 `⌘` 快捷键）以及 `package:mac` / `package:linux` 打包脚本；macOS 安装包和真实设备体验需在 macOS 主机或 GitHub Actions macOS 运行器验收。1.0 正式版还计划加入自动更新、第三方工具自动安装和多语言界面。

以 `package.json` 的 `version` 为唯一版本源。按 SemVer 使用 `X.Y.Z-rc.N` 和 `X.Y.Z`，安装包文件名和应用版本自动跟随。Windows 文件版本第四段为候选序号（1 至 65534），正式版为 65535。

变更先写入 CHANGELOG 的“未发布”。发布时更新版本号，将对应条目归入带日期的版本标题并提交。在干净检出完成上述检查，使用独立 Windows 用户验证首装登录、托盘退出、覆盖升级和卸载保留配置后，为验证过的提交创建附注标签，如 `git tag -a v1.0.0 -m "Raven 1.0.0"`。候选标签同样保留完整版本号。已发布的标签不移动，修复递增补丁号。

## 从源码快速开始

需要 Node.js 24 或更高版本、pnpm 10。Windows 可使用托盘启动器；桌面窗口与 CLI 入口见下文。

1. 将 `.env.example` 复制为 `.env`。默认仅监听本机。
2. 至少修改 `VIEWER_PASSWORD` 和 `SESSION_SECRET`。
3. 双击 `start.cmd`。
4. 在本机打开 `http://127.0.0.1:4177`。如需手机访问，在可信网络将 `HOST` 改为 `0.0.0.0` 并重启，使用电脑的局域网 IP 和端口 4177。

启动前必须配置 `VIEWER_PASSWORD` 和随机 `SESSION_SECRET`；服务会拒绝默认口令 `eagle` 和内置开发密钥。`GUEST_PASSWORD` 留空时禁用游客登录。

主界面右上角的设置按钮打开设置窗口。快捷键可在“快捷键”中查看并自定义（macOS 默认使用 `⌘`）；源码版在“通用”中提供登录自动启动开关（Windows 注册表、macOS LaunchAgent、Linux XDG Autostart）。

### macOS 与 Linux 打包

在对应平台安装 Node.js 24+ 与 pnpm 10 后运行：

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test --maxWorkers=2 --minWorkers=1
pnpm build
pnpm verify:entries
pnpm package:linux   # Linux x64/arm64 生成 release/Raven-<版本>-linux-<arch>.tar.gz 与 .sha256
pnpm package:mac     # macOS 生成 release/Raven-<版本>-macos-<arch>.tar.gz（及可用时的 .dmg）与 .sha256
```

Linux 解压后可运行目录内的 `./Raven`，或执行 `./install-desktop.sh` 创建桌面菜单入口；若内核启用了 AppArmor 非特权用户命名空间限制且 `chrome-sandbox` 未配置 root setuid，请按启动提示配置权限或在受信任环境设置 `RAVEN_ELECTRON_NO_SANDBOX=1`。

## 桌面 app 与命令行

两种入口共用同一个 Fastify 服务、React 界面、`.env` 和图库索引。首次从源码启动前，先运行 `pnpm install` 和 `pnpm build`。

`pnpm desktop` 会打开 Raven 桌面窗口。关闭窗口会将应用留在系统托盘。选择托盘菜单中的“退出 Raven”才会退出应用。桌面应用只会停止它自己启动的服务。

```text
pnpm desktop
```

日常使用可双击 `启动 Raven.cmd`，或运行 `pnpm desktop`。桌面和托盘入口复用最近一次成功的构建，缺少构建完成标记时会自动构建一次。修改源码后请运行 `pnpm build` 并完全退出再启动，或用 `pnpm desktop:dev` 在启动时检查源码时间。已运行的服务不会被强制替换。

启动记录保存在 `DATA_DIR/startup.jsonl`。按 `launchMs` 关联桌面与服务记录，`elapsedMs` 从启动器进程开始计算。复用服务时没有新的挂载记录。已登录的桌面窗口会记录首页数据返回、图库渲染和首张缩略图加载后的绘制时机。登录等待也会计入，空图库没有缩略图记录。

运行 `pnpm bench:startup` 可使用临时 Vault 测量挂载和首页读取。第 0 轮预热，后续 5 轮校验首页和统计结果。旧 Vault 的素材统计在空闲时补算，标签统计在首次使用标签时补算，之后随写入事务更新。

从旧版升级时，先退出旧服务并运行 `pnpm build`。CLI 在终端前台运行服务。按 `Ctrl+C` 会停止 CLI 启动的服务。`open` 会在后台启动或复用服务，再打开本机浏览器。`status` 查看状态。`stop` 只停止 CLI 启动的服务。

```text
pnpm raven
pnpm raven open
pnpm raven status
pnpm raven stop
```

要在其他目录直接运行 `raven`，请在项目目录执行一次 `pnpm link --global`。原有 `start.cmd` 仍会启动 Windows 托盘控制器和默认浏览器。

运行 `pnpm verify:entries` 可在临时图库和数据目录中验证 CLI 启动、桌面入口复用和 CLI 停止行为。

首次运行会建立索引。已有内容会逐批出现，不需要等完整索引结束。之后服务通过素材库中的 `mtime.json` 增量同步；Eagle 本机 API 只在确认指向同一个素材库时用于加速导入。

## 无需后台运行 Eagle

Raven 直接读取 `.library` 目录中的 `metadata.json`、`mtime.json`、各素材的 `metadata.json`、缩略图和原文件。Eagle 可以完全退出，文件夹树、搜索、标签、备注、颜色筛选、预览和原图仍可使用。

- `EAGLE_LIBRARY_PATH` 在首次升级时作为默认素材库路径导入。
- 之后可在“索引管理 → 素材库”中修复路径、添加其他素材库或切换活动库。
- Windows 下会从 `%APPDATA%\Eagle\Settings` 自动发现当前路径和历史路径。
- 不会递归扫描硬盘；媒体导入只写入已验证的活动 `.library`。
- 可以保留多套独立索引，但同一时间只有一个素材库处于活动状态；非活动库的分享链接会在切回该库后恢复。

素材库磁盘临时断开时，Raven 会保留文件夹、搜索和元数据浏览，并继续提供已经生成的 Raven 缓存预览。未缓存的预览和原图会提示素材库当前不可用，路径恢复后后台同步自动继续。

## 导入媒体

管理员可将文件或文件夹拖入界面，或使用工具栏“导入 → 选择文件 / 选择文件夹”。文件立即导入当前目录，保留子目录层级，同名原件不会被覆盖。底部显示进度，展开“详情”可查看错误并重试明确失败的项目。

Eagle 正在运行时，导入优先使用 Eagle API；Eagle 关闭时，只要活动素材库路径可验证，Raven 会直接写入该 `.library` 的原件、元数据和文件夹层级。无法验证库路径时会拒绝写入。关闭 Eagle 不影响浏览或离线导入。

一次批次最多同时上传 6 个文件，离线写入统一提交，减少大批量导入的元数据开销。进度区分已上传和已入库，失败原因直接显示在底部。批次失效时停止并提示重试，重试使用新批次。

管理员可点击“选择”进入批量模式，选择已加载素材并移入 Eagle 回收站；也可右键单个素材执行选择或移入回收站。切换文件夹或筛选后清除选择。Eagle 关闭时可离线软删除，保留原文件供 Eagle 回收站恢复；Eagle 运行时会验证其当前库与活动库一致后再操作。

支持图片、PSD/PSB/CLIP 等设计文件、视频、音频、3D 模型、PDF 和字体，单文件上限 1 GiB。PSD 保留原件，复用合成预览；预览失败会回退缩略图。可通过格式或类型筛选查看非图片素材，例如搜索 `格式:psd`。

“取消剩余”取消等待和待提交的文件，正在通过 Eagle 入库的文件继续处理，已经导入的内容保留。导入结果未确认（例如连接中断）时会停止后续文件并禁用重试，请先检查素材库，避免重复导入。此时服务端可能保留 `DATA_DIR/import-staging` 下的临时原件供恢复；确认处理结束后再清理。正常关闭批次或空闲一小时后会清理其他临时文件。

开发验证仅使用临时库：先运行 `pnpm build`，再运行 `node scripts/media-import-fixture.mjs`；另开终端执行 `node scripts/verify-media-import.mjs`。测试端口为 4189、4191，不连接真实 Eagle。

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EAGLE_LIBRARY_PATH` | 自动发现 | 首次启动或升级时导入的 `.library` 素材库路径种子 |
| `EAGLE_API_URL` | `http://127.0.0.1:41595` | Eagle 本机 API |
| `VIEWER_PASSWORD` | `eagle`（启动拒绝） | 管理员访问口令，启动前必须修改；`ADMIN_PASSWORD` 可覆盖此值 |
| `GUEST_PASSWORD` | 未设置 | 游客访问口令；留空时禁用游客登录 |
| `GUEST_FOLDER_NAME` | `01_插画` | 游客可访问的文件夹名称 |
| `SECURE_COOKIES` | `false` | HTTPS 公网部署应设为 `true`；仅可信 HTTP 局域网可保持 `false` |
| `PUBLIC_URL` | 未设置 | 反向代理后的公网 HTTPS 地址；配置后将检查弱口令和安全 Cookie 设置 |
| `SESSION_SECRET` | 内置开发值（启动拒绝） | 会话签名密钥，启动前替换为至少 32 位随机字符 |
| `SESSION_TTL_SECONDS` | `2592000` | 会话有效期（秒） |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `4177` | Web 服务端口 |
| `PREVIEW_MAX_SIZE` | `2048` | 优化预览的最大边长 |
| `MEDIA_CDN_CACHE` | `false` | 为缩略图和预览签发短期 CDN 访问令牌 |
| `MEDIA_TOKEN_WINDOW_SECONDS` | `900` | 媒体令牌时间窗口，最长有效时间会包含提前滚动区间 |
| `PREVIEW_WARM_QUEUE_SIZE` | `48` | 视口附近预览的后台生成队列上限 |
| `PREVIEW_WARM_CONCURRENCY` | 按 CPU 核心数计算（1–4） | 后台预览生成并发数；`.env.example` 设为 `1` |
| `DATA_DIR` | `data` | 应用配置、会话、Eagle 索引和预览缓存目录 |
| `LIBRARY_SNAPSHOT_PATH` | `data/library-snapshot.json` | 持久化文件夹树快照 |

Eagle 模式的索引数据库和预览缓存位于 `DATA_DIR`，不会写入 Eagle 素材库。Vault 模式的权威数据库、原件和派生预览位于所选 `.vault` 目录。

Vault 会在空闲时把查询索引、文件夹树和封面引用写入 `DATA_DIR/vault-query-index`。建议将 `DATA_DIR` 放在本机 SSD 上。缓存包含素材名、标签、笔记和注释等私有信息，请按图库的权限要求保护该目录。它不包含原件或封面图片。完全退出服务后可删除缓存，之后会自动重建。

首次建索引和旧库统计补算无需等待即可浏览首页。图库版本变化后，查询会先读取原库，等后台完成全量重建后再使用新索引。空间不足或缓存损坏时也会回到原库。重建期间新旧索引可能同时占用磁盘空间。

## 常用命令

```text
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm start
```

`pnpm start` 使用生产构建；首次可直接使用 `start.cmd` 自动完成依赖安装和构建。

## 功能

- 访问口令和 HttpOnly 会话 Cookie
- 文件夹树、FTS 名称/标签/备注搜索、游标分页
- 29 万级素材的虚拟化 justified 图片布局
- JPG、PNG、WebP、AVIF、SVG、BMP、GIF 浏览
- Eagle 缩略图、缓存预览、按需原图与 Range 请求
- 视口附近预览的低优先级后台预热
- Brotli/Gzip API 压缩和持久文件夹树快照
- 全屏预览、键盘翻页、移动端滑动、相邻图片预取
- Eagle 关闭后继续浏览已索引且仍位于磁盘上的素材
- 自动发现、保存并切换多个独立素材库索引
- 素材库断开时使用本地索引和已生成缓存降级浏览

## 安全边界

- 服务不会代理 Eagle 的原始 API，也不会返回 Eagle 应用首选项或开发者令牌。
- 媒体接口只接受已索引素材 ID，并在读取前验证真实路径仍位于当前 `.library` 内。
- SVG 使用沙箱响应头。
- 本项目使用普通 HTTP，仅适合可信局域网，不应直接暴露到公网。
- 公网部署应通过 HTTPS 反向代理，设置 `PUBLIC_URL=https://...`、`SECURE_COOKIES=true`、至少 32 位随机 `SESSION_SECRET`，并使用至少 12 位不可预测的管理员口令。启动时会对默认/弱口令和关闭安全 Cookie 给出警告。
- 局域网 HTTP 部署可以使用 `SECURE_COOKIES=false`，并应限制在可信网络；不要将端口直接映射到公网。
- Windows 托盘自动启动仅允许管理员从本机回环地址修改。
- CDN 签名仅允许短期读取缩略图和优化预览，不授予原图、元信息或管理权限。

## Cloudflare 图片缓存

启用 `MEDIA_CDN_CACHE=true` 后，前端会使用带 `.webp` 后缀的签名媒体地址，使 Cloudflare 默认静态缓存能够识别它们。若账户策略仍将其标记为 `DYNAMIC`，再在 Cloudflare Cache Rules 中为以下条件建立“Eligible for cache”规则，并让 Edge TTL 遵循源站缓存头：

```text
http.host eq "gallery.example.com"
and starts_with(http.request.uri.path, "/media/")
and (ends_with(http.request.uri.path, "/thumbnail.webp") or ends_with(http.request.uri.path, "/preview.webp"))
and http.request.uri.query contains "access="
```

将 `gallery.example.com` 替换为实际域名，保持默认的完整查询字符串缓存键。不要把 `/original`、`/download` 或 `/api/` 加入缓存规则。

## 当前限制

- 首次完整文件系统回退扫描可能持续数分钟，具体取决于磁盘速度。
- 非图片格式的预览能力取决于格式和可用缩略图；不支持的格式保留原件并显示类型图标。
- 修改 `.env` 后需要重启服务。
- 同一时间仅有一个活动素材库；切换素材库会短暂重启服务。

## 开发与发布检查

在独立检出目录中执行，避免覆盖日常使用的 `dist-client/` 和 `dist-server/`：

```text
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:entries
```

`verify:entries` 使用临时数据目录、临时库和回环端口。`bench:index` 和 `scripts/benchmark-media-import.mjs` 同样使用临时库，需先构建。

提交与发布时保留源码、测试、运行脚本、配置示例和锁文件；本地 `.env*`（除 `.env.example`）、`data/`、依赖目录、构建产物及临时审计资料均由 `.gitignore` 排除。

## 技术文档

- [Vault-V1 存储架构规范](docs/VAULT_V1_ARCHITECTURE_SPEC.md)

## 发布与许可

[Windows 检查](.github/workflows/windows-rc.yml)可在 GitHub Actions 中手动运行。工作流在临时 Windows 主机上验证构建、带已有配置的静默安装、同版覆盖与卸载重装。首次交互设置口令、真实跨版本升级和实际设备体验另行验收。打包时会通过随包 Node.js 再次检查服务启动、复用与退出。

参见 [Windows 生产依赖许可清单](docs/windows-dependencies.json)。更新锁文件后在 Windows x64 上运行 `pnpm licenses list --prod --json`，仅保留包名、版本和许可证字段，避免提交本机路径。清单不含 Electron、Node.js 及其内嵌组件。

打包脚本比对临时生产安装中的全部包名和版本。更新清单时还应核对 hoisted 安装引入的额外依赖（如 tslib），逐项复核原文。详见 [Windows 再分发复核](docs/redistribution.html)。默认构建仅供本地测试。RC4 使用 `python scripts/windows/native-sources.py` 从已审核的 `.audit/rc4-sources` 归档生成材料，依赖 Python 3.11+ 和 Rust 1.99.0。将按[构建说明](docs/native-build.html)重建的 `skia.win32-x64-msvc.node` 放入 `release/rc4-redistribution`，将环境变量 `RAVEN_NATIVE_BUNDLE` 指向此目录，再执行 `pnpm package:win`。核对 [SHA-256 清单](docs/native-manifest.json) 后才会替换暂存目录的 Canvas 并附上原生声明。独立重建若哈希变化，先复核来源再更新清单。

项目原创部分适用 [非商业共享许可 1.0](LICENSE)。允许非商业使用、修改和再分发，须保留版权与许可，修改版须标明修改并沿用许可。商业用途需另行书面授权。第三方依赖按各自许可使用。五个本地字体的来源和 OFL 1.1 全文见 [字体声明](src/client/public/font-licenses.txt)。

### Windows 代码签名

在构建用户的 Windows 个人证书库中配置带私钥的正式代码签名证书。设置 `RAVEN_SIGN_CERT_SHA1` 为证书的 40 位十六进制指纹（仅用于选证书）。令 Windows SDK 的 `signtool.exe` 在 PATH 中可用，或设置 `RAVEN_SIGNTOOL_PATH` 为其完整路径。RFC 3161 时间戳默认使用 DigiCert，可用 `RAVEN_SIGN_TIMESTAMP_URL` 指定服务地址。

运行 `pnpm package:win`。主程序、Inno 卸载程序和安装程序均用 SHA-256 签名和时间戳，逐个执行 Authenticode 验证。通过后才复制安装程序并生成 SHA-256。指定证书后，选证书、签名、时间戳或验证失败均会终止构建。未指定证书时输出未签名包。需要强制签名时设置 `RAVEN_REQUIRE_SIGNING=1`。不要将证书私钥或密码提交到仓库。旧安装包不会因本次构建失败而删除，交付前须核对构建结果及签名状态。
