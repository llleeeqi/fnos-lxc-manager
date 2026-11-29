"""Install/uninstall helpers. Run as root only from the fnOS lifecycle hooks."""

import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tempfile


# 只装运行必需的包。lxc-templates 只含旧式发行版脚本（本应用用 liblxc-common 自带的
# lxc-download / lxc-local），且它推荐的 busybox-static 会让 APT 移除系统的 busybox。
REQUESTED = ("lxc", "lxcfs", "python3-aiohttp")
# 不装推荐包：避免拉入 debootstrap/mmdebstrap/binutils 等用不到的工具，也避免连带升级系统包。
APT_INSTALL_OPTIONS = ("--no-install-recommends", "--no-upgrade")
PACKAGE = re.compile(r"[a-z0-9][a-z0-9+.-]*(?::[a-z0-9-]+)?\Z")
CONTAINER = re.compile(r"[A-Za-z0-9][-A-Za-z0-9_.]*\Z")
SYSTEM_TEMPLATE = Path("/usr/share/lxc/templates/lxc-download")
LEDGER_NAME = "host-packages.json"
DEFAULT_LXC_PATH = Path("/vol1/1000/lxc")
APP_PATH = Path("/var/apps/lxcmanager")

# fnOS 的手动 fpk 升级实际执行“卸载 + 安装”，会重建 @appconf/@appdata/@apphome，
# 所以后端把设置镜像到应用目录之外；只在配置缺失时用它恢复，绝不覆盖已有配置。
SETTINGS_MIRROR = Path("/var/lib/lxcmanager/fnlxc.cfg")
LEDGER_PATH = SETTINGS_MIRROR.parent / LEDGER_NAME
# 必须与 fnlxc.DEFAULT_SETTINGS 的键一致（tests/test_runtime.py 校验）
SETTINGS_KEYS = frozenset((
    "default_path", "zfs_pool", "default_interface", "backup_path", "backup_keep",
    "backup_compression", "backup_threads", "backup_use_snapshot", "backup_max_per_container",
    "lxc_path", "lxc_mirror", "stop_timeout", "network_type", "cache_dir",
))
SETTINGS_PATH_KEYS = frozenset(("default_path", "lxc_path", "backup_path", "cache_dir"))
SETTINGS_MIRROR_MAX_BYTES = 64 * 1024
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def run(*args, timeout=20):
    env = {**os.environ, "LC_ALL": "C", "DEBIAN_FRONTEND": "noninteractive"}
    result = subprocess.run(args, env=env, text=True, encoding="utf-8", errors="replace",
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode != 0:
        raise RuntimeError(f"{args[0]} 失败：{result.stderr.strip() or result.stdout.strip()}")
    return result.stdout


def package_db():
    rows = run("dpkg-query", "-W", "-f=${binary:Package}\t${db:Status-Status}\t${Version}\n")
    return {name: (status, version) for name, status, version in (line.split("\t") for line in rows.splitlines())}


def plan_actions(plan, verbs):
    rows = (line.split() for line in plan.splitlines())
    return {fields[1] for fields in rows
            if len(fields) >= 2 and fields[0] in verbs and PACKAGE.fullmatch(fields[1])}


def plan_upgrades(plan):
    """`Inst name [旧版本] (新版本 …)` 表示升级已安装的包；新装的包没有方括号。"""
    rows = (line.split() for line in plan.splitlines())
    return {fields[1] for fields in rows
            if len(fields) >= 3 and fields[0] == "Inst" and fields[2].startswith("[")
            and PACKAGE.fullmatch(fields[1])}


def manual_packages():
    return set(run("apt-mark", "showmanual").split())


def matches_package(name, packages):
    return name in packages or name.split(":", 1)[0] in packages


def package_names(names, resources):
    """APT may omit a native-architecture suffix that dpkg includes."""
    canonical = set()
    for name in names:
        if name in resources:
            canonical.add(name)
        else:
            candidates = [key for key in resources
                          if key.split(":", 1)[0] == name.split(":", 1)[0]
                          and (":" not in name or ":" not in key)]
            canonical.add(candidates[0] if len(candidates) == 1 else name)
    return canonical


def ledger_location(conf):
    """包归属账本放在应用目录之外（与设置镜像同目录），否则手动 fpk 升级（卸载 + 安装）重建
    @appconf 时会丢掉“哪些包是本应用装的”，卸载时就无法清理。旧版本写在 @appconf 的账本迁移过来。"""
    legacy = conf / LEDGER_NAME
    if not os.path.lexists(LEDGER_PATH) and legacy.is_file():
        try:
            write_ledger(LEDGER_PATH, read_ledger(legacy))
        except (OSError, RuntimeError, ValueError):
            pass
    return LEDGER_PATH


def write_ledger(path, owned):
    if path.parent == LEDGER_PATH.parent:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(path.parent, 0o700)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, encoding="utf-8", delete=False) as f:
        json.dump({"version": 1, "packages": owned}, f)
        temp = Path(f.name)
    try:
        # A previously recorded install is the authority even if the hook is rerun.
        os.link(temp, path)
    except FileExistsError:
        pass
    finally:
        temp.unlink()


