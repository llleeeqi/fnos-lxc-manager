<div align="center">

<img src="./ICON_256.PNG" width="108" alt="LXC Manager Logo" />

# LXC Manager for fnOS

**在飞牛 NAS 上，像玩 PVE 一样优雅地跑 Linux 系统容器**

**无需 ZFS · 原生兼容飞牛 Btrfs 存储空间 · 桥接直通局域网 · 类原生桌面级 UI**

[![Version](https://img.shields.io/badge/Version-v2.6.4-0969da?style=flat-square)](https://github.com/llleeeqi/fnos-lxc-manager/releases)
[![Platform](https://img.shields.io/badge/Platform-飞牛_fnOS_(x86__64)-2da44e?style=flat-square)](https://github.com/llleeeqi/fnos-lxc-manager)
[![Storage](https://img.shields.io/badge/Storage-Btrfs_Subvolume_(No_ZFS)-fb8500?style=flat-square)](#底层揭秘btrfs-子卷是怎么替掉-zfs-的)
[![License](https://img.shields.io/badge/License-MIT-8b949e?style=flat-square)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/llleeeqi/fnos-lxc-manager?style=flat-square&logo=github&color=e3b341)](https://github.com/llleeeqi/fnos-lxc-manager/stargazers)

[**🚀 3 分钟上手**](#-3-分钟快速上手) · [**✨ 界面与亮点**](#-界面预览) · [**🆚 与原版对比**](#-站在巨人肩膀上我们改动了什么) · [**🔧 飞牛打包避坑实录**](#-给飞牛开发者的避坑实录)

</div>

---

> ⭐ **走过路过，如果这个小工具帮你省下了开虚拟机的几 G 内存，或者填平了你在飞牛上折腾 LXC 的坑，请动动手指点亮右上角的 Star！**  
> 你的每一颗星，都是这个项目继续打磨 UI、修 Bug、跟进飞牛新版本的动力。也希望能抛砖引玉，给各位大佬提供灵感，一起把飞牛的容器生态做得更好玩！

---

## 💬 为什么要做这个项目？

用飞牛 fnOS 的朋友，大概率都遇到过这个纠结：

- **想跑个完整的 Debian / Ubuntu / Alpine 环境**（比如装个旁路由、编译点东西、跑个 systemd 常驻服务，或者单纯想要台干净的 Linux 小机器 SSH 进去折腾）；
- **用虚拟机（KVM）吧**，哪怕啥也不干，划出去的几 G 内存和固定 CPU 开销实打实地吃在那里，J4125 / N100 这类小主机看着都心疼；
- **用 Docker 吧**，它天生是跑单进程应用的，不是完整系统，一碰 systemd、多服务、网卡直通就开始别扭。

**LXC（Linux 系统容器）其实就是最优解**——它和宿主机共用内核，**开机只要 1 秒，待机内存占用只有几十 MB**，但走进去就是一个五脏俱全的 Linux 发行版（Proxmox VE 里的 `CT 容器` 就是它）。

之前社区里有大佬做过飞牛的 LXC 管理器（[mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)），但很多朋友兴冲冲装上后，第一步就被拦住了：

1. **强依赖 ZFS**：原版第一句话就是“基于 ZFS”。可绝大多数飞牛用户的存储空间都是默认的 **Btrfs**，没有 ZFS 池，装上直接提示“无可用 ZFS 池”，寸步难行；
2. **桥接网络不通**：飞牛底层用 OVS（Open vSwitch）管理网桥，原版的 `macvlan` 挂上去之后，容器虽然能拿到 IP，但流量进桥就丢，根本出不了网；
3. **应用中心一升级就崩**：因为飞牛应用中心对第三方 `.fpk` 有几处未公开的校验机制，原版装上后点“检查更新 / 升级 / 卸载”会高频报错“服务异常”。

于是就有了这个重制版 **LXC Manager**——**把 ZFS 彻底换成飞牛原生的 Btrfs 子卷，修通 OVS 桥接网络，把创建流程对齐 PVE，再把 UI 重新打磨成飞牛桌面的原生质感。**

---

## 📸 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/dashboard.png" alt="概览与宿主信息" />
      <br />
      <sub><b>1. 原生感概览页</b>：服务状态、容器计数、宿主 LXC 版本检查与一键升级</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/monitor.png" alt="全容器实时监控" />
      <br />
      <sub><b>2. 全容器持续监控</b>：每秒批量采样，保留 5 分钟曲线，切页面也不断流</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/storage-wizard.png" alt="首次使用向导" />
      <br />
      <sub><b>3. 零门槛存储向导</b>：自动识别飞牛 Btrfs 存储卷（如 /vol1），选完即用</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/install-fpk.png" alt="应用中心手动安装" />
      <br />
      <sub><b>4. 标准 FPK 安装包</b>：飞牛应用中心「手动安装」直装，覆盖升级不丢配置</sub>
    </td>
  </tr>
</table>

---

## ✨ 核心亮点（人话版）

### 1. 告别 ZFS，原生吃满飞牛 Btrfs 子卷
不再需要专门去命令行折腾 ZFS 池！只要你的飞牛存储空间是默认的 **Btrfs**（比如 `/vol1`），选定之后就能直接获得：
- **秒级快照 & 随时回滚**：改坏了系统配置？点一下回滚，1 秒回到快照时的状态，而且快照本身继续保留，可以反复回滚；
- **CoW 零拷贝克隆**：依托 Btrfs 写时复制（Copy-on-Write），从现有容器或快照克隆一台新机器，几乎不占额外空间、秒级完成；
- **打包备份 & 异机恢复**：一键导出高压缩备份包，随时恢复成新容器。
- *哪怕你的目录不在 Btrfs 上，它也会自动退化为普通目录模式，容器照样能创建、能开机、能进终端（只是不能用快照和备份，绝不会假装成功坑你）。*

### 2. 网络不再抓瞎：局域网桥接直通 + PVE 级创建向导
- **完美适配飞牛 OVS 网桥**：摒弃在 OVS 上水土不服的 `macvlan`，改用 LXC 原生 `veth` + OVS 自动端口挂载。选择**桥接模式**后，容器就像家里多插了一根网线的实体机，直接从你的主路由拿局域网 IP（以及公网 IPv6），局域网内其他设备直连无阻碍；也支持 `lxcbr0` **NAT 模式**。
- **像 PVE 一样创建容器**：
  - **资源限制（cgroup2）**：限制 CPU 核心数、CPU 百分比、内存大小、Swap 大小，防止单个容器吃满 NAS；
  - **网络精调**：静态 IPv4 / IPv6、网关、固定 MAC 地址（固定 MAC 意味着 DHCP 静态保留 + EUI-64 IPv6 后缀同时固定）、VLAN Tag、MTU、自定义 DNS；
  - **开箱即连**：创建时直接设好 **Root 密码**、一键导入 **SSH 公钥（`.pub`）**、注入自定义环境变量（如 `TZ=Asia/Shanghai`）。
  - **Debian 13 / 无特权容器友好**：新建无特权容器时由 LXC 动态生成独立 AppArmor 配置，解决旧版固定 profile 拦截 Debian 13 `systemd` 启动的问题。

### 3. 国内清华 TUNA 镜像源直连 + Web 终端随点随进
- **内置清华镜像源**：对接 TUNA `lxc-images` 与 Proxmox CT 模板源，Debian、Ubuntu、Alpine、CentOS、Gentoo 等主流发行版点选即下，先落盘到本地模板缓存，断网也能反复秒建容器。
- **自带双模 Web 终端**：不用开 SSH 软件，浏览器里点「终端」直接进容器命令行。底层自动按 `/bin/bash` → `/bin/sh` → `/bin/ash` 顺序探测，**Alpine 容器也能丝滑进终端**；还提供「快捷命令执行」模式。

### 4. 全容器实时监控 & 宿主 LXC 在线升级（v2.6 新特性）
- **真·后台持续采样**：开启监控后，每秒用一次批量请求同时采集**所有运行中容器**的 CPU、内存、网络吞吐、磁盘读写，在前端保留最近 5 分钟平滑曲线。你在下拉框切容器、甚至切去别的页面再切回来，曲线都不会断！
- **面板内一键升级宿主 LXC**：在「概览 → 系统信息 → LXC 版本」旁点一下**检查更新**，就能对比宿主机 `apt` 仓库里的 `lxc / lxcfs / liblxc` 新版本，弹窗实时滚动看 `apt` 升级输出。
- **手动覆盖升级不丢配置**：针对飞牛应用中心“手动安装新版 fpk 会清空应用目录”的特性，专门做了 `/var/lib/lxcmanager` 安全配置镜像，重装/升级后自动找回你的存储路径和设置。

### 5. 给 AI 玩家留了彩蛋：内置零依赖 MCP Server
包内自带 `mcp/fnlxc_mcp.py`（标准 stdio MCP 协议，提供 14 个工具，走 Unix Socket 通信）。如果你在玩 Claude / DeepSeek / Cursor 等支持 MCP 的 AI 助手，挂上它之后，就能直接用自然语言让 AI 帮你巡检容器状态、建快照、改配置、看日志。

---

## 🚀 3 分钟快速上手

### 方式一：直接下载 `.fpk` 安装（推荐 99% 的用户）

1. 前往本仓库的 [**Releases 页面**](https://github.com/llleeeqi/fnos-lxc-manager/releases) 下载最新的 `lxcmanager-x86-<版本>.fpk`（也可直接克隆仓库运行 `bash build.sh` 构建）；
2. 打开飞牛 fnOS 桌面 → **应用中心** → 左下角 **手动安装**；
3. 上传刚刚下载的 `.fpk` 文件，在弹出的“未经验证应用的安全提示”中点击 **同意**；
   > 💡 **首次安装提示**：如果宿主机还没装过 LXC 底层组件，安装后钩子会自动在后台执行 `apt-get install lxc lxc-templates lxcfs bridge-utils`，耐心等待完成即可。
4. 从飞牛桌面打开 **LXC 容器管理**：
   - **第一步**：在弹出的向导里选择你的 Btrfs 存储卷（例如 `/vol1`），点击「保存并开始使用」；
   - **第二步**：切到左边的 **「镜像模板」**，挑一个顺眼的系统（比如 Debian 12 或 Alpine）点下载；
   - **第三步**：切到 **「容器 → 添加容器」**，选好刚下载的本地模板、填个名字、设个 Root 密码，点创建——**不到 10 秒，你的第一台 LXC 小机器就跑起来了！**

### 方式二：从源码自己打包 `.fpk`

如果你想自己改点前端或后端逻辑，打包只需要一行命令（在任意 Linux 环境或 WSL 下）：

```bash
git clone https://github.com/llleeeqi/fnos-lxc-manager.git
cd fnos-lxc-manager
bash build.sh
# 构建产物会输出在：dist/lxcmanager-x86-2.6.4.fpk
```

---

## 🆚 站在巨人肩膀上：我们改动了什么？

本项目 fork 自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)，非常感谢原作者搭起了飞牛 LXC 管理器的骨架。为了让大家在日常主力 NAS 上用得顺心，我们做了大刀阔斧的改造（更底层的代码级细节可看 [《与原版的差异》](./docs/与原版的差异.md)）：

| 维度 | 原版 `mg6630/fnos-lxc` | 本项目 `fnos-lxc-manager` |
| :--- | :--- | :--- |
| **存储门槛** | 强依赖 **ZFS**，没 ZFS 池连向导都过不去 | 改用 **Btrfs 子卷 + LXC `dir:` 后端**；无 Btrfs 时优雅退化为普通目录 |
| **桥接网络** | `macvlan` 挂飞牛 OVS 桥，能拿 IP 但数据包进桥就丢，无法上网 | 原生 **`veth` + OVS 自动 `add-port`**，免 hook、免重编，桥接直通局域网 |
| **创建容器选项** | 仅名称、模板、自启动、网络模式 4 项 | 对齐 **PVE 创建 CT**：CPU/内存/Swap 限制、静态 IPv4/v6、网关、固定 MAC、VLAN、MTU、DNS、Root 密码、SSH 公钥、环境变量、无特权开关 |
| **Web 终端** | 写死 `/bin/bash`，Alpine 等精简系统点终端直接报错 | 自动按 `bash → sh → ash` 顺序探测，并修复反复开关终端的进程/线程泄漏 |
| **性能与监控** | 单容器轮询，页面切换即断 | **全容器每秒批量采样**（5 分钟内存历史曲线）+ 磁盘占用后台低频异步扫描不卡列表 |
| **宿主 LXC 维护** | 需自己 SSH 到飞牛宿主机敲命令查版本、升级 | 面板内置 **宿主 LXC 版本检查与一键 APT 升级**，实时查看滚动日志 |
| **UI 与交互** | 仅深色模式，双行顶栏，列表较紧凑 | 对齐飞牛原生视觉，**亮色/深色主题无缝切换**，侧边导航栏、卡片式模板源、铺满式日志页 |
| **应用中心兼容** | 更新/卸载必报“服务异常”，手动覆盖升级会丢配置 | 修复 3 处应用中心 panic 陷阱；新增 `/var/lib/lxcmanager` **配置自动镜像找回**与 **三档安全卸载向导** |

---

## 🔍 说明书与进阶细节

### 1. 功能模块速览
- **概览**：服务在线状态、运行中/已停止/已冻结容器计数（点击可直达对应筛选列表）、宿主 CPU 与物理/网桥接口摘要（自动折叠几十个虚拟接口）、宿主 LXC 版本检查与在线升级、全容器实时监控面板。
- **容器列表 & 批量操作**：按名称实时搜索、状态筛选、一键直达容器 WebUI、批量启动 / 停止 / 删除。
- **容器详情弹窗**：
  - **信息 & 监控**：单容器实时曲线（与概览页共享采样历史）、IP、镜像、创建时间；
  - **元数据**：备注描述、WebUI 快捷跳转地址（支持 `[IP]` 变量替换）、开机自启开关、固定 MAC 地址、启动排序号；
  - **配置**：在线直接编辑容器的 LXC `config` 原始配置文件（带危险配置键黑名单保护）；
  - **快照 & 备份**：创建/回滚/删除快照、从快照直接克隆新容器；创建/恢复/删除备份包；
  - **网络**：随时切换 `bridge` / `veth` / `none` 网络配置。
- **创建容器（4 种姿势）**：本地模板创建（Proxmox 风格完整表单）、克隆现有容器、从快照衍生新容器、从备份包恢复为新容器。

### 2. 宿主 LXC 在线升级是怎么工作的？
点击概览页「系统信息 → LXC 版本」旁的 **检查更新**：
- 后端会先执行 `apt-get update`，再用 `dpkg-query` 与 `apt-cache policy` 比对宿主机的 `lxc`、`lxc-templates`、`lxcfs`、`liblxc-common`、`liblxc1` 版本；
- 发现新版本后点 **更新 LXC**，后台会以非交互模式执行 `apt-get install -y --only-upgrade`（保留本地改过的配置文件 `--force-confold`），并在弹窗实时输出进度；升级完成后自动同步刷新应用内的镜像源模板脚本。
- ⚠️ **温馨提示**：升级的是飞牛宿主机的系统软件包。正在运行的容器不会被强行关机，但如果 `lxcfs` 被重启，运行中容器里的 `/proc/meminfo` 等挂载点可能会失效——**建议先停止容器再点升级**。

### 3. 三档干净卸载（绝不乱删你的数据）
在飞牛应用中心卸载本应用时，卸载向导会给你三个明明白白的选择：

| 卸载选项 | 你的容器与备份数据 | 宿主机 LXC 环境 | 设置镜像 (`/var/lib/lxcmanager`) |
| :--- | :--- | :--- | :--- |
| **1. 仅卸载管理器（默认）** | **保持运行**，数据完整保留 | 保留 | 保留（下次重装自动找回设置） |
| **2. 仅卸载管理器，先停止容器** | 正常关机，数据完整保留 | 保留 | 保留（下次重装自动找回设置） |
| **3. 停止容器并清理本应用安装的 LXC 环境** | 正常关机，**容器/模板/快照/备份文件依然保留** | 仅卸载安装记录在册、未被改过且无其他依赖的 LXC 包 | 一并清理 |

### 4. 底层揭秘：Btrfs 子卷是怎么替掉 ZFS 的？
为什么我们不用 LXC 自带的 `-B btrfs` 驱动，而是用 `dir:` 后端 + 自己调 `btrfs` 命令？  
因为 LXC 内置的 btrfs 驱动在不同版本间语义变动过，而 `dir:` 后端只把路径当普通目录看待，**兼容性最稳**；所有子卷特性由我们的后端直接调 `btrfs subvolume` 接管：

```text
{LXC_PATH}/{name}/                      # 容器主目录（如 /vol1/1000/lxc/homelab）
├── config                              # LXC 配置文件（lxc.rootfs.path = dir:<绝对路径>）
├── rootfs/                             # 可写 Btrfs 子卷（容器真正的根文件系统）
└── .snapshots/
    ├── snap0/                          # 只读快照子卷（btrfs subvolume snapshot -r）
    └── snap1/
```

| 操作 | 底层实现 |
| :--- | :--- |
| **创建容器** | `btrfs subvolume create` 创建 `rootfs` 子卷 + 解压/同步本地模板 |
| **创建快照** | `btrfs subvolume snapshot -r` 生成只读子卷，瞬间完成 |
| **快照回滚** | 删掉当前 `rootfs` 子卷 → 从只读快照重新 `snapshot` 出一个可写 `rootfs`（原快照不丢失，可反复回滚） |
| **克隆容器** | `btrfs subvolume snapshot` 直接生成新容器的可写子卷（CoW 零额外空间占用） |
| **导出备份 / 恢复** | `btrfs send <snap> \| xz` 流式打包 / `xz -dc \| btrfs receive` 流式解包还原 |

### 5. 可选：接入 AI 助手（MCP 工具）
安装本应用后，MCP 服务脚本位于 `/var/apps/lxcmanager/target/mcp/fnlxc_mcp.py`。它直接通过本应用的 Unix Socket（`lxcmanager.sock`）与后端通信，AI 侧不需要碰 `lxc-*` 命令：

```yaml
# 示例：在 MCP 客户端配置中注册
- id: mcp-fnlxc
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: fnlxc
    transport: stdio
    command: /usr/bin/python3
    args:
      - /var/apps/lxcmanager/target/mcp/fnlxc_mcp.py
```

内置 14 个工具：`fnlxc_health`、`fnlxc_storage`、`fnlxc_settings`、`fnlxc_logs`、`lxc_list`、`lxc_info`、`lxc_control`、`lxc_exec`、`lxc_config_get`、`lxc_config_set`、`lxc_snapshot`、`lxc_backup`、`lxc_create`、`lxc_delete`。可通过 `python3 mcp/fnlxc_mcp.py --selftest` 自检。

---

## 🔧 给飞牛开发者的避坑实录

如果你也在给飞牛 fnOS 开发第三方 `.fpk` 应用，下面这 4 个我们用真机踩出来的坑（官方文档里没写），可能会帮你省下好几个通宵：

<details>
<summary><b>点击展开：飞牛 fnOS 第三方 FPK 打包与升级的 4 个隐藏硬性要求</b></summary>
<br />

1. **`desktop_applaunchname` 大小写必须严格是 `<appname>.Application`**
   - 写 `lxcmanager.Application` ✅；写成全大写 `lxcmanager.APPLICATION` ❌。
   - **后果**：写成全大写时，应用中心按驼峰命名匹配桌面入口会拿到 `nil`，随后在 `appenvs.New` 空指针解引用 panic，导致后台 `check` 任务每 30 秒崩一次。而 `check` 是更新、卸载、重启的前置任务，表现出来就是“点什么都报服务异常”。同时 `ui/config` 里的 `.url` 键名也必须与之严格一致。

2. **应用标识（`appname`）一旦留下脏状态，唯一靠谱的解法是换新名字**
   - 实测同样的包内容，`appname = fnlxc` 升级必崩在 `InstallFileToDisk (operation.go:338)`；把 `appname` 改成 `lxcmanager` 后一次通过。
   - 我们逐表对比并清理过 PostgreSQL 的 `appcenter` 库，也清空过 `@appcenter/@appconf/@appdata/@apphome/@apptemp/@appmeta` 全部六类目录，旧名字依然必崩——因为残留标记在应用中心内部存储里。所以遇到老包死活升不上去时，别跟旧 `appname` 死磕，直接换个新标识。

3. **耗时的 `apt-get install` 千万别放在 `install_init`，要放 `install_callback`**
   - 应用中心对 `install_init`（安装前检查钩子）有严格的超时限制，跑 `apt` 一旦超过时限（实测 90 多秒），安装任务会被直接 cancel 并回滚。挪到 `install_callback`（安装后阶段）则没有这个时限，且 `cmd/` 目录下只能保留 9 个标准钩子，多放任何辅助脚本都会触发校验失败。

4. **手动上传 `.fpk` 升级时，飞牛实际走的是「卸载 + 重装」**
   - 手动安装新版 `.fpk` 时，`upgrade_init` / `upgrade_callback` 不保证被调用，应用中心会把 `@appconf` / `@appdata` / `@apphome` 整个重建，应用目录里的配置文件会直接蒸发。
   - **我们的解法**：每次保存设置时，以 `root 0600` 权限原子镜像一份到应用目录之外的 `/var/lib/lxcmanager/fnlxc.cfg`；在 `install_callback` 和后端启动时各做一次兜底，发现配置被清空且镜像通过严格安全校验时，自动无缝恢复。

</details>

<details>
<summary><b>点击展开：项目目录结构与后端 REST API 清单</b></summary>
<br />

### 目录结构

```text
fnos-lxc-manager/
├── build.sh                  # 一键打包 .fpk 安装包脚本
├── manifest                  # 飞牛应用元数据（名称/版本/checksum）
├── ui/
│   ├── index.html            # 单页应用入口（原生零框架依赖）
│   ├── app.js                # 前端交互与持续监控采样逻辑
│   ├── style.css             # 飞牛风格亮/暗双主题样式
│   └── config                # 飞牛桌面窗口路由配置
├── server/
│   ├── fnlxc.py              # Python aiohttp 后端（Unix Domain Socket）
│   ├── host_environment.py   # 宿主包探测、安装记录与镜像模板助手
│   └── fnlxc_server          # 服务启动包装脚本
├── mcp/
│   └── fnlxc_mcp.py          # 零依赖 stdio MCP Server（14 个 AI 工具）
├── templates/
│   └── lxc-local             # 从本地缓存 tar 包创建容器的自定义模板
├── cmd/                      # 飞牛标准 9 钩子（main / install_* / upgrade_* / uninstall_* / config_*）
├── config/                   # 权限声明（run-as: root）与资源声明
├── wizard/                   # 应用中心安装与三档卸载向导
└── tests/
    └── test_runtime.py       # 单元测试（缓存、批量监控、配置镜像恢复、卸载安全）
```

### REST API 速查表

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/lxc/list` | 容器列表（含状态与资源概览） |
| `GET` | `/api/lxc/{name}/info` | 单个容器详细信息 |
| `GET` | `/api/lxc/metrics` | 批量实时监控：一次采样全部运行中/冻结容器 |
| `GET` | `/api/lxc/{name}/metrics` | 单容器实时监控样本（兼容接口） |
| `POST` | `/api/lxc/{name}/{action}` | 容器生命周期控制：`start` / `stop` / `restart` / `freeze` / `unfreeze` / `kill` |
| `DELETE` | `/api/lxc/{name}` | 销毁容器及其子卷 |
| `GET` / `PUT` | `/api/lxc/{name}/config` | 读取 / 在线更新容器 LXC 配置文件 |
| `GET` / `POST` | `/api/lxc/{name}/snapshots` · `/snapshot` | 快照列表 / 创建只读子卷快照 |
| `POST` / `DELETE` | `/api/lxc/{name}/snapshot/{snap}/restore` · `/{snap}` | 回滚到指定快照 / 删除快照 |
| `GET` / `POST` | `/api/lxc/{name}/backups` · `/backup` | 备份列表 / 创建新备份 |
| `POST` / `DELETE` | `/api/lxc/{name}/backup/{file}/restore` · `/{file}` | 恢复备份 / 删除备份文件 |
| `GET` | `/api/lxc/templates` · `/templates/{distro}/versions` | 可用发行版与版本列表 |
| `GET` / `POST` / `DELETE` | `/api/lxc/cache/list` · `/fetch` · `/{distro}/...` | 本地缓存模板管理与下载 |
| `POST` | `/api/lxc/create` · `/create/copy` · `/create/from-snapshot` · `/create/from-backup` | 四种方式创建新容器 |
| `POST` | `/api/lxc/{name}/terminal` | WebSocket 交互式终端升级接口 |
| `GET` | `/api/system/lxc-version[?refresh=1]` | 检查宿主机 LXC 相关包已装版本与候选更新 |
| `POST` / `GET` | `/api/system/lxc-upgrade` · `/lxc-upgrade/progress` | 触发后台升级宿主 LXC 包 / 获取实时输出进度 |
| `GET` / `PUT` | `/api/settings` | 读取 / 保存应用设置（自动同步安全镜像） |

</details>

---

## 🤝 致谢与开源协议

- 本项目 fork 自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)，感谢原作者 `mg6630` 开拓了飞牛 OS 上的 LXC 图形化管理方案。
- 本项目的 Btrfs 存储架构重构、OVS 网络适配、PVE 风格创建流程、持续监控、宿主在线升级、UI 重绘与应用中心兼容修复由社区与 AI 协同完成。
- 遵循 [**MIT License**](./LICENSE) 开源协议，欢迎自由 Fork、提 Issue、交 PR，或者拿去改造成你心目中更完美的飞牛容器管理工具！

---

<div align="center">

### 🌟 觉得好用的话，别忘了回顶部点个 Star 呀！

**[⬆️ 回到顶部](#lxc-manager-for-fnos)** · **[📦 下载最新安装包 (Releases)](https://github.com/llleeeqi/fnos-lxc-manager/releases)** · **[💬 提交问题或建议 (Issues)](https://github.com/llleeeqi/fnos-lxc-manager/issues)**

</div>
