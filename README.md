# LXC Manager — 飞牛 OS LXC 容器管理器

AI开发构建的飞牛 fnOS 上的 LXC 容器图形化管理应用。容器生命周期管理、模板选择、快照、备份、终端、全容器实时监控、宿主 LXC 版本查看与升级等功能，**不依赖 ZFS**——容器存储在 btrfs 子卷上（LXC dir 后端），无 btrfs 时退化为普通目录（容器照常跑，快照/克隆/备份不可用）。

希望能为大佬提供灵感，开发功能、UI都更好的lxc管理应用。

### 版本说明（2.6.x）
- **宿主 LXC 版本查看 / 升级**：概览「系统信息 → LXC 版本」可检查 apt 仓库里的新版本，一键升级 lxc / lxcfs / liblxc 等宿主包并实时查看输出。
- **全容器持续监控**：开启监控后对所有运行中容器每秒采样，每个容器保留 5 分钟曲线，切换容器或页面不丢数据。
- **以 root 运行**：后端按 `config/privilege` 直接以 root 启动，不再先尝试降权再回落；安全依赖严格的输入校验。
- **升级保留设置**：手动安装 fpk 升级会清空应用目录，设置会从 `/var/lib/lxcmanager` 的镜像自动找回。
- **长期运行与安全修复**：修掉了终端反复开关导致的线程/进程泄漏、备份大量输出时卡死、阻塞事件循环的慢操作等长期运行问题，以及配置注入、页面 XSS、在宿主执行容器内程序等安全隐患。

---

## 目录结构

```
fnos-lxc/
├── build.sh                  # 构建脚本，打包 .fpk 安装包
├── manifest                  # 应用元数据（名称/版本/依赖）
├── ui/
│   ├── index.html            # 单页应用入口
│   ├── app.js                # 前端逻辑（1980行）
│   ├── style.css             # 深色主题样式（823行）
│   └── config                # 前端配置（默认设置）
├── server/
│   ├── fnlxc.py              # Python aiohttp 后端（单文件）
│   ├── host_environment.py   # 安装/卸载钩子调用的宿主包与镜像模板助手
│   └── fnlxc_server          # 启动包装脚本
├── tests/
│   └── test_runtime.py       # unittest（性能缓存、批量监控、设置镜像、卸载安全）
├── mcp/
│   └── fnlxc_mcp.py          # 可选 MCP stdio 工具
├── wizard/                 # 安装向导
│   ├── install             # 安装向导（欢迎页）
│   └── uninstall           # 卸载确认向导
├── config/
│   ├── privilege           # 运行权限声明
│   └── resource            # 路径/设备资源声明
├── cmd/
│   ├── main                # 服务管理器（启动/停止/重启）
│   ├── install_init        # 安装前检查（检测 LXC、sysctl）
│   ├── install_callback    # 安装后初始化（创建用户、sudoers、路径镜像源）
│   ├── config_init         # 配置向导入口
│   ├── config_callback     # 配置保存回调
│   ├── upgrade_init        # 升级前检查
│   ├── upgrade_callback    # 升级后处理
│   ├── uninstall_init      # 卸载确认向导
│   └── uninstall_callback  # 清理管理器应用数据，保留容器数据
├── templates/
│   └── lxc-local           # 本地模板（从缓存 rootfs.tar.xz 创建）
├── ICON.PNG                # 应用图标
├── ICON_256.PNG            # 高清图标
├── LICENSE                 # MIT 许可证
└── manifest                # 应用元数据（名称/版本/依赖）
```

---

## 功能模块

### 概览
- **容器与系统信息**：显示运行中、已停止、冻结的容器数量，以及宿主 CPU 和网卡信息。点击状态可跳转到对应列表。
- **LXC 版本**：显示宿主 LXC 版本与应用版本，可「检查更新」并「更新 LXC」（详见下文「查看 / 更新宿主 LXC 版本」）。
- **实时监控**：开启后每秒用一次批量请求为**全部运行中容器**采样，显示 CPU、内存、网络和磁盘读写。每个容器各自保留最近 5 分钟的数据（只在浏览器内存里）；切换下拉框只是切换显示哪个容器，切到其他页面或详情页也继续采样。容器停止后保留历史、不再出点，删除后丢弃；点「关闭监控」或关闭页面才清空。

### 容器管理
- 列表支持名称搜索、状态筛选、手动刷新及批量启动、停止、删除。
- 容器页每 15 秒自动刷新。磁盘空间在后台低频扫描，首次结果出来前显示为「—」。

