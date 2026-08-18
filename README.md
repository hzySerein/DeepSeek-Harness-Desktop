# DeepSeek Harness Desktop

DeepSeek Harness Web UI 的非官方 Electron 桌面封装。它保留原 Web UI 的页面结构、路由、样式和交互，增加一键启动、原生窗口控制、内置会话永久删除扩展（`dsh-plugin-session-delete`）以及约 2.5 秒的 DeepSeek 品牌启动动画。

> 本项目不是 DeepSeek 官方发行版，也不隶属于或受 DeepSeek 官方认可。DeepSeek 名称、鲸鱼图标及相关品牌素材归其权利人所有。

## 下载使用

当前仓库首先提供源码。若仓库右侧的 **Releases** 页面已发布对应版本，可直接下载安装包；尚无发布资产时，请按下方步骤从源码构建。

- **Windows**：提供 NSIS 向导安装程序（支持自定义选择其他磁盘与安装路径）以及便携版 EXE。
- **macOS**：提供 Apple Silicon（arm64）与 Intel（x64）的 DMG 和 ZIP 安装包。
- **Linux**：提供 AppImage 与 DEB 安装包。

桌面应用需要本机安装 DeepSeek Harness CLI 以及 pnpm（用于离线受管插件管理）：

```bash
npm install -g @deepseek-ai/dsh
npm install -g pnpm
```

应用启动时会自动检测 `http://127.0.0.1:3080/`；如果服务尚未运行，会自动完成内置插件就绪引导并启动 `dsh web`，Web UI 加载完成后平滑切换到主界面。

## 核心功能

- **内置会话永久删除**：集成 `dsh-plugin-session-delete@1.0.0` 扩展，支持在左侧工作区会话菜单中直接删除历史会话。
  - **不可撤销清理**：彻底删除会话独占的日志目录（`session.jsonl` / `session.jsonl.zstd`）、投影缓存（`session_projcache`）索引以及工作区引用记录。
  - **附件安全隔离**：会话外部共享的 `attachments/` 附件文件默认予以保留，防止误删跨会话引用的内容寻址资料。
  - **安装后真实性校验与安全回滚**：安装后实时校验代码文件哈希，若安装异常或文件不一致自动回滚至原版本，绝不假报成功。
  - **三方插件兼容性**：不修改、不删除 `whale-girl` 等其他已安装插件。
- **平滑过渡启动页**：启动页与主窗口统一为 1280×800，白色清爽渐变背景搭配浅蓝色光晕与 DeepSeek 官方鲸鱼流星动画，主窗口就绪后平滑交叉淡入。
- **原生窗口控制**：支持原生最小化、最大化/还原与关闭按钮；主窗口最小尺寸为 960×640，自适应 Web 响应式布局。
- **系统托盘集成**：关闭主窗口后默认最小化至系统托盘，可从托盘快速唤起或退出。
- **企业级安全隔离**：关闭 Node.js 集成，启用上下文隔离、沙箱机制与严格的外链安全控制。

## 服务与多环境兼容策略

1. **外部 3080 服务兼容**：
   - 若本地已独立启动 `dsh web`（端口 3080 且插件资源正常），Desktop 将**直接复用**该服务，不重复启动或重启。
   - 若检测到外部运行中的服务未加载会话删除插件，为保护外部独立进程，Desktop **严禁强制杀死外部进程**或修改其使用中的配置，并会在日志中提示用户在终端中重启外部 DSH 服务。
2. **自定义数据目录 (`DSH_HOME`)**：
   - 默认使用 `~/.dsh`。
   - 支持通过系统环境变量 `DSH_HOME` 自定义数据与 Profile 存放位置（支持任意磁盘与非系统分区）。
3. **离线内容寻址插件体系**：
   - 内置插件打包为内容寻址文件（`dsh-plugin-session-delete-<version>-<hash>.tgz`），离线安装包存放在 `$DSH_HOME/desktop-managed/plugins/session-delete/`。
   - 通过 Web Profile（`$DSH_HOME/profiles/web`）加载，完全支持可复现构建与零网络依赖运行。

## 卸载策略

- **数据完整保留**：卸载 Desktop 应用程序时，**默认保留** `$DSH_HOME`（包含所有会话、凭据、模型配置、附件以及其他插件如 `whale-girl`）。
- **插件清理**：若需要彻底从 Web Profile 中移除会话删除插件，可在终端中执行官方命令：
  ```bash
  dsh plugin --profile web remove dsh-plugin-session-delete
  ```

## 从源码运行

需要 Node.js 22 或更高版本，以及 pnpm：

```bash
npm install
npm run check:desktop
npm run desktop:dev
```

常用验证与测试命令：

- `npm run check:desktop`：静态语法检查
- `npm run test:plugin`：插件路径安全与边界测试
- `npm run test:desktop`：Desktop 引导与运行时单元测试
- `npm run test:desktop:plugins`：插件与桌面联合单元测试
- `npm run test:reproducible-plugin`：插件可复现构建验证测试
- `npm run test:integration`：隔离沙箱环境下的全链路集成测试

## 打包

在对应操作系统上生成目标平台安装包：

```bash
# 解包测试
npm run desktop:pack

# 生产安装包构建
npm run desktop:dist:win
npm run desktop:dist:mac
npm run desktop:dist:linux
```

构建产物输出位于 `release/`。更详细的架构说明与环境变量参考见 [DESKTOP.md](DESKTOP.md)。

## 品牌素材与许可

代码使用 [MIT License](LICENSE)。MIT 许可不授予 DeepSeek 商标、名称、鲸鱼图标、字体或其他品牌素材的权利。素材来源和获取日期见 [desktop/assets/BRAND_ASSETS.md](desktop/assets/BRAND_ASSETS.md)，公开或商业分发前请自行确认授权。
