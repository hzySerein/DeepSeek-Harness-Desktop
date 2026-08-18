# DeepSeek Harness Desktop 架构与集成开发指南

本文档介绍 DeepSeek Harness Desktop 的底层架构、生命周期管理、离线受管插件体系、安全策略以及构建打包规范。

---

## 1. 运行时架构与服务生命周期

Desktop 作为一个轻量级 Electron 外壳，完全保留了官方 DeepSeek Harness Web UI 的路由与页面模型。应用启动时执行以下探测与引导流程：

```mermaid
flowchart TD
    Start([启动 Desktop]) --> Probe{探测 127.0.0.1:3080}
    Probe -->|端口已占用| CheckAsset{探测插件客户端资源<br/>/plugins/.../client.js}
    CheckAsset -->|返回 HTTP 200| Reuse[直接复用现有服务<br/>不修改配置/不重启]
    CheckAsset -->|资源缺失| CheckOwner{是否为 Desktop 自有子进程?}
    CheckOwner -->|是自有进程| StopOld[正常停止旧子进程<br/>等待端口释放] --> Bootstrap[离线插件引导安装]
    CheckOwner -->|外部未知进程| Preserve[严禁强制杀死<br/>日志提示用户手动重启 DSH]
    Probe -->|端口未占用| Bootstrap
    Bootstrap --> Spawn[启动 dsh web 服务]
    Spawn --> PollReady[轮询就绪探针]
    Reuse --> SwitchUI[关闭启动动画<br/>淡入主界面]
    PollReady --> SwitchUI
```

### 1.1 核心探测与所有权判定
1. **服务探测与复用**：
   - Desktop 启动时优先探测 `http://127.0.0.1:3080/` 及 `/plugins/dsh-plugin-session-delete/client.js`。
   - 若服务正常且插件资源返回 **HTTP 200**，则**直接复用**，跳过任何安装和重启操作。
2. **外部服务保护**：
   - 若检测到外部或用户在终端手动启动的 DSH 服务，Desktop **严禁强制杀死进程**，也严禁修改运行中的 Profile 配置；若插件资源缺失，仅在界面与日志中提示用户重启外部服务。
3. **自有子进程热升级**：
   - 若服务由当前 Desktop 进程树持有，且插件需要升级，Desktop 会平滑停止子进程、等待端口完全释放、执行插件升级，随后重新拉起 `dsh web`。

---

## 2. 离线受管插件体系 (`dsh-plugin-session-delete`)

为保障不同机器环境（包含离线、内网或路径带空格/中文）下的稳定性，Desktop 采用**离线受管内容寻址包**体系。

### 2.1 内容寻址与包结构
- **打包规范**：插件构建产物打包为 `dsh-plugin-session-delete-<version>-<sha256前12位>.tgz`（例如 `dsh-plugin-session-delete-1.0.0-b09bc3fb3f7d.tgz`）。
- **Manifest 规范 (`manifest.json`)**：
  ```json
  {
    "schemaVersion": 1,
    "packageName": "dsh-plugin-session-delete",
    "version": "1.0.0",
    "file": "dsh-plugin-session-delete-1.0.0-b09bc3fb3f7d.tgz",
    "sha256": "完整64位SHA256",
    "files": {
      "lib/index.js": "<sha256>",
      "lib/client.js": "<sha256>",
      "lib/invariant.js": "<sha256>"
    },
    "minimumDshVersion": "0.1.0-rc.6",
    "managedBy": "deepseek-harness-desktop"
  }
  ```
- **资源定位**：生产环境通过 `process.resourcesPath/bundled-plugins/session-delete/` 定位，严禁硬编码绝对盘符或开发源码路径。

### 2.2 四重受管所有权判定 (`isManaged`)
为了防止陈旧的 `managed.json` 错误接管用户手动安装的插件或开发调试软链接（`link:`），引导器必须**同时满足以下四项条件**才认定为 Desktop 受管：
1. **路径受限**：Profile `package.json` 中的 dependency 目标路径必须位于 `$DSH_HOME/desktop-managed/plugins/session-delete/` 目录下（且非 `link:` 软链）。
2. **记录匹配**：`managed.json` 中的包名与 Profile 名称一致。
3. **哈希匹配**：磁盘上受管 tgz 的实际 SHA-256 与 `managed.json` 中的 `packageSha256` 完全一致。
4. **实体匹配**：`node_modules` 实际安装目录存在，且其实际版本与 `installedVersion` 一致。

### 2.3 安装后真实性校验与自动回滚
在调用官方 `dsh plugin add` 命令后，Desktop 会执行严格的安装后校验：
- 核对 Profile `package.json` 依赖是否正确指向新的内容寻址 tgz。
- 核对 `dsh.profile.bundles` 中插件恰好出现一次。
- 核对 `node_modules` 中 `package.json` 版本与 `manifest.version` 一致。
- 核对安装到磁盘的 `lib/index.js`、`lib/client.js` 与 `lib/invariant.js` 的 SHA-256 与 `manifest.files` 完全匹配。