### 容器详情
- **信息监控**：从容器详情打开后查看该容器的实时曲线；若概览已开启监控，会直接显示已采集的历史。
- **信息**：容器配置项实时读取（IP、状态、镜像、创建时间等）
- **元数据**：描述、WEB-UI 地址、自启动、MAC 地址、排序号
- **配置**：LXC 配置文件在线编辑
- **快照**：创建快照、恢复快照、删除快照、从快照克隆
- **备份**：创建备份、恢复备份、删除备份
- **网络**：查看/修改网络类型（bridge/veth/none）

### 创建容器（4种方式）
1. **模板创建**：选择发行版（debian/ubuntu/alpine/centos/gentoo/gentoo-current）→ 选版本 → 选架构（amd64/i386/arm64）→ 下载镜像 → 创建
2. **克隆**：从现有容器克隆
3. **从快照恢复**：从已有快照创建新容器
4. **从备份恢复**：从 .tar.zst 备份恢复

从本地 Proxmox 模板新建无特权容器时，LXC 会为容器生成独立的 AppArmor 配置。这可以避免旧的固定 profile 拦截 Debian 13 的 systemd 启动流程。升级应用不会改写已有容器配置。

### 模板页面
- **系统模板**：从清华镜像源 `https://mirrors.tuna.tsinghua.edu.cn/lxc-images` 获取 lxc-download 支持的发行版列表
- **版本选择**：选完发行版后弹出 Modal 显示所有 amd64 版本（build 号）
- **下载**：调用 lxc-download 模板下载镜像到 `/var/cache/lxc/download/`
- **本地镜像**：扫描本地缓存目录，显示已下载镜像（发行版/版本/架构/大小），支持"创建容器"和"删除"按钮

### 终端
- 点击容器"终端"按钮通过 WebSocket 发送 lxc-attach 命令
- 支持交互式输入（stdin/stdout）
- lxc-sshd 类型容器（rootfs 为空）不支持 lxc-attach，需通过 SSH 连接

### 设置
- 镜像源 URL（默认：`https://mirrors.tuna.tsinghua.edu.cn/lxc-images`）
- 默认网络接口
- 容器默认存储路径
- 备份路径、压缩级别、线程数

### 查看 / 更新宿主 LXC 版本
仪表盘「系统信息 → LXC 版本」旁有「检查更新」按钮：
- 点击后后端执行 `apt-get update`（120s 超时），再用 `dpkg-query` / `apt-cache policy` 对比
  `lxc`、`lxc-templates`、`lxcfs`、`liblxc-common`、`liblxc1` 的已装版本与候选版本。
- 有新版本时出现「更新 LXC」按钮，确认后后台执行
  `DEBIAN_FRONTEND=noninteractive apt-get install -y --only-upgrade -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold <上述包>`，
  弹窗实时滚动显示 apt 输出（关闭弹窗不会中断升级，可再点「查看进度」）。
- 升级结束后（无论成败）按新版 `/usr/share/lxc/templates/lxc-download` 重新生成应用内的镜像源副本
  `templates/lxc-download-mirror`（与应用升级时 `host_environment.py template` 相同）；系统模板文件本身不做修改。

风险与注意事项：
- 这是对**宿主机系统软件包**的升级，不是升级本应用；apt 可能顺带升级依赖库。
- 正在运行的容器不会因升级被停止（`lxc-start` 进程已加载旧库），但之后的 `lxc-attach` 等新调用会用新库；
  若 `lxcfs` 被重启，运行中容器里的 `/proc/meminfo`、`/proc/cpuinfo` 等可能失效，需要重启容器。**建议先停止容器再升级。**
- 配置文件冲突时保留本地修改（`--force-confold`）。
- `apt-get update/install` 需要 root（后端默认以 root 运行）；若手动以非 root 调试后端，会走 `sudo -n`，而 `/etc/sudoers.d/lxcmanager` 只放行 `lxc-*`，
  此时检查更新只能使用现有 APT 索引、升级会失败并在输出中给出原因。查询版本（`dpkg-query`/`apt-cache policy`）不需要 root。
- 若这些包是安装本应用时自动装上的（见「卸载」），升级后版本与安装记录不再一致，卸载时将无法选择
  「清理本应用安装的 LXC 环境」，只能仅卸载管理器。
