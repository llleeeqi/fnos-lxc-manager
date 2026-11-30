<div align="center">

<img src="./ICON_256.PNG" width="88" alt="LXC Manager" />

# LXC Manager

飞牛 fnOS 上的 LXC 系统容器管理面板。**不需要 ZFS**，直接用飞牛默认的 Btrfs 存储卷。

[![Release](https://img.shields.io/github/v/release/llleeeqi/fnos-lxc-manager?style=flat-square&color=0969da)](https://github.com/llleeeqi/fnos-lxc-manager/releases)
[![Platform](https://img.shields.io/badge/fnOS-x86__64-2da44e?style=flat-square)](https://github.com/llleeeqi/fnos-lxc-manager)
[![Run as](https://img.shields.io/badge/run--as-root-d1242f?style=flat-square)](#为什么没有上架飞牛应用中心)
[![App Center](https://img.shields.io/badge/应用中心-未上架（手动安装）-bf8700?style=flat-square)](#为什么没有上架飞牛应用中心)
[![License](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/llleeeqi/fnos-lxc-manager?style=flat-square&logo=github)](https://github.com/llleeeqi/fnos-lxc-manager/stargazers)

</div>

> [!IMPORTANT]
> **本项目没有、也无法提交飞牛应用中心 —— 不是做得不够好，而是因为它需要 root。**
>
> 飞牛应用上架规则第 1 条「root 权限应用无法上架」把所有需要 root 的系统级工具一刀切地挡在门外，`run-as: root` 只留给官方合作的企业开发者。上架规则的其余 6 条，本项目全部做到了，只差 root 这一条。
>
> 只能通过 GitHub Releases 下载 `.fpk`，在应用中心「手动安装」。详见下文 [为什么没有上架飞牛应用中心](#为什么没有上架飞牛应用中心)。

> [!CAUTION]
> **本应用以 root 权限运行，而且 LXC 本身就能用来提权。**
>
> 我已经在自己的 NAS 上逐版验证过安装、升级、卸载和各项功能，也做了能做的安全加固（只允许管理员使用、后端接口只允许 root 连接、路径与配置校验等）。但这改变不了 LXC 的本质：**特权容器里的 root 基本等同于宿主机的 root**，能进入容器（网页终端、执行命令、修改容器配置）的人，就有可能拿到整台 NAS 的控制权。
>
> 请只在自己信任的环境里使用，只让信任的管理员操作，能用无特权容器就别用特权容器。

> 本项目修改自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)。原版强依赖 ZFS、OVS 桥接不通、在应用中心升级会报错，所以重写了存储和网络部分，顺手按飞牛自带应用的风格重画了 UI。  
> **如果刚好帮到你，右上角点个 ⭐ Star 支持一下！也希望能抛砖引玉，给各位大佬提供点灵感。**

## 为什么没有上架飞牛应用中心

- **LXC 管理离不开 root**：创建和启动系统容器、给容器接宿主网桥、创建/删除 btrfs 子卷与快照、`btrfs send/receive` 备份恢复、安装与升级 `lxc` 软件包，都需要 root。改成普通应用用户（`run-as: package`）运行，连 `lxc` 都装不上，核心功能就没有了。
- **LXC 本身并不难，和 Docker 是同一类东西**：都是基于 Linux 命名空间和 cgroup 的容器，Docker 跑应用，LXC 跑完整的系统。飞牛已经官方集成了 Docker，LXC 在技术上没有更高的门槛，希望官方能跟进：要么官方提供 LXC 管理，要么给这类需要 root 的系统应用开放审核通道（例如逐项声明所需特权、提交源码审计、限定仅管理员可用），而不是一刀切。
- **在官方跟进之前，请自己把关**：网上能找到的第三方 LXC / 系统类 `.fpk` 几乎都以 root 运行，装上就等于把整台 NAS 交给它。安装前请确认来源、尽量看一眼源码，并核对发布页给出的 MD5；来历不明的包不要装。本项目每个 Release 都附 MD5，代码全部公开可查。

其余上架规则都按要求做到了：

| 规则 | 现状 |
| --- | --- |
| 走统一网关、不监听公网端口 | ✅ 只通过飞牛统一网关的 Unix socket 访问，不监听任何 TCP 端口 |
| platform 与真机自测 | ✅ `x86`，每个版本都在真实 fnOS 设备上安装、升级、卸载验证过 |
| 文件读写校验路径安全 | ✅ 文件名严格校验 + `realpath` 边界检查 + 拒绝符号链接；自定义路径限定在存储空间内已存在的文件夹；配置编辑禁止 `lxc.hook.*` 与宿主系统路径挂载（见下文「安全模型」） |
| 付费内容声明 | ✅ 无付费内容 |
| 版本号三段式 | ✅ 例如 `2.7.5` |
| 名称不以「飞牛」开头 | ✅ `LXC 容器管理` |
| **root 权限应用无法上架** | ❌ **LXC 管理必须 root，做不到** |

本项目始终开源（MIT），无论将来能否上架都不会改变；目前只能通过 GitHub Releases 发布。

## 界面

<table>
  <tr>
    <td><img src="./docs/images/dashboard.png" alt="概览" /><br /><sub>概览：运行状态与 LXC 服务</sub></td>
    <td><img src="./docs/images/monitor.png" alt="信息监控" /><br /><sub>信息监控：全部运行中容器持续采样，保留 5 分钟</sub></td>
  </tr>
  <tr>
    <td><img src="./docs/images/containers.png" alt="容器列表" /><br /><sub>容器列表</sub></td>
    <td><img src="./docs/images/detail.png" alt="容器详情" /><br /><sub>容器详情：信息概览 / 监控 / 快照 / 备份 / 设置</sub></td>
  </tr>
  <tr>
    <td><img src="./docs/images/settings.png" alt="设置" /><br /><sub>设置：备份与模板路径可放到其他存储空间</sub></td>
    <td><img src="./docs/images/install-fpk.png" alt="手动安装" /><br /><sub>应用中心 → 手动安装</sub></td>
  </tr>
</table>

<sub>截图中的 IP、IPv6、MAC 地址已替换为示例值。</sub>

## 主要改动与功能

- **不用 ZFS，直接用 Btrfs**：容器作为 Btrfs 子卷存放，支持快照、回滚、克隆、备份（`.zfs.xz`）；非 Btrfs 目录也能跑基础容器功能。
- **桥接网络能正常上网**：把原版在飞牛 OVS 网桥上不通的 `macvlan` 改成了 `veth` + OVS 自动挂端口，容器直接从主路由拿局域网 IP / IPv6；也支持 `lxcbr0` NAT。
- **创建选项对齐 PVE**：支持限制 CPU / 内存 / Swap，设静态 IPv4/v6、固定 MAC、VLAN、MTU、DNS、Root 密码、SSH 公钥、环境变量，支持无特权容器。
- **国内源 + Web 终端**：内置清华 TUNA 模板源（先下载到本地再建容器）；自带网页终端（兼容 Alpine 的 `ash`）。
- **实时监控 + 在线升级 LXC**：开启监控后每秒采样所有运行中容器（保留 5 分钟曲线，切页面不断）；概览页可以直接检查并调用 `apt` 升级宿主机的 `lxc / lxcfs`。
- **备份与恢复更可靠**：恢复先在临时目录完成，成功后才替换原容器，失败自动放回；恢复进度和失败原因直接显示在容器卡片上。备份可以放到机械盘等其他存储空间，改路径时可一键迁移旧备份。
- **应用中心兼容**：修掉了导致飞牛应用中心“服务异常”的几个打包坑；手动上传新版 `.fpk` 覆盖升级时自动从 `/var/lib/lxcmanager` 找回原有配置，不会每次重填；卸载时可选择连同本应用装的 LXC 包一起干净移除。

## 安装

1. 去 [**Releases**](https://github.com/llleeeqi/fnos-lxc-manager/releases) 下载 `lxcmanager-x86-<版本>.fpk`（或者克隆仓库自己跑 `bash build.sh` 打包，产物在 `dist/`）。
2. 飞牛桌面 → **应用中心** → 左下角 **手动安装**，上传 `.fpk` 安装。首次安装只会补装缺少的 `lxc`、`lxcfs`、`python3-aiohttp`（`--no-install-recommends`，不装推荐包）；安装前先用 `apt-get -s` 模拟，**只要会移除任何现有系统包就整体取消**并在提示里列出包名。应用以 root 运行（`config/privilege`），不创建系统账号、不写 sudoers；装上 `lxc` 后 Debian 默认启用的 `lxc-net`（`lxcbr0` NAT 网桥）保持原样。
3. 打开应用，选一下存放容器的 Btrfs 存储卷（如 `/vol1`），去「镜像模板」下个系统模板就能创建容器了。

## 备份路径与本地模板路径

- 默认是 `<LXC 容器路径>/bak` 与 `<LXC 容器路径>/template`，由应用自动创建。
- 自定义路径填文件夹的**原始路径**（存储空间 N 对应 `/volN`，个人文件夹在 `/volN/1000` 下），必须**已存在、可写**，并且位于某个存储空间的文件夹内：不能是 `/volN` 根目录，不能在 `/volN/@app*`、`/var/apps` 或某个容器目录里。不满足时保存会被拒绝并说明原因；应用不会创建、也不会改动自定义文件夹的属主和 ACL。
- 修改备份路径时可选择把旧备份迁移过去；迁移过程中若后端重启，设置页会提示「上次备份迁移未完成」，可继续迁移或忽略。

## 安全模型

- **以 root 运行**：btrfs 子卷/快照、`lxc-*`、`xz`、OVS 端口、`apt` 升级 LXC 都需要 root，服务账号给不了真正的隔离。
- **socket 仅 root 可连**：后端 Unix socket 权限为 `0660 root:root`，只有 root 与以 root 运行的飞牛统一网关能连接，普通本地用户无法直连这个 root API。
- **仅管理员可用**：网关转发的请求带 `X-Trim-Isadmin`，非管理员访问任何 `/api/*`（含网页终端）都返回 403；终端会话在建连时绑定网关 UID 并记入日志。
- **输入校验**：容器/快照/备份/模板名严格校验，文件读写删除前 `realpath` 确认仍在对应目录内并拒绝符号链接；容器配置编辑禁止 `lxc.hook.*`、`lxc.mount.fstab`、挂载 `/volN/` 以外的宿主路径、把 rootfs 移出容器目录、`lxc.include` 引用 `/usr/share/lxc/config/` 以外的文件；镜像源只接受 http/https。

## 文档目录

细节不堆在首页了，按需看：

- [与原版 fnos-lxc 的差异 & 飞牛 FPK 打包避坑记录](./docs/与原版的差异.md)（存储替换细节、OVS 网桥原理、应用中心升级崩溃原因）
- [后端 REST API 清单](./API_DESIGN.md)
- [功能实现计划](./PLAN.md)

## 目录结构

```text
fnos-lxc-manager/
├── build.sh                  # 打包 .fpk 脚本
├── manifest                  # 飞牛应用包信息
├── ui/                       # 前端页面（原生 HTML/CSS/JS，亮暗双主题）
├── server/
│   ├── fnlxc.py              # Python aiohttp 后端（Unix Socket）
│   └── host_environment.py   # 宿主 LXC 包管理与模板源脚本生成
├── cmd/                      # 飞牛应用生命周期钩子（install / upgrade / uninstall / main）
├── config/                   # 权限与资源声明
├── wizard/                   # 安装与三档卸载向导
├── templates/lxc-local       # 本地缓存建容器脚本
└── tests/test_runtime.py     # 单元测试
```

## 致谢与协议

Fork 自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)，感谢原作者搭起的项目骨架。遵循 [MIT License](./LICENSE)。