**失败回滚保护**：
- 若安装命令非零退出，原配置、`node_modules` 实体与 `managed.json` 保持完好。
- 若安装后文件真实性校验失败，引导器会自动调用官方命令回滚至原受管版本并恢复 `managed.json`，返回结构化状态 `stage: 'POST_INSTALL_VERIFICATION', rolledBack: true`，绝不把升级假失败标记为成功。

---

## 3. 会话永久删除插件业务模型

- **不可撤销清理**：
  - 彻底删除 `$DSH_HOME/sessions/<projectKey>/<sessionId>` 目录（支持 `session.jsonl` 及 Zstandard 压缩格式 `session.jsonl.zstd`）。
  - 清理 `session_projcache` 投影缓存中该会话的索引数据。
  - 清理工作区注册表中对该会话的引用。
- **安全路径约束**：删除路径严格限定在 `$DSH_HOME/sessions/` 内部，禁止路径遍历。
- **附件独立安全隔离**：共享附件目录 `attachments/` 中的内容寻址文件默认予以保留，防止误伤其他恢复或分叉会话。
- **三方插件兼容性**：不修改、不删除 `whale-girl` 等其他用户插件。

---

## 4. 环境变量与配置参考

| 环境变量 | 默认值 | 作用说明 |
| :--- | :--- | :--- |
| `DSH_HOME` | `~/.dsh` | DeepSeek Harness 数据与 Profile 根目录，支持跨磁盘自定义。 |
| `DEEPSEEK_HARNESS_CLI` | 自动查找 | 指定 `@deepseek-ai/dsh` 的 CLI 执行文件路径（`bin.js`）。 |
| `DEEPSEEK_NODE_PATH` | 自动查找 | 指定用于拉起 DSH 服务的 Node.js 解释器绝对路径（要求 22+）。 |
| `DEEPSEEK_PNPM_PATH` | 自动查找 | 指定 `pnpm` 可执行文件路径（用于离线受管包安装与管理）。 |
| `DEEPSEEK_HARNESS_LOCAL_URL`| `http://127.0.0.1:3080/` | 自定义 Web 服务监听与探测地址。 |
| `DEEPSEEK_HARNESS_CWD` | 用户 Home 目录 | 启动 DSH Web 时的初始工作目录。 |

---

## 5. 开发、测试与构建打包流程

### 5.1 常用脚本命令
```bash
# 1. 静态语法检查
npm run check:desktop

# 2. 插件单元测试 (Vitest)
npm run test:plugin

# 3. 桌面引导与状态机单测 (Node.js Test Runner)
npm run test:desktop

# 4. 可复现构建自动化测试 (两次独立构建比对产物 SHA-256)
npm run test:reproducible-plugin

# 5. 全链路真实集成测试 (使用临时 DSH_HOME 与真实 RPC 验证)
npm run test:integration

# 6. Electron Builder 解包测试
npm run desktop:pack

# 7. 生成正式生产安装包
npm run desktop:dist:win    # Windows NSIS 与 Portable
npm run desktop:dist:mac    # macOS DMG 与 ZIP
npm run desktop:dist:linux  # Linux AppImage 与 DEB
```

### 5.2 安装包特性
- **Windows NSIS**：已开启 `oneClick: false` 与 `allowToChangeInstallationDirectory: true`，用户可自主选择安装到其他磁盘与自定义路径。
- **资源打包过滤**：`extraResources` 严格配置为仅打包 `resources/bundled-plugins` 下的 `manifest.json` 与 `*.tgz`，禁止将完整源码或 `node_modules` 打入安装包。

---

## 6. 数据保留与卸载策略

- **卸载默认保留数据**：卸载 Desktop 应用程序时，**默认不删除** `$DSH_HOME`（保留全部历史会话、API 凭据、自定义配置及第三方插件）。
- **主动移除插件**：用户如需从 Web Profile 中彻底移除会话删除插件，可在终端中执行：
  ```bash
  dsh plugin --profile web remove dsh-plugin-session-delete
  ```

---

## 7. 安全与沙箱规范

- 启用 `contextIsolation: true` 与渲染进程原生沙箱，禁止渲染进程 Node.js 集成。
- 严禁在运行环境中使用 `NODE_PATH` 环境变量。
- 严禁向 `dsh web` 传递非法的 `--patch` 参数。
- 外部超链接（`http:` / `https:`）强制通过 Electron `shell.openExternal` 调用系统默认浏览器打开。
- 窗口导航严格限制在本地回环 DSH 服务源，阻断外部不受信导航。