def install_packages(ledger):
    before = package_db()
    missing = [name for name in REQUESTED if before.get(name, ("", ""))[0] != "installed"]
    if not missing:
        write_ledger(ledger, {})
        return
    try:
        run("apt-get", "-qq", "update", timeout=90)
    except (RuntimeError, subprocess.TimeoutExpired) as exc:
        print(f"无法刷新 APT 索引，将尝试使用现有索引：{exc}", file=sys.stderr)
    options = (*APT_INSTALL_OPTIONS, "install", *missing)
    plan = run("apt-get", "-s", *options, timeout=45)
    removals = plan_actions(plan, {"Remv", "Purg"})
    if removals:
        raise RuntimeError("安装 LXC 会移除现有系统包（" + "、".join(sorted(removals)) + "），已取消，系统未做任何改动。")
    upgrades = plan_upgrades(plan)
    if upgrades:
        print("安装 LXC 依赖需要升级以下已有系统包：" + "、".join(sorted(upgrades)), file=sys.stderr)
    planned = plan_actions(plan, {"Inst"})
    run("apt-get", "-y", *options, timeout=180)
    after = package_db()
    manual = manual_packages()
    planned = package_names(planned, after)
    owned = {name: {"package_version": version, "manual": matches_package(name, manual)}
             for name, (status, version) in after.items()
             if status == "installed" and name not in before and name in planned}
    write_ledger(ledger, owned)


