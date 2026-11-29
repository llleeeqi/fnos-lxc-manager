<div align="center">

<img src="./ICON_256.PNG" width="88" alt="LXC Manager" />

# LXC Manager

飞牛 fnOS 上的 LXC 系统容器管理面板。**不需要 ZFS**，直接用飞牛默认的 Btrfs 存储卷。

[![Release](https://img.shields.io/badge/version-v2.6.4-0969da?style=flat-square)](https://github.com/llleeeqi/fnos-lxc-manager/releases)
[![Platform](https://img.shields.io/badge/fnOS-x86__64-2da44e?style=flat-square)](https://github.com/llleeeqi/fnos-lxc-manager)
[![License](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/llleeeqi/fnos-lxc-manager?style=flat-square&logo=github)](https://github.com/llleeeqi/fnos-lxc-manager/stargazers)

</div>

> 本项目修改自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)。原版强依赖 ZFS、OVS 桥接不通、在应用中心升级会报错，所以重写了存储和网络部分，顺手按飞牛自带应用的风格重画了 UI。  
> **如果刚好帮到你，右上角点个 ⭐ Star 支持一下！也希望能抛砖引玉，给各位大佬提供点灵感。**

## 界面

<table>
  <tr>
    <td><img src="./docs/images/dashboard.png" alt="概览" /></td>
    <td><img src="./docs/images/monitor.png" alt="监控" /></td>
  </tr>
  <tr>
    <td><img src="./docs/images/storage-wizard.png" alt="选择存储卷" /></td>
    <td><img src="./docs/images/install-fpk.png" alt="手动安装" /></td>
  </tr>
</table>

## 主要改动与功能

- **不用 ZFS，直接用 Btrfs**：容器作为 Btrfs 子卷存放，支持快照、回滚、克隆、备份（`.zfs.xz`）；非 Btrfs 目录也能跑基础容器功能。
- **桥接网络能正常上网**：把原版在飞牛 OVS 网桥上不通的 `macvlan` 改成了 `veth` + OVS 自动挂端口，容器直接从主路由拿局域网 IP / IPv6；也支持 `lxcbr0` NAT。
- **创建选项对齐 PVE**：支持限制 CPU / 内存 / Swap，设静态 IPv4/v6、固定 MAC、VLAN、MTU、DNS、Root 密码、SSH 公钥、环境变量，支持无特权容器。
- **国内源 + Web 终端**：内置清华 TUNA 模板源（先下载到本地再建容器）；自带网页终端（兼容 Alpine 的 `ash`）。
- **实时监控 + 在线升级 LXC**：开启监控后每秒采样所有运行中容器（保留 5 分钟曲线，切页面不断）；概览页可以直接检查并调用 `apt` 升级宿主机的 `lxc / lxcfs`。
- **应用中心兼容**：修掉了导致飞牛应用中心“服务异常”的几个打包坑；手动上传新版 `.fpk` 覆盖升级时自动从 `/var/lib/lxcmanager` 找回原有配置，不会每次重填。

## 安装

1. 去 [**Releases**](https://github.com/llleeeqi/fnos-lxc-manager/releases) 下载 `lxcmanager-x86-<版本>.fpk`（或者克隆仓库自己跑 `bash build.sh` 打包，产物在 `dist/`）。
2. 飞牛桌面 → **应用中心** → 左下角 **手动安装**，上传 `.fpk` 安装。首次安装只会补装缺少的 `lxc`、`lxcfs`、`python3-aiohttp`（`--no-install-recommends`，不装推荐包）；安装前先用 `apt-get -s` 模拟，**只要会移除任何现有系统包就整体取消**并在提示里列出包名。应用以 root 运行（`config/privilege`），不创建系统账号、不写 sudoers；装上 `lxc` 后 Debian 默认启用的 `lxc-net`（`lxcbr0` NAT 网桥）保持原样。
3. 打开应用，选一下存放容器的 Btrfs 存储卷（如 `/vol1`），去「镜像模板」下个系统模板就能创建容器了。

## 文档目录

细节不堆在首页了，按需看：

- [与原版 fnos-lxc 的差异 & 飞牛 FPK 打包避坑记录](./docs/与原版的差异.md)（存储替换细节、OVS 网桥原理、应用中心升级崩溃原因）
- [后端 REST API 清单](./API_DESIGN.md)
- [功能实现计划](./PLAN.md)
- [MCP 工具脚本 (`mcp/fnlxc_mcp.py`)](./mcp/fnlxc_mcp.py)（可选，给 Claude / DeepSeek 等 AI 助手通过 Unix Socket 调容器用的，14 个工具，支持 `--selftest`）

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
├── mcp/fnlxc_mcp.py          # 可选 MCP Server
└── tests/test_runtime.py     # 单元测试
```

## 致谢与协议

Fork 自 [mg6630/fnos-lxc](https://github.com/mg6630/fnos-lxc)，感谢原作者搭起的项目骨架。遵循 [MIT License](./LICENSE)。