- 升级过程中重启本应用，apt 进程不受影响，但面板会显示“结果未知”，请重新「检查更新」确认版本。
- 相关接口：`GET /api/system/lxc-version[?refresh=1]`、`POST /api/system/lxc-upgrade`、`GET /api/system/lxc-upgrade/progress`。

---

## 卸载

应用中心提供三种方式：

| 选项 | 容器 | LXC 环境 |
| --- | --- | --- |
| 仅卸载管理器（默认） | 保持运行 | 保留 |
| 仅卸载管理器，先停止容器 | 正常关闭当前存储目录下已识别的容器 | 保留 |
| 停止容器并清理本应用安装的 LXC 环境 | 同上 | 仅清理有本应用安装记录、未被修改且未被其他包依赖的包 |

三种方式均清除 AppData 和应用设置，保留独立存储目录中的容器、镜像模板、快照及备份。前两种方式会保留 `/var/lib/lxcmanager` 下的设置镜像，重新安装后自动找回设置；选择清理 LXC 环境时一并删除。卸载不会更改容器自启动，也不回滚全局防火墙或 sysctl 设置。卸载整套 LXC 组件时，组件会执行自己的服务清理；本应用会在发现包文件被改过时停止此操作。

从较早版本升级时，如果没有可验证的包安装记录，可以选择前两种卸载方式。早期版本对宿主做过的网络和模板修改会保留，避免覆盖安装之后的手工调整。

---

## 架构

### 前端
- 纯原生 HTML/CSS/JS（无框架依赖）
- 参考 fnOS 内置应用的侧栏、概览和容器详情，支持浅色和深色主题

### 后端
- **Python aiohttp** + Unix Domain Socket（`${TRIM_APPDEST}/lxcmanager.sock`，通常即 `/var/apps/lxcmanager/target/lxcmanager.sock`）
- 由 `cmd/main` 通过 `TRIM_SERVICE_SOCKET` 环境变量传给后端
- 所有 LXC 操作通过 `lxc-*` 命令行工具调用
- LXC 缓存镜像：`/var/cache/lxc/download/`

### LXC 集成
- 使用应用内的 `lxc-download` 副本连接清华镜像源
- 支持 nesting 和 lxc-sshd 容器
- 快照命名：`snap0`, `snap1`, ... （lxc-snapshot 自动生成）
- 备份格式：`.tar.zst`

### 安全模型
- **后端以 root 运行**：`config/privilege` 声明 `run-as: root`，`cmd/main` 直接以 root 启动后端（btrfs、xz、rsync、ovs-vsctl、apt-get 都需要 root，服务账号无法提供真正的隔离）。安全依赖后端对输入的校验：容器名/参数格式、配置与元数据禁止换行、配置键黑名单、路径穿越检查、exec 危险命令黑名单、前端输出转义。
- **服务账号与 sudoers（保留）**：安装时仍会复用 `lxc` 账号或建立 `lxcmanager` 账号，并写入只授权 `lxc-*` 命令的 `/etc/sudoers.d/lxcmanager`，仅供以非 root 手动调试后端时使用（后端非 root 时 `lxc-*` 自动走 `sudo -n`）；卸载时清理未被管理员改写过的授权文件与账号。

---