def read_ledger(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
                raise ValueError("invalid permissions")
            ledger = json.load(f)
        if ledger["version"] != 1 or not isinstance(ledger["packages"], dict):
            raise ValueError("invalid ledger")
        for name, record in ledger["packages"].items():
            if (not PACKAGE.fullmatch(name) or not isinstance(record["package_version"], str)
                    or not isinstance(record["manual"], bool)):
                raise ValueError("invalid record")
        return ledger["packages"]
    except (OSError, TypeError, ValueError, KeyError):
        raise RuntimeError("没有可验证的系统包安装记录。请选择仅卸载管理器，已有 LXC 环境会保留。") from None


def check_config_files(package, protected_paths):
    config = run("dpkg-query", "-W", "-f=${Conffiles}", package)
    for line in config.splitlines():
        match = re.search(r"^\s+(.+?)\s+([0-9a-f]{32})(?:\s|$)", line)
        if not match:
            continue
        path, shipped_hash = match.groups()
        source = Path(path)
        try:
            digest = hashlib.md5(source.read_bytes(), usedforsecurity=False).hexdigest()
        except OSError:
            digest = None
        if digest != shipped_hash or source.is_symlink():
            raise RuntimeError(f"{package} 的系统配置已被修改：{path}。请选择仅卸载管理器。")
    modified = run("dpkg", "--verify", "--", package).strip()
    if modified:
        detail = modified.splitlines()[0]
        raise RuntimeError(f"{package} 的文件已被修改或移除：{detail}。请选择仅卸载管理器。")
    # A configured storage directory may sit inside a path owned by an APT package;
    # normal uninstallation must never remove a packaged file from that directory.
    for filename in run("dpkg-query", "-L", package).splitlines():
        item = Path(filename)
        if not item.is_absolute() or item.is_dir() and not item.is_symlink():
            continue
        if any(item.resolve().is_relative_to(storage) for storage in protected_paths):
            raise RuntimeError(f"{package} 的文件位于保留的数据目录：{item}。请选择仅卸载管理器。")


def removable_packages(ledger, protected_paths):
    owned = read_ledger(ledger)
    db = package_db()
    manual = manual_packages()
    present = set()
    for name, record in owned.items():
        status, version = db.get(name, ("", ""))
        if status in ("", "not-installed"):
            continue
        if status not in ("installed", "config-files") or version != record["package_version"]:
            raise RuntimeError(f"系统包 {name} 已变更，无法安全自动清理。请选择仅卸载管理器。")
        if not record["manual"] and matches_package(name, manual):
            raise RuntimeError(f"系统包 {name} 已被标为手动安装。请选择仅卸载管理器。")
        check_config_files(name, protected_paths)
        present.add(name)
    if present:
        plan = run("apt-get", "-s", "-o", "APT::Get::AutomaticRemove=false", "purge", "--", *sorted(present))
        removals = package_names(plan_actions(plan, {"Remv", "Purg"}), db)
        if removals != present or plan_actions(plan, {"Inst"}):
            raise RuntimeError("APT 需要改动本应用安装记录之外的包。请选择仅卸载管理器。")
    return sorted(present)


def settings_paths():
    conf = Path(os.environ.get("TRIM_PKGETC") or APP_PATH / "etc")
    target = Path(os.environ.get("TRIM_APPDEST") or APP_PATH / "target")
    values = {"lxc_path": DEFAULT_LXC_PATH, "backup_path": DEFAULT_LXC_PATH / "bak",
              "cache_dir": DEFAULT_LXC_PATH / "template"}
    for path in (conf / "fnlxc.cfg", target / "config" / "fnlxc.cfg"):
        if path.is_file():
            for line in path.read_text(encoding="utf-8").splitlines():
                field, _, value = line.partition("=")
                if field.strip() in values and value.strip():
                    values[field.strip()] = Path(value.strip()).resolve()
            break
    return conf, values


def container_inventory(managed_root):
    configured = run("lxc-config", "lxc.lxcpath").strip().split(":")
    roots = {Path(p).resolve() for p in configured if p.startswith("/")}
    roots.add(managed_root.resolve())
    containers = {}
    for root in sorted(roots):
        if not root.is_dir():
            continue
        names = set(run("lxc-ls", "-P", str(root), "--line").split())
        active = set(run("lxc-ls", "-P", str(root), "--active", "--line").split())
        for name in sorted(names | active):
            if not CONTAINER.fullmatch(name):
                raise RuntimeError(f"无法安全识别 LXC 容器名：{name}")
            directory = (root / name).resolve()
            if directory not in containers or name in active:
                containers[directory] = (root, name, name in active)
    return containers


def stop_containers(containers):
    def stop_one(row):
        root, name, _ = row
        run("lxc-stop", "-P", str(root), "-n", name, "--nokill", "-t", "10", timeout=15)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(stop_one, containers))


def active_lxc_process():
    # Catch standard LXC runtime processes even when a custom -P path hid a container
    # from the inventory (e.g. a separate manual installation).
    for path in Path("/proc").glob("[0-9]*/cgroup"):
        try:
            groups = path.read_text()
        except OSError:
            continue
        if re.search(r"/lxc\.(?:payload|monitor)[./]", groups):
            return True
    return False


def unregister_containers(managed_root, default_root=Path("/var/lib/lxc")):
    """删除后端在 /var/lib/lxc 下为本应用容器建的符号链接（只删指向 managed_root 内的链接）。

    容器数据本身不动；其他链接、普通文件/目录一律保留。返回删除的名称列表。"""
    removed = []
    if not default_root.is_dir() or default_root.is_symlink():
        return removed
    managed_root = managed_root.resolve()
    for entry in sorted(default_root.iterdir()):
        if not entry.is_symlink():
            continue
        target = Path(os.readlink(entry))
        if not target.is_absolute():
            target = default_root / target
        target = Path(posixpath.normpath(str(target)))
        if target != managed_root and target.is_relative_to(managed_root):
            entry.unlink()
            removed.append(entry.name)
    return removed


def uninstall(mode, conf, storage):
    if mode == "keep_running":
        return
    if mode not in ("stop_managed", "remove_environment"):
        raise RuntimeError("无法识别卸载选项。")
    managed_root = storage["lxc_path"].resolve()
    remove = mode == "remove_environment"
    _uninstall(remove, managed_root, conf, storage)
    if remove:
        # 放在最后：前面任何一步失败（会中止卸载）都不会先拆掉容器登记
        removed = unregister_containers(managed_root)
        if removed:
            print("已移除 /var/lib/lxc 下本应用登记的容器链接：" + "、".join(removed))


def _uninstall(remove, managed_root, conf, storage):
    packages = removable_packages(ledger_location(conf), storage.values()) if remove else []
    if not shutil.which("lxc-ls"):
        if packages:
            raise RuntimeError("无法检查容器状态；请选择仅卸载管理器。")
        return
    inventory = container_inventory(managed_root)
    managed = {d: row for d, row in inventory.items() if d.is_relative_to(managed_root)}
    if packages and inventory.keys() - managed.keys():
        raise RuntimeError("发现不在本应用存储目录中的 LXC 容器；请选择仅卸载管理器。")
    stop_containers(row for row in managed.values() if row[2])
    if packages:
        if any(row[2] for row in container_inventory(managed_root).values()) or active_lxc_process():
            raise RuntimeError("宿主仍有 LXC 进程在运行；请选择仅卸载管理器。")
        # Recheck just before the destructive step, after any graceful shutdown.
        packages = removable_packages(ledger_location(conf), storage.values())
        if packages:
            # Unlike apt-get, dpkg cannot expand this exact list to remove
            # additional packages if dependencies change after the simulation.
            run("dpkg", "--purge", "--", *packages, timeout=120)
            print("已清理本应用安装的 LXC 及依赖包。")


def private_mirror_template(target):
    if not SYSTEM_TEMPLATE.is_file():
        return
    content = SYSTEM_TEMPLATE.read_text(encoding="utf-8")
    replacements = (
        ('"https://${DOWNLOAD_SERVER}/$1"', '"https://${DOWNLOAD_SERVER}$1"'),
        ('DOWNLOAD_INDEX_PATH="/meta/1.0/index-${DOWNLOAD_MODE}"', 'DOWNLOAD_INDEX_PATH="/lxc-images/meta/1.0/index-${DOWNLOAD_MODE}"'),
        ('DOWNLOAD_URL="${f6}"', 'DOWNLOAD_URL="/lxc-images${f6}"'),
    )
    for old, new in replacements:
        content = content.replace(old, new, 1)
    destination = target / "templates" / "lxc-download-mirror"
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=destination.parent, encoding="utf-8", delete=False) as f:
        f.write(content)
        temp = Path(f.name)
    try:
        temp.chmod(0o755)
        os.replace(temp, destination)
    finally:
        temp.unlink(missing_ok=True)


def mirror_stat_ok(info):
    """镜像必须是 root 拥有的普通文件，且没有任何 group/other 权限位。"""
    return stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077