## API 参考

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/lxc/list` | 容器列表 |
| GET | `/api/lxc/{name}/info` | 容器详细信息 |
| GET | `/api/lxc/metrics` | 批量实时监控：一次采样全部运行中/冻结容器（停止的不采），返回 `{sampled_at, containers: {name: 单容器 metrics 字段}, states: {name: state}}` |
| GET | `/api/lxc/{name}/metrics` | 单容器实时监控样本（兼容保留） |
| POST | `/api/lxc/{name}/{action}` | start/stop/restart/freeze/unfreeze/kill |
| DELETE | `/api/lxc/{name}` | 删除容器 |
| GET | `/api/lxc/{name}/config` | 配置文件 |
| PUT | `/api/lxc/{name}/config` | 更新配置 |
| GET | `/api/lxc/{name}/snapshots` | 快照列表 |
| POST | `/api/lxc/{name}/snapshot` | 创建快照 |
| POST | `/api/lxc/{name}/snapshot/{snap}/restore` | 恢复快照 |
| DELETE | `/api/lxc/{name}/snapshot/{snap}` | 删除快照 |
| GET | `/api/lxc/{name}/backups` | 备份列表 |
| POST | `/api/lxc/{name}/backup` | 创建备份 |
| POST | `/api/lxc/{name}/backup/{file}/restore` | 恢复备份 |
| DELETE | `/api/lxc/{name}/backup/{file}` | 删除备份 |
| GET | `/api/lxc/templates` | 可用发行版列表 |
| GET | `/api/lxc/templates/{distro}/versions` | 某发行版所有 amd64 版本 |
| GET | `/api/lxc/cache/list` | 本地已缓存镜像列表 |
| POST | `/api/lxc/cache/fetch` | 下载镜像到缓存 |
| DELETE | `/api/lxc/cache/{distro}/{release}/{arch}/{variant}` | 删除缓存镜像 |
| POST | `/api/lxc/create` | 创建容器 |
| POST | `/api/lxc/create/copy` | 克隆容器 |
| POST | `/api/lxc/create/from-snapshot` | 从快照创建 |
| POST | `/api/lxc/create/from-backup` | 从备份创建 |
| POST | `/api/lxc/{name}/terminal` | 终端（WebSocket upgrade） |
| GET | `/api/interfaces` | 网络接口列表 |
| GET | `/api/cpus` | CPU 信息 |
| GET | `/api/stats` | 系统统计 |
| GET | `/api/system/lxc-version` | 宿主 LXC 包已装/候选版本（`?refresh=1` 先 apt-get update） |
| POST | `/api/system/lxc-upgrade` | 后台升级宿主 LXC 包（并发时 409） |
| GET | `/api/system/lxc-upgrade/progress` | 升级进度与 apt 输出 |
| GET | `/api/settings` | 应用设置 |
| PUT | `/api/settings` | 保存设置 |

---

## 存储后端（btrfs 子卷，无需 ZFS）

本版本移除了对 ZFS 的强制依赖，改用 **LXC dir 后端 + btrfs 子卷**：

```
{LXC_PATH}/{name}/                      容器目录
{LXC_PATH}/{name}/rootfs                 rootfs 子卷（可写）→ lxc.rootfs.path = dir:<绝对路径>
{LXC_PATH}/{name}/.snapshots/{snap}      快照子卷（只读）
```

| 功能 | 实现 |
|------|------|
| 创建容器 | `btrfs subvolume create` + 下载模板后 rsync 进子卷 |
| 快照 | `btrfs subvolume snapshot -r` |
| 回滚 | 删 rootfs 子卷 → 从快照 `snapshot` 出新可写子卷（快照保留，可重复恢复） |
| 克隆 | `btrfs subvolume snapshot`（可写，CoW） |
| 备份 | `btrfs send <snap> | xz`，文件名沿用 `.zfs.xz` 后缀 |
| 恢复 | `xz -dc | btrfs receive <staging>` → rename 成 rootfs |

要求：`LXC_PATH`（如 `/vol1/lxc`）必须落在 btrfs 文件系统上。非 btrfs 时容器仍可创建/启动，但快照、克隆、备份接口会返回明确错误提示。

> 提示：`/api/zfs/pools` 接口路径与 `zfs_pool` 字段名保留未变（前端兼容），实际返回的是 btrfs 存储卷列表。

## MCP 工具（可选）

包内自带 `mcp/fnlxc_mcp.py`（零依赖 stdio MCP server，14 个工具），安装后位于 `<APP_ROOT>/mcp/fnlxc_mcp.py`。
它通过 FnLxc 的 Unix socket 调用后端 API，因此模型侧不需要 root、不需要碰 LXC 命令。

在 DSH profile（`cordis.patch.yml`）里加一条即可注册：

```yaml
- id: mcp-fnlxc
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: fnlxc
    transport: stdio
    command: /usr/bin/python3
    args:
      - /var/apps/lxcmanager/target/mcp/fnlxc_mcp.py