def parse_settings_lines(text):
    """严格解析镜像内容为 [(key, value), ...]；任何一行不合格就整份拒绝（ValueError）。"""
    if text.endswith("\n"):
        text = text[:-1]
    if not text:
        raise ValueError("内容为空")
    rows, seen = [], set()
    for number, line in enumerate(text.split("\n"), 1):
        key, sep, value = line.partition("=")
        if not sep:
            raise ValueError(f"第 {number} 行不是 key=value")
        if key not in SETTINGS_KEYS:
            raise ValueError(f"第 {number} 行键不在白名单内：{key[:40]!r}")
        if key in seen:
            raise ValueError(f"键 {key} 重复")
        if _CONTROL_CHARS.search(value):
            raise ValueError(f"键 {key} 的值含控制字符")
        if key in SETTINGS_PATH_KEYS and (not value.startswith("/") or posixpath.normpath(value) != value):
            raise ValueError(f"键 {key} 不是规范的绝对路径")
        seen.add(key)
        rows.append((key, value))
    return rows


def render_settings(settings):
    """按白名单过滤设置并渲染为镜像文本；过滤后仍不合格则抛 ValueError。"""
    text = "".join(f"{key}={value}\n" for key, value in
                   ((k, str(v)) for k, v in dict(settings).items() if k in SETTINGS_KEYS))
    parse_settings_lines(text)
    return text


def read_settings_mirror(path=SETTINGS_MIRROR):
    """返回 (rows, error)。镜像不存在时为 (None, None)；不合格时 rows 为 None 并给出原因。"""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return None, None
    except OSError as exc:
        return None, f"无法打开（{exc}）"
    with os.fdopen(fd, "rb") as f:
        if not mirror_stat_ok(os.fstat(f.fileno())):
            return None, "不是 root 所有的普通文件，或权限包含 group/other 位"
        data = f.read(SETTINGS_MIRROR_MAX_BYTES + 1)
    if len(data) > SETTINGS_MIRROR_MAX_BYTES:
        return None, "文件过大"
    try:
        return parse_settings_lines(data.decode("utf-8")), None
    except (UnicodeDecodeError, ValueError) as exc:
        return None, str(exc)


def write_settings_mirror(settings, path=SETTINGS_MIRROR):
    """以 0600 原子写入镜像（目录 0700，临时文件 + os.replace）。调用方需是 root。"""
    text = render_settings(settings)
    path = Path(path)
    directory = path.parent
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = os.lstat(directory)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or (
            hasattr(os, "geteuid") and info.st_uid != os.geteuid()):
        raise RuntimeError(f"镜像目录 {directory} 不是本进程所有的普通目录")
    os.chmod(directory, 0o700)
    fd, temp = tempfile.mkstemp(dir=directory, prefix=".fnlxc.cfg.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(temp, 0o600)
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def remove_settings_mirror(path=SETTINGS_MIRROR):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def restore_settings(settings_file, mirror=SETTINGS_MIRROR):
    """配置缺失时从镜像恢复。返回 (restored, message)；已有配置时什么都不做。"""
    settings_file = Path(settings_file)
    if os.path.lexists(settings_file):
        return False, None
    rows, error = read_settings_mirror(mirror)
    if error:
        return False, f"设置镜像 {mirror} 已整份忽略：{error}"
    if rows is None:
        return False, None
    text = "".join(f"{key}={value}\n" for key, value in rows)
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    # O_EXCL：哪怕检查之后有人刚创建了配置，也绝不覆盖
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(settings_file, flags, 0o600)
    except FileExistsError:
        return False, None
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
    except BaseException:
        settings_file.unlink(missing_ok=True)
        raise
    return True, f"已从 {mirror} 恢复设置到 {settings_file}"


if __name__ == "__main__":
    try:
        conf, storage = settings_paths()
        if sys.argv[1] == "install":
            install_packages(ledger_location(conf))
            private_mirror_template(Path(os.environ["TRIM_APPDEST"]))
        elif sys.argv[1] == "template":
            private_mirror_template(Path(os.environ["TRIM_APPDEST"]))
        elif sys.argv[1] == "restore-settings":
            restored, message = restore_settings(conf / "fnlxc.cfg")
            if message:
                print(message, file=sys.stderr)
        elif sys.argv[1] == "uninstall":
            uninstall(os.environ.get("wizard_uninstall_mode") or "keep_running", conf, storage)
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