```

socket 默认自动探测（优先 `<APP_ROOT>/lxcmanager.sock`，与 `cmd/main` 一致），也可用环境变量 `FNLXC_SOCKET` 指定。

工具清单：`fnlxc_health`、`fnlxc_storage`、`fnlxc_settings`、`lxc_list`、`lxc_info`、
`lxc_control`（start/stop/restart/freeze/unfreeze/kill）、`lxc_exec`、`lxc_config_get`、
`lxc_config_set`、`lxc_snapshot`、`lxc_backup`、`lxc_create`、`lxc_delete`、`fnlxc_logs`。

自检：`python3 mcp/fnlxc_mcp.py --selftest`（打印 socket 探测结果与工具列表）。

## 应用中心升级兼容性（踩坑记录）

飞牛应用中心对第三方 fpk 的升级有若干未写进文档的硬要求，以下是实测结论。

### 1. `desktop_applaunchname` 必须是 `<appname>.Application`

```
对   desktop_applaunchname = lxcmanager.Application
错   desktop_applaunchname = lxcmanager.APPLICATION
```

写成全大写 `APPLICATION` 时，应用中心按 `<appname>.Application` 匹配桌面入口会失败，
拿到 nil 后在 `appenvs.New` 解引用 panic，表现为 `check` 任务每 30 秒崩一次。
而 `check` 是所有操作（更新/卸载/重启）的前置，所以看起来「什么都报服务异常」。
`ui/config` 里 `.url` 的 key 必须与它一致。

### 2. 应用标识（appname）一旦残留脏状态，只能换名

实测：同样的包内容、同样的结构，`appname = fnlxc` 升级必崩
（`InstallFileToDisk` at `operation.go:338`），改成 `appname = lxcmanager` 后一次通过。
数据库层（`app` / `app_service` / `app_open` / `app_shortcut` / `app_package`）
逐字段对比过，清空过全部六类目录（`@appcenter/@appconf/@appdata/@apphome/@apptemp/@appmeta`），
仍然崩 —— 残留标记在应用中心内部存储里，不在 PostgreSQL 的 `appcenter` 库里。

结论：**换一个全新的 appname 是唯一可靠的解法**，不要试图修旧标识。

### 3. 打包方式

`app/` 目录打成 `app.tgz`，根目录的 `cmd/ config/ wizard/ ICON.PNG ICON_256.PNG manifest`
直接进包；`manifest` 的 `checksum` 必须是 `app.tgz` 的 MD5。
`cmd/` 只保留 9 个标准钩子（install_init、install_callback、upgrade_init、upgrade_callback、
uninstall_init、uninstall_callback、config_init、config_callback、main），多余的辅助脚本会触发校验失败。
`wizard/` 可以省略；若保留，tips 项必须用 `helpText` 字段（写 `label` 会被拒：`wizard tips helpText is empty`）。

构建：`bash build.sh` → `dist/lxcmanager-x86-<version>.fpk`。

### 4. 手动 fpk 升级会清空应用目录

实测：手动安装新版 fpk 时，应用中心实际执行的是「卸载 + 安装」钩子（`upgrade_init` / `upgrade_callback`
不保证被调用），`@appconf` / `@appdata` / `@apphome` 会被整个重建——`fnlxc.cfg` 消失、
`host-packages.json` 与 sudoers 由 `install_callback` 重新生成。

本应用的做法：后端每次保存设置（以及每次启动）都把配置以 root 0600 镜像到应用目录之外的
`/var/lib/lxcmanager/fnlxc.cfg`（目录 0700，临时文件 + 原子替换）。`install_callback` 末尾与后端启动时
各兜底一次：**仅当配置文件不存在时**才从镜像恢复，已有配置绝不覆盖。镜像必须是 root 所有、无 group/other
权限的普通文件，逐行 `key=value`、键只允许已知设置项、值不含控制字符、路径类键必须是规范绝对路径；
任一不符就整份忽略并记 WARNING。「恢复出厂设置」会同时删除镜像；卸载时只有选择清理 LXC 环境才删除
`/var/lib/lxcmanager`。

---

## 上游与致谢

本项目 fork 自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)，遵循 MIT 协议。
原项目提供了飞牛 fnOS 上 LXC 图形管理器的完整骨架，本项目在其基础上做了以下改造：

| 改造项 | 说明 |
|---|---|
| 存储后端 | 移除强制 ZFS 依赖，改用 **btrfs 子卷 + LXC dir 后端**；无 btrfs 时退化为普通目录 |
| 网络 | 改用 LXC 原生 OVS 支持（`veth` + OVS 桥自动 `add-port`），不再需要 hook |
| 地址配置 | 支持静态 IPv4/IPv6、固定 MAC、VLAN Tag、MTU |
| 容器访问 | 支持设置 Root 密码、注入 SSH 公钥、环境变量 |
| 创建向导 | 对齐 PVE 创建 CT 的流程：资源限制（内存/Swap/CPU）、DNS |
| 界面 | 亮色/深色主题切换、卡片式模板列表、铺满式日志页 |
| 应用中心兼容 | 修复 `appname` / `desktop_applaunchname` / `config/privilege` 导致的升级崩溃 |

上游版权归 mg6630 所有，本项目的修改部分版权归 ansekafei 所有，均以 MIT 协议发布。
