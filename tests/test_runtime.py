import asyncio
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch

from server import host_environment as host

# The HTTP parser and cache can be exercised on Windows without the Linux
# terminal modules. Tests never call the PTY/terminal code.
stubs = {name: ModuleType(name) for name in ("fcntl", "pty", "termios")} if os.name == "nt" else {}
with tempfile.TemporaryDirectory() as t, patch.dict(os.environ, {"TRIM_PKGETC": t, "TRIM_PKGVAR": t}):
    with patch.dict(sys.modules, stubs):
        from server import fnlxc
    for handler in fnlxc.logger.handlers[:]:
        if getattr(handler, "baseFilename", None):
            handler.close()
            fnlxc.logger.removeHandler(handler)


class PerformanceTests(unittest.TestCase):
    def test_disk_scan_returns_without_waiting_and_deduplicates(self):
        entered = threading.Event()
        finish = threading.Event()

        def scan(*args, **kwargs):
            entered.set()
            if not finish.wait(3):
                raise AssertionError("test did not release disk scan")
            return subprocess.CompletedProcess(args, 0, "123456 /fixture\n", "")

        with tempfile.TemporaryDirectory() as folder, patch.object(fnlxc.subprocess, "run", side_effect=scan) as du:
            try:
                self.assertEqual(fnlxc.cached_disk_usage(folder), 0)
                self.assertTrue(entered.wait(3))
                self.assertEqual(fnlxc.cached_disk_usage(folder), 0)
                self.assertEqual(du.call_count, 1)
            finally:
                finish.set()
                fnlxc._disk_workers.submit(lambda: None).result(timeout=4)
            self.assertEqual(fnlxc.cached_disk_usage(folder), 123456)
            self.assertEqual(du.call_count, 1)

    def test_totals_count_snapshots_without_calculating_size(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ct = root / "homelab"
            (ct / ".snapshots" / "snapshot").mkdir(parents=True)
            (ct / "config").write_text(f"lxc.rootfs.path = dir:{ct / 'rootfs'}\n", encoding="utf-8")
            (root / "bak" / "homelab").mkdir(parents=True)
            (root / "bak" / "homelab" / "test.zfs.xz").touch()
            (root / "bak" / "homelab" / "not-a-backup.zfs.xz").mkdir()
            with patch.object(fnlxc, "LXC_PATH", folder), patch.object(fnlxc, "load_settings", return_value={"backup_path": str(root / "bak")}), \
                    patch.object(fnlxc, "get_container_info") as info, patch.object(fnlxc, "_du_bytes") as du:
                stats = fnlxc.container_stats([("homelab", "running")])
            self.assertEqual((stats["running"], stats["snapshots"], stats["backups"]), (1, 1, 1))
            info.assert_not_called()
            du.assert_not_called()

    def test_async_list_survives_container_disappearing(self):
        def lxc(command, args, timeout):
            if command == "ls":
                return {"code": 0, "stdout": "NAME STATE IPV4\nwith-state RUNNING -\n"}
            self.assertEqual(command, "info")
            return {"code": 1, "stderr": "container went away"}

        with patch.object(fnlxc, "run_lxc", side_effect=lxc):
            rows = asyncio.run(fnlxc.async_list_containers())
        self.assertEqual([(c["name"], c["state"], c["disk_used"]) for c in rows], [("with-state", "running", 0)])

    def test_metrics_read_exact_network_and_block_io_counters(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "cpu.stat").write_text("usage_usec 123456\n", encoding="ascii")
            (path / "memory.current").write_text("654321\n", encoding="ascii")
            (path / "io.stat").write_text("8:0 rbytes=100 wbytes=4\n8:1 rbytes=28 wbytes=70\n", encoding="ascii")
            text = "State: RUNNING\nPID: 100\nRX bytes: 9007199254740993\nTX bytes: 54\nRX bytes: 7\nTX bytes: 20\n"
            with patch.object(fnlxc, "metrics_cgroup", return_value=folder), \
                    patch.object(fnlxc, "run_lxc", return_value={"code": 0, "stdout": text}) as command, \
                    patch.object(fnlxc, "cached_disk_usage") as disk:
                sample, error = fnlxc.collect_container_metrics("homelab")
            self.assertIsNone(error)
            self.assertEqual((sample["cpu_usec"], sample["memory"], sample["read"], sample["write"]), (123456, 654321, 128, 74))
            self.assertEqual((sample["rx"], sample["tx"]), (9007199254741000, 74))
            command.assert_called_once_with("info", ["-n", "homelab", "-H"], timeout=3)
            disk.assert_not_called()


    def test_batch_metrics_skip_stopped_and_report_all_states(self):
        listing = {"code": 0, "stdout": "NAME STATE\nweb RUNNING\ndb STOPPED\nice FROZEN\ngone RUNNING\n"}

        def sample(name):
            if name == "gone":
                return None, "container went away"
            return {"state": "running" if name == "web" else "frozen", "pid": 1}, None

        with patch.object(fnlxc, "run_lxc", return_value=listing), \
                patch.object(fnlxc, "collect_container_metrics", side_effect=sample) as collect:
            data = fnlxc.collect_all_container_metrics()
        self.assertEqual(sorted(c.args[0] for c in collect.call_args_list), ["gone", "ice", "web"])
        self.assertEqual(sorted(data["containers"]), ["ice", "web"])
        self.assertEqual(data["states"], {"web": "running", "db": "stopped", "ice": "frozen", "gone": "running"})
        self.assertIsInstance(data["sampled_at"], float)


GOOD_SETTINGS = "lxc_path=/vol1/1000/lxc\nbackup_path=/vol1/1000/lxc/bak\nzfs_pool=vol1\nlxc_mirror=https://mirrors.tuna.tsinghua.edu.cn/lxc-images\n"


def regular_root_file(info):
    # Windows 无法表达 0600/owner，测试里只保留“普通文件”这一条，权限位由专门用例覆盖
    return stat.S_ISREG(info.st_mode)


class SettingsMirrorTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        self.mirror = self.root / "var-lib" / "lxcmanager" / "fnlxc.cfg"
        self.settings = self.root / "appconf" / "fnlxc.cfg"

    def tearDown(self):
        self.folder.cleanup()

    def write_mirror(self, text):
        self.mirror.parent.mkdir(parents=True, exist_ok=True)
        self.mirror.write_bytes(text.encode("utf-8"))

    def test_whitelist_matches_backend_defaults(self):
        self.assertEqual(set(fnlxc.DEFAULT_SETTINGS), set(host.SETTINGS_KEYS))

    def test_mirror_is_written_atomically_with_private_permissions(self):
        modes = []
        real_chmod = os.chmod
        def chmod(path, mode):
            modes.append((Path(path).parent if Path(path).name.startswith(".fnlxc.cfg.") else Path(path), mode))
            real_chmod(path, mode)
        settings = {"lxc_path": "/vol1/1000/lxc", "unknown_key": "dropped", "stop_timeout": 180}
        with patch.object(host.os, "chmod", side_effect=chmod), patch.object(host.os, "replace", wraps=os.replace) as replace:
            host.write_settings_mirror(settings, self.mirror)
        self.assertIn((self.mirror.parent, 0o700), modes)
        self.assertIn((self.mirror.parent, 0o600), modes)    # 临时文件 0600 后再 replace
        self.assertEqual(replace.call_args.args[1], self.mirror)
        self.assertEqual(self.mirror.read_text(encoding="utf-8"), "lxc_path=/vol1/1000/lxc\nstop_timeout=180\n")
        self.assertEqual([p.name for p in self.mirror.parent.iterdir()], ["fnlxc.cfg"])
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self.mirror.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(self.mirror.parent.stat().st_mode), 0o700)

    def test_save_settings_mirrors_only_as_root(self):
        with patch.object(fnlxc, "SETTINGS_FILE", str(self.settings)), \
                patch.object(fnlxc._hostenv, "write_settings_mirror") as write:
            with patch.object(fnlxc, "_is_root", return_value=False):
                fnlxc.save_settings({"lxc_path": "/vol2/lxc"})
            write.assert_not_called()
            with patch.object(fnlxc, "_is_root", return_value=True):
                fnlxc.save_settings({"lxc_path": "/vol2/lxc"})
            self.assertEqual(write.call_args.args[0]["lxc_path"], "/vol2/lxc")
            with self.assertRaises(ValueError):
                fnlxc.save_settings({"lxc_path": "/vol2/lxc\nlxc.hook.pre-start=/bin/sh"})

    def test_missing_config_is_restored(self):
        self.write_mirror(GOOD_SETTINGS)
        with patch.object(host, "mirror_stat_ok", regular_root_file):
            restored, message = host.restore_settings(self.settings, self.mirror)
        self.assertTrue(restored, message)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), GOOD_SETTINGS)

    def test_existing_config_is_never_overwritten(self):
        self.write_mirror(GOOD_SETTINGS)
        self.settings.parent.mkdir(parents=True)
        self.settings.write_text("lxc_path=/vol9/mine\n", encoding="utf-8")
        with patch.object(host, "mirror_stat_ok", regular_root_file):
            self.assertEqual(host.restore_settings(self.settings, self.mirror), (False, None))
        self.assertEqual(self.settings.read_text(encoding="utf-8"), "lxc_path=/vol9/mine\n")

    def test_bad_mirrors_are_rejected_entirely(self):
        bad = {
            "换行键": "lxc_path=/vol1/1000/lxc\nlxc.hook.pre-start\n=/bin/sh\n",
            "相对路径": "lxc_path=vol1/lxc\nzfs_pool=vol1\n",
            "非规范路径": "lxc_path=/vol1/1000/../../etc\n",
            "非法键": "lxc_path=/vol1/1000/lxc\nlxc.hook.pre-start=/bin/sh\n",
            "控制字符": "lxc_path=/vol1/1000/lxc\nzfs_pool=vol1\rlxc.hook=x\n",
            "重复键": "lxc_path=/vol1/1000/lxc\nlxc_path=/tmp\n",
        }
        for label, text in bad.items():
            with self.subTest(label):
                self.write_mirror(text)
                with patch.object(host, "mirror_stat_ok", regular_root_file):
                    restored, message = host.restore_settings(self.settings, self.mirror)
                self.assertFalse(restored)
                self.assertIn("整份忽略", message)
                self.assertFalse(self.settings.exists())

    def test_mirror_with_loose_permissions_is_rejected(self):
        def info(mode, uid=0):
            return SimpleNamespace(st_mode=stat.S_IFREG | mode, st_uid=uid)
        self.assertTrue(host.mirror_stat_ok(info(0o600)))
        self.assertFalse(host.mirror_stat_ok(info(0o640)))
        self.assertFalse(host.mirror_stat_ok(info(0o604)))
        self.assertFalse(host.mirror_stat_ok(info(0o600, uid=1000)))
        self.assertFalse(host.mirror_stat_ok(SimpleNamespace(st_mode=stat.S_IFIFO | 0o600, st_uid=0)))
        self.write_mirror(GOOD_SETTINGS)
        with patch.object(host, "mirror_stat_ok", return_value=False):
            restored, message = host.restore_settings(self.settings, self.mirror)
        self.assertFalse(restored)
        self.assertIn("group/other", message)
        self.assertFalse(self.settings.exists())


class RegisterExistingContainersTests(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "需要 POSIX 符号链接")
    def test_only_missing_valid_containers_with_config_are_linked(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "lxc"
            default = Path(folder) / "var-lib-lxc"
            for name in ("homelab", "cesh", "bak", "taken"):
                (root / name).mkdir(parents=True)
            (root / "homelab" / "config").write_text("x")
            (root / "cesh" / "config").write_text("x")
            (root / "taken" / "config").write_text("x")
            default.mkdir()
            (default / "taken").mkdir()          # 已存在的同名目录不能被动
            with patch.object(fnlxc, "LXC_PATH", str(root)), \
                    patch.object(fnlxc.os, "geteuid", return_value=0, create=True):
                added = fnlxc.register_existing_containers(str(default))
                again = fnlxc.register_existing_containers(str(default))
            self.assertEqual(added, ["cesh", "homelab"])
            self.assertEqual(again, [])
            self.assertEqual(os.readlink(default / "homelab"), str(root / "homelab"))
            self.assertFalse((default / "bak").exists())
            self.assertFalse((default / "taken").is_symlink())


class BootAutostartTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.lxc = self.root / "lxc"
        configs = {
            "agent-box": "lxc.start.auto = 1\nlxc.start.delay = 0\n",
            "web": "lxc.start.auto = 1\nlxc.start.order = 10\n",
            "running": "lxc.start.auto = 1\n",
            "manual": "lxc.start.auto = 0\n",
            "noflag": "lxc.uts.name = noflag\n",
        }
        for name, text in configs.items():
            (self.lxc / name).mkdir(parents=True)
            (self.lxc / name / "config").write_text(text)
        (self.lxc / ".restore-x").mkdir()
        self.marker = self.root / "autostart.bootid"
        self.boot = self.root / "boot_id"
        self.boot.write_text("boot-1\n")
        self.uptime = self.root / "uptime"
        self.uptime.write_text("95.3 120.0\n")
        real_read = fnlxc._read_text
        paths = {"/proc/sys/kernel/random/boot_id": self.boot, "/proc/uptime": self.uptime}
        self.started = []

        def fake_lxc(key, args, timeout=30):
            self.started.append(args[-1])
            return {"code": 0, "stdout": "", "stderr": ""}
        for p in (patch.object(fnlxc, "LXC_PATH", str(self.lxc)),
                  patch.object(fnlxc, "AUTOSTART_MARKER", str(self.marker)),
                  patch.object(fnlxc, "_read_text", side_effect=lambda p: real_read(str(paths.get(p, p)))),
                  patch.object(fnlxc, "_container_running", side_effect=lambda n: n == "running"),
                  patch.object(fnlxc, "apply_container_gpu_acl", return_value=None),
                  patch.object(fnlxc, "list_container_tasks", return_value={}),
                  patch.object(fnlxc, "run_lxc", side_effect=fake_lxc),
                  patch.object(fnlxc.time, "sleep", return_value=None),
                  patch.object(fnlxc.logger, "disabled", True)):
            p.start()
            self.addCleanup(p.stop)

    def test_starts_autostart_containers_in_order_once_per_boot(self):
        st = fnlxc.autostart_containers_on_boot()
        self.assertEqual(self.started, ["web", "agent-box"])
        self.assertEqual(st["already_running"], ["running"])
        self.assertEqual(self.marker.read_text().strip(), "boot-1")
        self.started.clear()
        again = fnlxc.autostart_containers_on_boot()   # 同一次开机内重启后端
        self.assertEqual(self.started, [])
        self.assertTrue(again["skipped"])

    def test_new_boot_starts_again(self):
        self.marker.write_text("boot-0\n")
        fnlxc.autostart_containers_on_boot()
        self.assertEqual(self.started, ["web", "agent-box"])

    def test_late_install_does_not_start_stopped_containers(self):
        self.uptime.write_text("86400.0 1.0\n")
        st = fnlxc.autostart_containers_on_boot()
        self.assertEqual(self.started, [])
        self.assertTrue(st["skipped"])
        self.assertEqual(self.marker.read_text().strip(), "boot-1")

    def test_failure_is_reported(self):
        fnlxc.run_lxc.side_effect = lambda k, a, timeout=30: {"code": 1, "stdout": "", "stderr": "bridge missing"}
        st = fnlxc.autostart_containers_on_boot()
        self.assertEqual(st["failed"], {"web": "bridge missing", "agent-box": "bridge missing"})


class NestingToggleTests(unittest.TestCase):
    UNPRIV = ("lxc.include = /usr/share/lxc/config/common.conf\n"
              "lxc.idmap = u 0 100000 65536\nlxc.idmap = g 0 100000 65536\n"
              "lxc.apparmor.profile = generated\nlxc.apparmor.allow_nesting = 1\n"
              "lxc.mount.entry = /dev/dri/renderD128 dev/dri/renderD128 none bind,optional,create=file\n")

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.lxc = Path(self._tmp.name)
        for p in (patch.object(fnlxc, "LXC_PATH", str(self.lxc)), patch.object(fnlxc.logger, "disabled", True)):
            p.start()
            self.addCleanup(p.stop)

    def _write(self, name, text):
        (self.lxc / name).mkdir()
        (self.lxc / name / "config").write_text(text)
        return self.lxc / name / "config"

    def test_unprivileged_toggle_off_and_on(self):
        cfg = self._write("box", self.UNPRIV)
        ok, err, st = fnlxc.set_container_nesting("box", False)
        self.assertTrue(ok, err)
        self.assertEqual(st, {"nesting": False, "configurable": True})
        text = cfg.read_text()
        self.assertEqual(text.count("allow_nesting"), 1)
        self.assertIn("lxc.apparmor.allow_nesting = 0\n", text)
        self.assertIn("renderD128", text)                       # 其他配置原样保留
        ok, _, st = fnlxc.set_container_nesting("box", True)
        self.assertTrue(ok)
        self.assertTrue(st["nesting"])
        self.assertIn("lxc.apparmor.allow_nesting = 1\n", cfg.read_text())

    def test_nesting_include_counts_as_on_and_is_removed_when_off(self):
        cfg = self._write("box", self.UNPRIV.replace("lxc.apparmor.allow_nesting = 1\n",
                                                     "lxc.include = /usr/share/lxc/config/nesting.conf\n"))
        self.assertTrue(fnlxc.container_nesting_from_lines(cfg.read_text().splitlines(True))["nesting"])
        fnlxc.set_container_nesting("box", False)
        self.assertNotIn("nesting.conf", cfg.read_text())

    def test_privileged_is_not_configurable(self):
        self._write("priv", "lxc.apparmor.profile = unconfined\nlxc.apparmor.allow_nesting = 1\n")
        ok, err, st = fnlxc.set_container_nesting("priv", False)
        self.assertFalse(ok)
        self.assertEqual(st, {"nesting": True, "configurable": False})

    def test_create_lines_respect_nesting_flag(self):
        owner = SimpleNamespace(uid=100000, gid=100000, count=65536)
        self.assertIn("lxc.apparmor.allow_nesting = 1\n", fnlxc.unprivileged_config_lines(owner))
        self.assertIn("lxc.apparmor.allow_nesting = 0\n", fnlxc.unprivileged_config_lines(owner, nesting=False))


class LimitsAndStopTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.lxc = Path(self._tmp.name)
        (self.lxc / "box").mkdir()
        self.cfg = self.lxc / "box" / "config"
        self.cfg.write_text("lxc.uts.name = box\nlxc.cgroup.memory.limit_in_bytes = 536870912\n"
                            "lxc.cgroup.cpuset.cpus = 0,1\n")
        self.calls = []
        self.running = False

        def fake_lxc(key, args, timeout=30):
            self.calls.append((key, list(args)))
            return {"code": 0, "stdout": "", "stderr": ""}
        for p in (patch.object(fnlxc, "LXC_PATH", str(self.lxc)),
                  patch.object(fnlxc, "run_lxc", side_effect=fake_lxc),
                  patch.object(fnlxc, "_container_running", side_effect=lambda n: self.running),
                  patch.object(fnlxc.os, "cpu_count", return_value=8),
                  patch.object(fnlxc.logger, "disabled", True)):
            p.start()
            self.addCleanup(p.stop)

    def test_new_fields_write_cgroup2_keys_only(self):
        ok, err, res = fnlxc.set_container_limits("box", {"cpu_limit": 4, "memory_limit": 4 << 30})
        self.assertTrue(ok, err)
        text = self.cfg.read_text()
        self.assertIn("lxc.cgroup2.memory.max = 4096M\n", text)
        self.assertIn("lxc.cgroup2.cpu.max = 400000 100000\n", text)
        self.assertNotIn("lxc.cgroup.memory", text)
        self.assertNotIn("cpuset", text)
        self.assertEqual(fnlxc.read_config_memory_limit("box"), 4 << 30)
        self.assertEqual(res["message"], "资源限制已保存，下次启动生效")
        self.assertEqual(self.calls, [])

    def test_zero_means_unlimited_and_running_applies_live(self):
        fnlxc.set_container_limits("box", {"cpu_limit": 2, "memory_limit": 1 << 30})
        self.running = True
        ok, _, res = fnlxc.set_container_limits("box", {"cpu_limit": 0, "memory_limit": 0})
        self.assertTrue(ok)
        self.assertNotIn("lxc.cgroup2", self.cfg.read_text())
        self.assertIn(("cgroup", ["-n", "box", "memory.max", "max"]), self.calls)
        self.assertIn(("cgroup", ["-n", "box", "cpu.max", "max 100000"]), self.calls)
        self.assertTrue(res["live"])

    def test_legacy_fields_and_validation(self):
        ok, _, _ = fnlxc.set_container_limits("box", {"cpu": "2", "memory": "512"})
        self.assertTrue(ok)
        self.assertIn("lxc.cgroup2.memory.max = 512M\n", self.cfg.read_text())
        for bad in ({"cpu_limit": 99}, {"memory_limit": 1024}, {"cpu": "rm -rf"}):
            ok, err, res = fnlxc.set_container_limits("box", bad)
            self.assertFalse(ok)
            self.assertIsNone(res)

    def test_parse_size(self):
        self.assertEqual(fnlxc.parse_size_bytes("4G"), 4 << 30)
        self.assertEqual(fnlxc.parse_size_bytes("512M"), 512 << 20)
        self.assertEqual(fnlxc.parse_size_bytes("max"), 0)

    def test_stuck_container_falls_back_to_cgroup_kill(self):
        state = {"running": True}
        killed = []

        def fake_kill(name, wait=15):
            killed.append(name)
            state["running"] = False
            return True, []
        with patch.object(fnlxc, "_container_running", side_effect=lambda n: state["running"]), \
                patch.object(fnlxc, "container_init_gone", return_value=True), \
                patch.object(fnlxc, "container_cgroup_pids", return_value=[]), \
                patch.object(fnlxc, "cgroup_kill_container", side_effect=fake_kill):
            ok, msg = fnlxc.stop_container("box", 180)
        self.assertTrue(ok)
        self.assertEqual(killed, ["box"])
        self.assertNotIn(("stop", ["-n", "box", "-t", "180"]), self.calls)   # init 已退出：不再等正常关机

    def test_unkillable_processes_are_reported(self):
        left = [{"pid": 4242, "comm": "uv", "state": "D", "wchan": "folio_wait_bit_common"}]
        with patch.object(fnlxc, "_container_running", return_value=True), \
                patch.object(fnlxc, "container_init_gone", return_value=False), \
                patch.object(fnlxc, "container_cgroup_pids", return_value=[4242]), \
                patch.object(fnlxc, "describe_pids", return_value=left), \
                patch.object(fnlxc, "cgroup_kill_container", return_value=(False, left)):
            ok, msg = fnlxc.stop_container("box", 5)
        self.assertFalse(ok)
        self.assertIn("4242:uv[D folio_wait_bit_common]", msg)


class UnregisterContainersTests(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "需要 POSIX 符号链接")
    def test_only_links_into_managed_root_are_removed(self):
        with tempfile.TemporaryDirectory() as folder:
            managed = Path(folder) / "lxc"
            other = Path(folder) / "other"
            default = Path(folder) / "var-lib-lxc"
            for d in (managed / "homelab", other / "foreign", default / "realdir"):
                d.mkdir(parents=True)
            (default / "homelab").symlink_to(managed / "homelab")
            (default / "foreign").symlink_to(other / "foreign")
            (default / "root").symlink_to(managed)
            removed = host.unregister_containers(managed, default)
            self.assertEqual(removed, ["homelab"])
            self.assertTrue((default / "foreign").is_symlink())
            self.assertTrue((default / "root").is_symlink())
            self.assertTrue((default / "realdir").is_dir())
            self.assertTrue((managed / "homelab").is_dir())   # 容器数据不动

    def test_uninstall_keep_running_touches_nothing(self):
        with patch.object(host, "unregister_containers") as unreg, patch.object(host, "_uninstall") as inner:
            host.uninstall("keep_running", Path("unused"), {"lxc_path": Path("/x")})
            host.uninstall("stop_managed", Path("unused"), {"lxc_path": Path("/x")})
        unreg.assert_not_called()
        self.assertEqual(inner.call_count, 1)

    def test_failed_cleanup_keeps_registrations(self):
        with patch.object(host, "unregister_containers") as unreg, \
                patch.object(host, "_uninstall", side_effect=RuntimeError("blocked")):
            with self.assertRaises(RuntimeError):
                host.uninstall("remove_environment", Path("unused"), {"lxc_path": Path("/x")})
        unreg.assert_not_called()


class UninstallTests(unittest.TestCase):
    def test_install_records_only_new_packages_from_the_install_plan(self):
        before = {"lxcfs": ("installed", "old"), "existing-conf": ("config-files", "1")}
        after = {**before, "lxc": ("installed", "1"), "existing-conf": ("installed", "1"),
                 "outside-plan": ("installed", "2"), "liblxc1:amd64": ("installed", "1")}
        plan = "Reading package lists...\nInst lxc (1 bookworm)\nInst liblxc1 (1 bookworm)\nInst existing-conf (1 bookworm)\n"
        with patch.object(host, "package_db", side_effect=[before, after]), \
                patch.object(host, "run", side_effect=["", plan, ""]), \
                patch.object(host, "manual_packages", return_value={"lxc"}), patch.object(host, "write_ledger") as write:
            path = Path("unused")
            host.install_packages(path)
        write.assert_called_once_with(path, {"lxc": {"package_version": "1", "manual": True},
                                            "liblxc1:amd64": {"package_version": "1", "manual": False}})

    def test_install_requests_only_runtime_packages_without_recommends(self):
        self.assertNotIn("lxc-templates", host.REQUESTED)
        plan = "Inst lxc (1 bookworm)\nInst liblxc1 (1 bookworm)\n"
        with patch.object(host, "package_db", side_effect=[{}, {"lxc": ("installed", "1")}]), \
                patch.object(host, "run", side_effect=["", plan, ""]) as command, \
                patch.object(host, "manual_packages", return_value=set()), patch.object(host, "write_ledger"):
            host.install_packages(Path("unused"))
        simulate, install = command.call_args_list[1].args, command.call_args_list[2].args
        self.assertEqual(simulate[:2], ("apt-get", "-s"))
        for args in (simulate, install):
            self.assertIn("--no-install-recommends", args)
            self.assertIn("--no-upgrade", args)
            self.assertNotIn("lxc-templates", args)

    def test_install_refuses_removals_and_names_the_packages(self):
        plan = "Inst lxc (1 bookworm)\nRemv busybox [1:1.35.0-4+b5]\n"
        with patch.object(host, "package_db", return_value={}), \
                patch.object(host, "run", side_effect=["", plan]) as command:
            with self.assertRaisesRegex(RuntimeError, "busybox"):
                host.install_packages(Path("unused"))
        self.assertEqual(command.call_count, 2)  # update + 模拟；没有真正执行安装

    @unittest.skipIf(os.name == "nt", "需要 POSIX 硬链接语义")
    def test_ledger_lives_outside_app_dir_and_migrates_legacy(self):
        import json
        owned = {"lxc": {"package_version": "1", "manual": True}}
        with tempfile.TemporaryDirectory() as folder:
            conf = Path(folder) / "appconf"
            conf.mkdir()
            new = Path(folder) / "varlib" / "host-packages.json"
            (conf / host.LEDGER_NAME).write_text("legacy")
            with patch.object(host, "LEDGER_PATH", new), \
                    patch.object(host, "read_ledger", return_value=owned):
                self.assertEqual(host.ledger_location(conf), new)
            self.assertEqual(json.loads(new.read_text())["packages"], owned)
            self.assertEqual(stat.S_IMODE(new.parent.stat().st_mode), 0o700)
            # 升级后旧位置只剩空账本、安装钩子再写空记录：已有的新账本都不能被覆盖
            with patch.object(host, "LEDGER_PATH", new), \
                    patch.object(host, "read_ledger", return_value={}):
                host.ledger_location(conf)
                host.write_ledger(new, {})
            self.assertEqual(json.loads(new.read_text())["packages"], owned)
    def test_plan_upgrades_only_reports_existing_packages(self):
        plan = "Inst dpkg [1.21.22] (1.21.23 Debian:12.15 [amd64])\nInst lxc (1 bookworm)\n"
        self.assertEqual(host.plan_upgrades(plan), {"dpkg"})

    def test_purge_cannot_include_an_unowned_dependency(self):
        with patch.object(host, "read_ledger", return_value={"lxc": {"package_version": "1", "manual": True}}), \
                patch.object(host, "package_db", return_value={"lxc": ("installed", "1"), "shared-service": ("installed", "2")}), \
                patch.object(host, "manual_packages", return_value={"lxc", "shared-service"}), \
                patch.object(host, "check_config_files"), \
                patch.object(host, "run", return_value="Remv shared-service [2]\nPurg lxc [1]\n") as command:
            with self.assertRaisesRegex(RuntimeError, "APT"):
                host.removable_packages(Path("unused"), [])
        self.assertEqual(command.call_count, 1)
        self.assertEqual(command.call_args.args[:2], ("apt-get", "-s"))

    def test_changed_config_is_preserved_and_blocks_purge(self):
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / "lxc-net"
            config.write_text("user changed the bridge\n", encoding="utf-8")
            original = hashlib.md5(b"factory bridge\n").hexdigest()
            with patch.object(host, "run", return_value=f"\n {config} {original}\n"):
                with self.assertRaisesRegex(RuntimeError, "已被修改"):
                    host.check_config_files("lxc", [])
            self.assertEqual(config.read_text(encoding="utf-8"), "user changed the bridge\n")

    def test_locally_edited_package_template_blocks_purge(self):
        changes = "??5??????   /usr/share/lxc/templates/lxc-download\n"
        with patch.object(host, "run", side_effect=["", changes]) as command:
            with self.assertRaisesRegex(RuntimeError, "lxc-download"):
                host.check_config_files("lxc-templates", [])
        self.assertEqual(command.call_args.args, ("dpkg", "--verify", "--", "lxc-templates"))

    def test_stop_managed_leaves_other_containers_alone(self):
        root = Path("/data").resolve()
        other = Path("/other").resolve()
        managed = (root, "homelab", True)
        with patch.object(host.shutil, "which", return_value="lxc-ls"), \
                patch.object(host, "container_inventory", return_value={root / "homelab": managed,
                                                                        other / "elsewhere": (other, "elsewhere", True)}), \
                patch.object(host, "stop_containers", side_effect=list) as stop, \
                patch.object(host, "run") as run:
            host.uninstall("stop_managed", Path("unused"), {"lxc_path": root})
        self.assertEqual(stop.call_count, 1)
        run.assert_not_called()

    def test_existing_unmanaged_container_blocks_cleanup_before_stopping_anything(self):
        root = Path("/data").resolve()
        other = Path("/other").resolve()
        with patch.object(host.shutil, "which", return_value="lxc-ls"), \
                patch.object(host, "removable_packages", return_value=["lxc"]), \
                patch.object(host, "container_inventory", return_value={other / "elsewhere": (other, "elsewhere", False)}), \
                patch.object(host, "stop_containers") as stop, patch.object(host, "run") as run:
            with self.assertRaisesRegex(RuntimeError, "存储目录"):
                host.uninstall("remove_environment", Path("unused"), {"lxc_path": root})
        stop.assert_not_called()
        run.assert_not_called()


TRIM_ACL_ERR = "ERROR: lsetxattr rootfs/usr/bin/x system.trim_acl= failed: Invalid argument\n"
ORIG_CONFIG = ("lxc.include = /usr/share/lxc/config/common.conf\n"
               "lxc.rootfs.path = dir:/somewhere/else/rootfs\n"
               "lxc.net.0.type = veth\nlxc.net.0.ipv4.address = 192.168.1.130/24\n"
               "lxc.cgroup2.memory.max = 2G\nlxc.start.auto = 1\n")


class RestoreBackupTests(unittest.TestCase):
    """从备份恢复：先恢复到临时目录，成功后才替换原容器；失败时原容器原样复原"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.lxc = self.root / "lxc"
        self.lxc.mkdir()
        self.backup = self.root / "15.57.34_2026-11-21_homelab.zfs.xz"
        self.backup.write_bytes(b"x" * 1024)
        self.running = True
        self.lxc_calls = []
        self.btrfs_calls = []
        self.recv = {"stderr": "", "xz_rc": 0, "recv_rc": 0, "ro": "false", "hang": False}
        patches = [
            patch.object(fnlxc, "LXC_PATH", str(self.lxc)),
            patch.object(fnlxc, "STORAGE_IS_BTRFS", True),
            patch.object(fnlxc, "_DATA_DIR", str(self.root / "tasks")),
            patch.object(fnlxc.subprocess, "Popen", side_effect=self._popen),
            patch.object(fnlxc, "btrfs_run", side_effect=self._btrfs),
            patch.object(fnlxc, "run_lxc", side_effect=self._lxc),
            patch.object(fnlxc.logger, "disabled", True),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self._tmp.cleanup)

    def make_existing(self):
        ct = self.lxc / "homelab"
        (ct / "rootfs").mkdir(parents=True)
        (ct / "rootfs" / "old.txt").write_text("old", encoding="utf-8")
        (ct / ".snapshots" / "snap1").mkdir(parents=True)
        (ct / "config").write_text(ORIG_CONFIG, encoding="utf-8")
        (ct / "fstab").write_text("/data mnt none bind 0 0\n", encoding="utf-8")
        return ct

    def _popen(self, args, stdin=None, stdout=None, stderr=None):
        r = self.recv
        if args[0] == "xz":
            return SimpleNamespace(returncode=r["xz_rc"], stdout=SimpleNamespace(close=lambda: None),
                                   wait=lambda timeout=None: r["xz_rc"], kill=lambda: None)
        self.assertEqual(args[1:4], ["receive", "-E", "0"])
        received = Path(args[-1]) / "rootfs"
        received.mkdir()
        (received / "new.txt").write_text("new", encoding="utf-8")
        stderr.write(r["stderr"].encode())

        def wait(timeout=None):
            if r["hang"]:
                raise subprocess.TimeoutExpired(args, timeout)
            return r["recv_rc"]
        return SimpleNamespace(returncode=r["recv_rc"], wait=wait, kill=lambda: None)

    def _btrfs(self, args, timeout=120):
        self.btrfs_calls.append(args)
        if args[:2] == ["property", "get"]:
            return 0, f"ro={self.recv['ro']}\n", ""
        if args[:2] == ["subvolume", "snapshot"]:
            shutil.copytree(args[2], args[3])
            return 0, "", ""
        if args[:2] == ["subvolume", "delete"]:
            shutil.rmtree(args[2])
            return 0, "", ""
        return 1, "", "not a subvolume"

    def _lxc(self, cmd, args, timeout=30):
        self.lxc_calls.append((cmd, args))
        self.assertNotEqual(cmd, "destroy")
        if cmd == "info":
            return {"code": 0, "stdout": "State: RUNNING\n" if self.running else "State: STOPPED\n", "stderr": ""}
        if cmd == "stop":
            self.running = False
        elif cmd == "start":
            self.running = True
        return {"code": 0, "stdout": "", "stderr": ""}

    def task(self, mode="restore"):
        return fnlxc._load_task(mode, "homelab")

    def assert_original_intact(self, ct):
        self.assertEqual((ct / "config").read_text(encoding="utf-8"), ORIG_CONFIG)
        self.assertTrue((ct / "rootfs" / "old.txt").is_file())
        self.assertFalse((ct / "rootfs" / "new.txt").exists())
        self.assertEqual(sorted(p.name for p in self.lxc.iterdir()), ["homelab"])
        self.assertEqual(self.task()["status"], "error")

    def test_existing_container_keeps_config_tolerates_trim_acl_and_restarts(self):
        ct = self.make_existing()
        self.recv.update(stderr=TRIM_ACL_ERR * 3 + "At subvol rootfs\n", recv_rc=1, ro="false")
        info = {}
        ok, err = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab", result=info)
        self.assertTrue(ok, err)
        self.assertEqual(info, {"existed": True, "was_running": True})
        config = (ct / "config").read_text(encoding="utf-8")
        self.assertIn(f"lxc.rootfs.path = dir:{os.path.join(str(self.lxc), 'homelab', 'rootfs')}\n", config)
        self.assertNotIn("/somewhere/else", config)
        self.assertIn("lxc.net.0.ipv4.address = 192.168.1.130/24", config)
        self.assertIn("lxc.cgroup2.memory.max = 2G", config)
        self.assertTrue((ct / "fstab").is_file())
        self.assertTrue((ct / "rootfs" / "new.txt").is_file())
        self.assertFalse((ct / "rootfs" / "old.txt").exists())
        self.assertTrue((ct / ".snapshots" / "snap1").is_dir())
        self.assertEqual(sorted(p.name for p in self.lxc.iterdir()), ["homelab"])
        self.assertNotIn(["subvolume", "snapshot"], [a[:2] for a in self.btrfs_calls])
        self.assertEqual([c for c, _ in self.lxc_calls if c in ("stop", "start")], ["stop", "start"])
        self.assertEqual(self.task()["status"], "done")

    def test_stopped_container_is_not_started_and_network_untouched(self):
        self.make_existing()
        self.running = False
        with patch.object(fnlxc, "_after_create") as after:
            self.assertTrue(fnlxc.run_backup_restore_task(str(self.backup), "homelab", "restore", {"network_type": "nat"}))
        after.assert_not_called()
        self.assertNotIn("start", [c for c, _ in self.lxc_calls])

    def test_readonly_received_subvolume_is_snapshotted_writable(self):
        ct = self.make_existing()
        self.recv.update(ro="true")
        ok, err = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertTrue(ok, err)
        ops = [a[:2] for a in self.btrfs_calls]
        self.assertIn(["subvolume", "snapshot"], ops)
        self.assertIn(["subvolume", "delete"], ops)
        self.assertTrue((ct / "rootfs" / "new.txt").is_file())

    def test_unexpected_receive_error_fails_and_keeps_original(self):
        ct = self.make_existing()
        self.recv.update(stderr=TRIM_ACL_ERR + "ERROR: cannot open rootfs/etc: No such file\n", recv_rc=1)
        ok, err = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertFalse(ok)
        self.assertIn("No such file", err)
        self.assert_original_intact(ct)
        self.assertNotIn("stop", [c for c, _ in self.lxc_calls])

    def test_receive_failure_without_tolerated_errors_fails(self):
        ct = self.make_existing()
        self.recv.update(recv_rc=1)
        ok, _ = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertFalse(ok)
        self.assert_original_intact(ct)

    def test_corrupt_stream_fails(self):
        ct = self.make_existing()
        self.recv.update(xz_rc=1)
        ok, err = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertFalse(ok)
        self.assertIn("解压失败", err)
        self.assert_original_intact(ct)

    def test_unreadable_ro_property_fails(self):
        ct = self.make_existing()
        self.recv.update(ro="")
        ok, _ = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertFalse(ok)
        self.assert_original_intact(ct)

    def test_timeout_writes_error_and_keeps_original(self):
        ct = self.make_existing()
        self.recv.update(hang=True)
        with patch.object(fnlxc, "_restore_timeout", return_value=-1):
            ok, err = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertEqual((ok, err), (False, "恢复超时"))
        self.assert_original_intact(ct)

    def test_failure_after_swap_puts_original_back_and_restarts(self):
        ct = self.make_existing()
        real_rename = os.rename

        def rename(src, dst):
            if os.path.basename(src).startswith(".restore-"):
                raise OSError("disk full")
            return real_rename(src, dst)

        with patch.object(fnlxc.os, "rename", side_effect=rename):
            ok, err = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab")
        self.assertFalse(ok)
        self.assertIn("disk full", err)
        self.assert_original_intact(ct)
        self.assertTrue((ct / ".snapshots" / "snap1").is_dir())
        self.assertEqual([c for c, _ in self.lxc_calls if c in ("stop", "start")], ["stop", "start"])
        self.assertTrue(self.running)

    def test_task_runner_turns_unexpected_exception_into_error_status(self):
        with patch.object(fnlxc, "restore_zfs_backup", side_effect=subprocess.TimeoutExpired(["unxz"], 120)):
            self.assertFalse(fnlxc.run_backup_restore_task(str(self.backup), "homelab", "restore"))
        self.assertEqual(self.task()["status"], "error")

    def test_new_container_gets_minimal_config_and_network_setup(self):
        with patch.object(fnlxc, "_after_create") as after:
            self.assertTrue(fnlxc.run_backup_restore_task(str(self.backup), "homelab", "create", {"network_type": "bridge"}))
        after.assert_called_once_with("homelab", network_type="bridge")
        config = (self.lxc / "homelab" / "config").read_text(encoding="utf-8")
        self.assertIn("lxc.uts.name = homelab", config)
        self.assertIn(("start", ["-d", "-n", "homelab"]), self.lxc_calls)
        self.assertEqual(self.task("create")["status"], "done")

    def test_create_mode_refuses_existing_container(self):
        ct = self.make_existing()
        ok, _ = fnlxc.restore_zfs_backup(str(self.backup), "homelab", task_key="homelab", task_mode="create")
        self.assertFalse(ok)
        self.assertEqual((ct / "config").read_text(encoding="utf-8"), ORIG_CONFIG)


class TruncatedBackupTests(unittest.TestCase):
    @unittest.skipIf(os.name == "nt" or not shutil.which("xz"), "需要 POSIX 和 xz")
    def test_truncated_backup_fails_fast_even_if_receive_never_exits(self):
        import lzma
        import time as _time
        with tempfile.TemporaryDirectory() as folder:
            backup = Path(folder) / "00.00.01_2026-11-30_t.zfs.xz"
            backup.write_bytes(lzma.compress(os.urandom(4 << 20))[: 1 << 20])   # 截断的 xz
            fake_receive = Path(folder) / "receive.sh"                          # 模拟空转的 receive -E 0
            fake_receive.write_text("#!/bin/sh\ncat >/dev/null\nwhile :; do sleep 1; done\n")   # 读完输入后空转
            fake_receive.chmod(0o755)
            staging = Path(folder) / "stage"
            staging.mkdir()
            start = _time.monotonic()
            with patch.object(fnlxc, "BTRFS_BIN", str(fake_receive)):
                with self.assertRaisesRegex(RuntimeError, "解压失败"):
                    fnlxc._btrfs_receive_backup(str(backup), str(staging), backup.stat().st_size)
            self.assertLess(_time.monotonic() - start, 30)


class ContainerTaskListTests(unittest.TestCase):
    """容器列表合并恢复/创建任务：已有容器带 task，未就位的插入占位条目；error 保留到用户清除"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        for p in (patch.object(fnlxc, "_DATA_DIR", self._tmp.name), patch.object(fnlxc.logger, "disabled", True)):
            p.start()
            self.addCleanup(p.stop)

    def save(self, mode, name, status, **extra):
        fnlxc._save_task(mode, name, {"status": status, "msg": extra.pop("msg", ""), "pct": extra.pop("pct", -1),
                                      "started_at": 1700000000, **extra})

    def summary(self, name, state="running", order=0):
        info = fnlxc.empty_container_info(name)
        info.update(state=state, container_order=order, description="", webui_url="", ips=[])
        info.pop("ip")
        return info

    def test_list_merges_running_and_error_tasks_and_inserts_placeholders(self):
        self.save("restore", "homelab", "running", pct=42, msg="正在解压恢复... 46%")
        self.save("create", "newbox", "running")
        self.save("restore", "web-restored", "error", msg="恢复失败: btrfs receive 失败")
        self.save("restore", "db", "done", pct=100)
        rows = fnlxc.merge_container_tasks([self.summary("homelab"), self.summary("db", "stopped")])
        by_name = {r["name"]: r for r in rows}
        self.assertEqual(sorted(by_name), ["db", "homelab", "newbox", "web-restored"])
        self.assertEqual(by_name["homelab"]["task"], {"mode": "restore", "status": "running", "pct": 42,
                                                      "msg": "正在解压恢复... 46%", "started_at": 1700000000})
        self.assertEqual(by_name["homelab"]["state"], "running")
        self.assertNotIn("placeholder", by_name["homelab"])
        self.assertNotIn("task", by_name["db"])   # done 任务不展示
        self.assertTrue(by_name["newbox"]["placeholder"])
        self.assertEqual((by_name["newbox"]["state"], by_name["newbox"]["task"]["mode"]), ("restoring", "create"))
        failed = by_name["web-restored"]
        self.assertEqual((failed["state"], failed["task"]["status"]), ("restore_failed", "error"))
        for key in ("ipv4", "ipv6", "ips", "memory_used", "disk_used", "container_order", "webui_url", "backend_type"):
            self.assertIn(key, failed)

    def test_async_list_includes_tasks(self):
        self.save("create", "newbox", "running")
        with patch.object(fnlxc, "run_lxc", return_value={"code": 0, "stdout": "NAME STATE\n"}):
            rows = asyncio.run(fnlxc.async_list_containers())
        self.assertEqual([(r["name"], r["state"], r["placeholder"]) for r in rows], [("newbox", "restoring", True)])

    def test_running_task_wins_and_unrelated_files_are_ignored(self):
        self.save("restore", "homelab", "error", msg="旧失败")
        self.save("create", "homelab", "running")
        self.save("backup", "homelab", "running")
        Path(self._tmp.name, "task_restore_..json").write_text("{}", encoding="utf-8")
        tasks = fnlxc.list_container_tasks()
        self.assertEqual(list(tasks), ["homelab"])
        self.assertEqual((tasks["homelab"]["mode"], tasks["homelab"]["status"]), ("create", "running"))

    def test_clear_rejects_running_and_removes_only_error_tasks(self):
        self.save("restore", "homelab", "running")
        self.assertEqual(fnlxc.clear_container_task("homelab")[:2], (False, 409))
        self.assertEqual(fnlxc._load_task("restore", "homelab")["status"], "running")
        self.save("restore", "homelab", "error", msg="x")
        self.assertEqual(fnlxc.clear_container_task("homelab")[:2], (True, 200))
        self.assertIsNone(fnlxc._load_task("restore", "homelab"))
        self.assertEqual(fnlxc.clear_container_task("homelab")[:2], (False, 404))
        self.save("create", "other", "done")
        self.assertEqual(fnlxc.clear_container_task("other")[:2], (False, 404))
        self.assertIsNotNone(fnlxc._load_task("create", "other"))

    def test_error_task_stays_until_cleared(self):
        self.save("restore", "homelab", "error", msg="x")
        self.assertIn("homelab", fnlxc.list_container_tasks())
        self.assertIn("homelab", fnlxc.list_container_tasks())

    def test_interrupted_running_tasks_become_errors_on_startup(self):
        self.save("restore", "homelab", "running", pct=30)
        self.save("restore", "db", "error", msg="keep")
        self.assertEqual(fnlxc.mark_interrupted_container_tasks(), ["homelab"])
        task = fnlxc._load_task("restore", "homelab")
        self.assertEqual((task["status"], task["started_at"]), ("error", 1700000000))
        self.assertEqual(fnlxc._load_task("restore", "db")["msg"], "keep")

    def test_stats_count_restoring(self):
        self.save("restore", "homelab", "running")
        self.save("create", "newbox", "running")
        self.save("restore", "db", "error")
        with patch.object(fnlxc, "load_settings", return_value={"backup_path": self._tmp.name}), \
                patch.object(fnlxc, "count_snapshot_dirs", return_value=0), patch.object(fnlxc, "container_is_zfs", return_value=False):
            self.assertEqual(fnlxc.container_stats([("homelab", "running")])["restoring"], 2)

    def test_restore_task_records_started_at(self):
        fnlxc._save_task("restore", "homelab", {"status": "running", "started_at": 1600000000})
        with patch.object(fnlxc, "STORAGE_IS_BTRFS", False):
            fnlxc.restore_zfs_backup("missing.zfs.xz", "homelab", task_key="homelab")
        task = fnlxc._load_task("restore", "homelab")
        self.assertEqual((task["status"], task["started_at"]), ("error", 1600000000))


def write_backup(base, container, filename=None, data=b"x" * 10):
    filename = filename or f"01.02.03_2026-11-30_{container}.zfs.xz"
    p = Path(base) / container / filename
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return p


class BackupPathSettingTests(unittest.TestCase):
    """自定义备份路径必须已存在且可写；默认 <lxc_path>/bak 仍自动创建；自定义路径不改属主/ACL"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.lxc = self.root / "vol1" / "1000" / "lxc"
        # 临时目录不在 /volN 下：位置规则单独在 StorageLocationTests 里测
        p = patch.object(fnlxc, "storage_location_error", return_value=None)
        p.start()
        self.addCleanup(p.stop)

    def test_default_path_is_accepted_without_existing(self):
        self.assertIsNone(fnlxc.validate_backup_path_setting(str(self.lxc / "bak"), str(self.lxc)))
        self.assertIsNone(fnlxc.validate_backup_path_setting(str(self.lxc / "bak") + os.sep, str(self.lxc) + os.sep))

    def test_custom_path_missing_file_or_unwritable_is_rejected(self):
        missing = self.root / "vol2" / "1000" / "nope"
        err = fnlxc.validate_backup_path_setting(str(missing), str(self.lxc))
        self.assertIn("备份路径不存在", err)
        self.assertIn("文件管理", err)
        self.assertFalse(missing.exists())          # 不帮用户创建
        afile = self.root / "afile"
        afile.write_text("x")
        self.assertIn("不是文件夹", fnlxc.validate_backup_path_setting(str(afile), str(self.lxc)))
        ok = self.root / "vol2" / "bak"
        ok.mkdir(parents=True)
        self.assertIsNone(fnlxc.validate_backup_path_setting(str(ok), str(self.lxc)))
        with patch.object(fnlxc.os, "access", return_value=False):
            self.assertIn("不可写", fnlxc.validate_backup_path_setting(str(ok), str(self.lxc)))

    def _ensure(self, backup):
        stubs = {"pwd": ModuleType("pwd"), "grp": ModuleType("grp")}
        stubs["pwd"].getpwnam = lambda n: SimpleNamespace(pw_uid=1000)
        stubs["grp"].getgrnam = lambda n: SimpleNamespace(gr_gid=100)
        chowned = []
        with patch.dict(sys.modules, stubs), patch.object(fnlxc, "fs_type_of", return_value=""), \
                patch.object(fnlxc.subprocess, "run") as run, \
                patch.object(fnlxc.os, "chown", side_effect=lambda p, u, g: chowned.append(os.path.normpath(p)), create=True):
            fnlxc.ensure_storage(pool="vol1", lxc_path=str(self.lxc), backup_path=str(backup),
                                 cache_dir=str(self.lxc / "template"))
        acl = [os.path.normpath(c.args[0][-1]) for c in run.call_args_list if c.args and c.args[0][0] == "setfacl"]
        return chowned, acl

    def test_default_backup_dir_is_created_and_granted(self):
        backup = self.lxc / "bak"
        chowned, acl = self._ensure(backup)
        self.assertTrue(backup.is_dir())
        self.assertIn(os.path.normpath(backup), chowned)
        self.assertIn(os.path.normpath(backup), acl)

    def test_custom_backup_dir_is_not_chowned_or_acl(self):
        custom = self.root / "vol2" / "1000" / "备份"
        custom.mkdir(parents=True)
        chowned, acl = self._ensure(custom)
        self.assertNotIn(os.path.normpath(custom), chowned)
        self.assertNotIn(os.path.normpath(custom), acl)
        self.assertIn(os.path.normpath(self.lxc), chowned)   # 其他目录照旧
        missing = self.root / "vol2" / "missing"
        self._ensure(missing)
        self.assertFalse(missing.exists())


class BackupMigrationTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.src = self.root / "old"
        self.dst = self.root / "new"
        self.src.mkdir()
        self.dst.mkdir()
        for p in (patch.object(fnlxc, "_DATA_DIR", str(self.root / "tasks")), patch.object(fnlxc.logger, "disabled", True)):
            p.start()
            self.addCleanup(p.stop)

    def test_summary_counts_only_valid_backups(self):
        write_backup(self.src, "web", data=b"a" * 100)
        write_backup(self.src, "web", "02.00.00_2026-11-30_web.zfs.xz", b"b" * 50)
        write_backup(self.src, "db", data=b"c" * 7)
        write_backup(self.src, "web", "notes.txt")                              # 非备份文件名
        write_backup(self.src, "web", "01.02.03_2026-11-30_db.zfs.xz")          # 容器名与目录不符
        write_backup(self.src, "web", "01.02.03_2026-11-30_web.zfs.xz.tmp")     # 临时文件
        write_backup(self.src, "-bad", "01.02.03_2026-11-30_-bad.zfs.xz")       # 非法容器名
        (self.src / "web" / "03.00.00_2026-11-30_web.zfs.xz").mkdir()           # 目录不算
        (self.src / "01.02.03_2026-11-30_top.zfs.xz").write_bytes(b"z")         # 不在容器子目录
        s = fnlxc.backup_summary(str(self.src))
        self.assertEqual((s["exists"], s["count"], s["size"], s["containers"]), (True, 3, 157, 2))
        self.assertEqual(fnlxc.backup_summary(str(self.root / "missing"))["count"], 0)

    def test_same_fs_rename_and_rmdir_only_empty_dirs(self):
        a = write_backup(self.src, "web", data=b"a" * 100)
        write_backup(self.src, "db", data=b"d" * 5)
        (self.src / "db" / "keep.txt").write_text("user file")
        (self.src / "other").mkdir()
        mtime = a.stat().st_mtime
        with patch.object(fnlxc.os, "rename", wraps=os.rename) as rename:
            r = fnlxc.migrate_backups(str(self.src), str(self.dst))
        self.assertEqual(rename.call_count, 2)
        self.assertEqual((r["moved"], r["skipped"], r["failed"], r["done"], r["done_bytes"]), (2, [], [], 2, 105))
        self.assertEqual((self.dst / "web" / a.name).read_bytes(), b"a" * 100)
        self.assertEqual((self.dst / "web" / a.name).stat().st_mtime, mtime)
        self.assertFalse((self.src / "web").exists())          # 变空 → rmdir
        self.assertTrue((self.src / "db" / "keep.txt").exists())  # 含其他文件 → 保留
        self.assertTrue((self.src / "other").is_dir())         # 未涉及的目录不动
        self.assertTrue(self.src.is_dir())                     # from 本身不删

    def test_cross_fs_copies_then_replaces_and_deletes_source(self):
        import errno
        a = write_backup(self.src, "web", data=os.urandom(9 << 20))
        data, mtime = a.read_bytes(), a.stat().st_mtime
        def exdev(s, d):
            raise OSError(errno.EXDEV, "Invalid cross-device link")
        seen = []
        with patch.object(fnlxc.os, "rename", side_effect=exdev), \
                patch.object(fnlxc.os, "fsync", wraps=os.fsync) as fsync, \
                patch.object(fnlxc.os, "replace", wraps=os.replace) as replace:
            r = fnlxc.migrate_backups(str(self.src), str(self.dst), lambda t: seen.append(t["done_bytes"]))
        target = self.dst / "web" / a.name
        self.assertEqual(r["moved"], 1, r)
        self.assertEqual(target.read_bytes(), data)
        self.assertEqual(target.stat().st_mtime, mtime)
        self.assertEqual(replace.call_args.args, (str(target) + ".tmp", str(target)))
        self.assertTrue(fsync.called)
        self.assertFalse(a.exists())
        self.assertFalse(Path(str(target) + ".tmp").exists())
        self.assertEqual(seen[-1], len(data))

    def test_existing_target_is_skipped_and_source_kept(self):
        a = write_backup(self.src, "web", data=b"new")
        write_backup(self.dst, "web", a.name, b"old")
        r = fnlxc.migrate_backups(str(self.src), str(self.dst))
        self.assertEqual((r["moved"], len(r["skipped"]), r["failed"]), (0, 1, []))
        self.assertEqual(r["skipped"][0]["file"], f"web/{a.name}")
        self.assertTrue(a.exists())
        self.assertEqual((self.dst / "web" / a.name).read_bytes(), b"old")
        self.assertTrue((self.src / "web").is_dir())

    def test_failed_copy_keeps_source_and_continues(self):
        import errno
        bad = write_backup(self.src, "web", data=b"bad")
        good = write_backup(self.src, "db", data=b"good")
        def exdev(s, d):
            raise OSError(errno.EXDEV, "Invalid cross-device link")
        real_copy = fnlxc._copy_backup_file
        def copy(s, d, cb=None):
            if s == str(bad):
                Path(d + ".tmp").write_bytes(b"partial")
                raise OSError("磁盘已满")
            return real_copy(s, d, cb)
        with patch.object(fnlxc.os, "rename", side_effect=exdev), patch.object(fnlxc, "_copy_backup_file", side_effect=copy):
            r = fnlxc.migrate_backups(str(self.src), str(self.dst))
        self.assertEqual(r["moved"], 1)
        self.assertEqual([f["file"] for f in r["failed"]], [f"web/{bad.name}"])
        self.assertIn("磁盘已满", r["failed"][0]["reason"])
        self.assertTrue(bad.exists())
        self.assertFalse((self.dst / "web" / bad.name).exists())
        self.assertFalse(good.exists())
        self.assertTrue((self.dst / "db" / good.name).exists())
        self.assertTrue((self.src / "web").is_dir())

    def test_size_mismatch_removes_tmp_and_keeps_source(self):
        a = write_backup(self.src, "web", data=b"12345")
        target = self.dst / "web"
        target.mkdir()
        real_getsize = os.path.getsize
        with patch.object(fnlxc.os.path, "getsize", side_effect=lambda p: 1 if str(p).endswith(".tmp") else real_getsize(p)):
            with self.assertRaisesRegex(OSError, "大小不一致"):
                fnlxc._copy_backup_file(str(a), str(target / a.name))
        self.assertEqual(list(target.iterdir()), [])
        self.assertTrue(a.exists())

    def test_start_migration_validates_and_reports(self):
        write_backup(self.src, "web")
        start = fnlxc.start_backup_migration
        self.assertEqual(start(str(self.src), str(self.dst), str(self.root / "x"), run_async=False)[1], 400)
        self.assertEqual(start(str(self.src), str(self.root / "missing"), run_async=False)[1], 400)
        self.assertEqual(start(str(self.src), str(self.src / "web"), run_async=False)[1], 400)
        with patch.object(fnlxc, "_backup_migrate_running", True):
            self.assertEqual(start(str(self.src), str(self.dst), run_async=False)[1], 409)
        with patch.dict(fnlxc.backup_tasks, {"web": {"status": "running"}}):
            self.assertEqual(start(str(self.src), str(self.dst), run_async=False)[1], 409)
        self.assertFalse(fnlxc.backup_migration_running())
        ok, status, _ = start(str(self.src), str(self.dst), str(self.dst), run_async=False)
        self.assertEqual((ok, status), (True, 202))
        task = fnlxc.backup_migration_progress()
        self.assertEqual((task["status"], task["moved"], task["total"], task["running"]), ("done", 1, 1, False))
        self.assertFalse(fnlxc.backup_migration_running())

    def test_interrupted_migration_reports_interrupted(self):
        fnlxc._save_task("migrate", "backups", {"status": "running", "total": 3})
        with patch.object(fnlxc, "load_settings", return_value={"backup_path": str(self.dst)}):
            self.assertEqual(fnlxc.backup_migration_progress()["status"], "interrupted")

    def _interrupted_record(self, done=1):
        fnlxc._save_task("migrate", "backups", {
            "status": "running", "from": str(self.src), "to": str(self.dst), "started_at": 1,
            "total": 3, "done": done, "moved": done, "skipped": [], "failed": [], "current": "web/x"})

    def test_startup_marks_interrupted_and_cleans_tmp_precisely(self):
        good = write_backup(self.src, "web")
        tmp_ok = write_backup(self.dst, "web", good.name + ".tmp", b"partial")
        keep = [
            write_backup(self.dst, "web", "notes.txt.tmp"),                         # 非备份名
            write_backup(self.dst, "web", "01.02.03_2026-11-30_db.zfs.xz.tmp"),     # 容器名不符
            write_backup(self.dst, "web", good.name),                               # 正式文件
            write_backup(self.dst, "-bad", "01.02.03_2026-11-30_-bad.zfs.xz.tmp"),  # 非法容器目录
        ]
        (self.dst / "top.zfs.xz.tmp").write_bytes(b"z")                             # 不在容器子目录
        (self.dst / "web" / "02.00.00_2026-11-30_web.zfs.xz.tmp").mkdir()           # 目录不删
        self._interrupted_record()
        task = fnlxc.mark_interrupted_backup_migration()
        self.assertEqual(task["status"], "interrupted")
        self.assertEqual((task["from"], task["to"], task["done"], task["total"]), (str(self.src), str(self.dst), 1, 3))
        self.assertEqual(task["cleaned_tmp"], [f"web/{tmp_ok.name}"])
        self.assertFalse(tmp_ok.exists())
        for p in keep:
            self.assertTrue(p.exists(), p)
        self.assertTrue((self.dst / "top.zfs.xz.tmp").exists())
        self.assertTrue((self.dst / "web" / "02.00.00_2026-11-30_web.zfs.xz.tmp").is_dir())
        self.assertEqual(fnlxc._load_task("migrate", "backups")["status"], "interrupted")
        self.assertIsNone(fnlxc.mark_interrupted_backup_migration())     # 只处理一次
        with patch.object(fnlxc, "load_settings", return_value={"backup_path": str(self.dst)}):
            prog = fnlxc.backup_migration_progress()
        self.assertEqual((prog["status"], prog["remaining"], prog["current_backup_path"]), ("interrupted", 1, str(self.dst)))

    def test_resume_deletes_source_when_target_is_complete_copy(self):
        a = write_backup(self.src, "web", data=b"a" * 20)
        b = write_backup(self.src, "db", data=b"b" * 5)
        t = write_backup(self.dst, "web", a.name, b"a" * 20)       # 上次已复制完、未删源
        os.utime(t, (a.stat().st_atime, a.stat().st_mtime))
        self._interrupted_record()
        fnlxc.mark_interrupted_backup_migration()
        ok, status, _ = fnlxc.start_backup_migration(str(self.src), str(self.dst), str(self.dst), run_async=False)
        self.assertEqual((ok, status), (True, 202))
        task = fnlxc._load_task("migrate", "backups")
        self.assertEqual((task["status"], task["resumed"], task["moved"], task["skipped"]), ("done", True, 2, []))
        self.assertFalse(a.exists())
        self.assertFalse(b.exists())
        self.assertTrue((self.dst / "db" / b.name).exists())

    def test_non_resume_keeps_skipping_existing_target(self):
        a = write_backup(self.src, "web", data=b"a" * 20)
        t = write_backup(self.dst, "web", a.name, b"a" * 20)
        os.utime(t, (a.stat().st_atime, a.stat().st_mtime))
        r = fnlxc.migrate_backups(str(self.src), str(self.dst))
        self.assertEqual((r["moved"], len(r["skipped"])), (0, 1))
        self.assertTrue(a.exists())
        # 续传时大小不同也不删源
        t.write_bytes(b"different")
        r = fnlxc.migrate_backups(str(self.src), str(self.dst), resume=True)
        self.assertEqual((r["moved"], len(r["skipped"])), (0, 1))
        self.assertTrue(a.exists())

    def test_dismiss_clears_record(self):
        self._interrupted_record()
        fnlxc.mark_interrupted_backup_migration()
        with patch.object(fnlxc, "_backup_migrate_running", True):
            self.assertEqual(fnlxc.dismiss_backup_migration()[1], 409)
        self.assertEqual(fnlxc.dismiss_backup_migration()[:2], (True, 200))
        self.assertIsNone(fnlxc._load_task("migrate", "backups"))
        self.assertEqual(fnlxc.backup_migration_progress()["status"], "idle")


class CacheDirSettingTests(unittest.TestCase):
    """本地模板路径与备份路径同一套规则"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.lxc = self.root / "vol1" / "1000" / "lxc"
        p = patch.object(fnlxc, "storage_location_error", return_value=None)
        p.start()
        self.addCleanup(p.stop)

    def test_rules(self):
        self.assertIsNone(fnlxc.validate_cache_dir_setting(str(self.lxc / "template"), str(self.lxc)))
        self.assertIsNone(fnlxc.validate_cache_dir_setting(str(self.lxc / "template") + os.sep, str(self.lxc)))
        missing = self.root / "vol2" / "tpl"
        self.assertIn("本地模板路径不存在", fnlxc.validate_cache_dir_setting(str(missing), str(self.lxc)))
        self.assertFalse(missing.exists())
        afile = self.root / "afile"
        afile.write_text("x")
        self.assertIn("不是文件夹", fnlxc.validate_cache_dir_setting(str(afile), str(self.lxc)))
        missing.mkdir(parents=True)
        self.assertIsNone(fnlxc.validate_cache_dir_setting(str(missing), str(self.lxc)))
        with patch.object(fnlxc.os, "access", return_value=False):
            self.assertIn("不可写", fnlxc.validate_cache_dir_setting(str(missing), str(self.lxc)))

    def _ensure(self, cache):
        stubs = {"pwd": ModuleType("pwd"), "grp": ModuleType("grp")}
        stubs["pwd"].getpwnam = lambda n: SimpleNamespace(pw_uid=1000)
        stubs["grp"].getgrnam = lambda n: SimpleNamespace(gr_gid=100)
        chowned = []
        with patch.dict(sys.modules, stubs), patch.object(fnlxc, "fs_type_of", return_value=""), \
                patch.object(fnlxc.subprocess, "run") as run, \
                patch.object(fnlxc.os, "chown", side_effect=lambda p, u, g: chowned.append(os.path.normpath(p)), create=True):
            fnlxc.ensure_storage(pool="vol1", lxc_path=str(self.lxc), backup_path=str(self.lxc / "bak"),
                                 cache_dir=str(cache))
        acl = [os.path.normpath(c.args[0][-1]) for c in run.call_args_list if c.args and c.args[0][0] == "setfacl"]
        return chowned, acl

    def test_default_created_custom_untouched(self):
        default = self.lxc / "template"
        chowned, acl = self._ensure(default)
        self.assertTrue(default.is_dir())
        self.assertIn(os.path.normpath(default), chowned)
        self.assertIn(os.path.normpath(default), acl)
        custom = self.root / "vol2" / "模板"
        custom.mkdir(parents=True)
        chowned, acl = self._ensure(custom)
        self.assertNotIn(os.path.normpath(custom), chowned)
        self.assertNotIn(os.path.normpath(custom), acl)
        missing = self.root / "vol2" / "missing"
        self._ensure(missing)
        self.assertFalse(missing.exists())


class StorageLocationTests(unittest.TestCase):
    """自定义备份/模板路径必须位于 /volN/ 数据区（字符串规则，Windows 上不做 realpath）"""

    def test_location_rules(self):
        lxc = "/vol1/1000/lxc"
        err = lambda p: fnlxc.storage_location_error(p, lxc, "备份路径")
        for ok in ("/vol2/1000/备份", "/vol1/1000/bak2", "/vol10/share/x", "/vol1/1000/lxc/bak", "/vol2//a/./b/"):
            self.assertIsNone(err(ok), ok)
        for bad, why in (("/vol1", "根目录"), ("/vol1/", "根目录"), ("/vol1/@appdata/x", "系统目录"),
                         ("/vol2/@appcenter/lxcmanager", "系统目录"), ("/vol1/@apphome", "系统目录"),
                         ("/var/apps/lxcmanager/x", "/var/apps"), ("/tmp/x", "存储空间"), ("/etc", "存储空间"),
                         ("/vol1/../etc", "存储空间"), ("relative/x", "绝对路径"), ("/volx/a", "存储空间"),
                         ("/vol1/1000/lxc", "LXC 容器路径相同")):
            self.assertIn(why, err(bad) or "", bad)

    def test_inside_container_dir_is_rejected(self):
        # 容器目录的判定（config / rootfs 是否存在）单独打桩，路径解析保持真实
        with patch.object(fnlxc, "_resolve_host_path", side_effect=lambda p: __import__("posixpath").normpath(p) if str(p).startswith("/") else None), \
                patch.object(fnlxc, "_looks_like_container_dir", side_effect=lambda d: os.path.basename(d) == "homelab"):
            e = fnlxc.storage_location_error("/vol1/1000/lxc/homelab/bak", "/vol1/1000/lxc", "备份路径")
            self.assertIn("容器 homelab", e)
            self.assertIn("容器 .restore-x", fnlxc.storage_location_error("/vol1/1000/lxc/.restore-x/a", "/vol1/1000/lxc", "备份路径"))
            self.assertIsNone(fnlxc.storage_location_error("/vol1/1000/lxc/template", "/vol1/1000/lxc", "备份路径"))

class SafePathTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "bak"
        self.root.mkdir()

    def test_safe_file_under(self):
        f = write_backup(self.root, "web")
        path, code, err = fnlxc.safe_file_under(str(self.root), "web", f.name)
        self.assertEqual((path, code, err), (str(f), 200, None))
        for parts in (("..", f.name), ("web", "../x"), ("web", "a/b"), ("web", ""), ("web", ".hidden"),
                      ("web", "a\nb"), ("web", None)):
            self.assertEqual(fnlxc.safe_file_under(str(self.root), *parts)[1], 400, parts)
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "web", "01.02.03_2026-11-30_web2.zfs.xz")[1], 404)
        (self.root / "web" / "adir").mkdir()
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "web", "adir")[1], 400)
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "web", "new.tar.xz", must_exist=False)[1], 200)
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "x.tar.xz", pattern=fnlxc.TEMPLATE_FILENAME_RE)[1], 404)
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "x.txt", pattern=fnlxc.TEMPLATE_FILENAME_RE)[1], 400)

    def test_symlink_escape_rejected(self):
        outside = Path(self._tmp.name) / "outside"
        outside.mkdir()
        (outside / "01.02.03_2026-11-30_web.zfs.xz").write_bytes(b"secret")
        try:
            os.symlink(outside, self.root / "web", target_is_directory=True)
            os.symlink(outside / "01.02.03_2026-11-30_web.zfs.xz", self.root / "link.tar.xz")
        except (OSError, NotImplementedError):
            self.skipTest("当前环境不能创建符号链接")
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "web", "01.02.03_2026-11-30_web.zfs.xz")[1], 400)
        self.assertEqual(fnlxc.safe_file_under(str(self.root), "link.tar.xz", pattern=fnlxc.TEMPLATE_FILENAME_RE)[1], 400)

    def test_backup_filename_and_names(self):
        self.assertIsNotNone(fnlxc.parse_backup_filename("01.02.03_2026-11-30_web.zfs.xz"))
        for bad in ("01_2026_../../etc/x.zfs.xz", "01_2026_a/b.zfs.xz", "01.02.03_2026-11-30_web.zfs.xz\n",
                    "01.02.03_2026-11-30_-x.zfs.xz", "x_web.zfs.xz"):
            self.assertIsNone(fnlxc.parse_backup_filename(bad), bad)
        self.assertFalse(fnlxc.validate_container_name("web\n"))
        self.assertFalse(fnlxc.validate_container_name("../x"))
        self.assertTrue(fnlxc.validate_container_name("homelab"))
        self.assertTrue(fnlxc._valid_snap("snap_2026.11"))
        for bad in ("..", ".", "a..b", "a/b", "snap\n", ""):
            self.assertFalse(fnlxc._valid_snap(bad), bad)

    def test_template_url_and_mirror(self):
        url, err = fnlxc.proxmox_template_url("debian-12-standard_12.7-1_amd64.tar.zst")
        self.assertEqual((url, err), (fnlxc.PROXMOX_MIRROR + "debian-12-standard_12.7-1_amd64.tar.zst", None))
        self.assertIsNotNone(fnlxc.proxmox_template_url("debian.tar.zst", fnlxc.PROXMOX_MIRROR + "debian.tar.zst")[0])
        for f, u in (("../x.tar.zst", None), ("a/b.tar.zst", None), ("x.sh", None),
                     ("debian.tar.zst", "http://evil.example/debian.tar.zst"),
                     ("debian.tar.zst", "file:///etc/shadow")):
            self.assertIsNotNone(fnlxc.proxmox_template_url(f, u)[1], (f, u))
        for ok in ("https://mirrors.tuna.tsinghua.edu.cn/lxc-images", "http://192.168.1.2:8080/lxc-images/",
                   "https://images.linuxcontainers.org"):
            self.assertIsNone(fnlxc.validate_mirror_url(ok), ok)
        for bad in ("file:///etc", "ftp://x/y", "https://u:p@x/y", "https://x/y?q=1", "https://x/a b",
                    "https://x/\"a", "javascript:alert(1)", "", "https://x/y\n"):
            self.assertIsNotNone(fnlxc.validate_mirror_url(bad), bad)

    def test_open_nofollow_rejects_directory(self):
        f = self.root / "a.bin"
        f.write_bytes(b"ok")
        with fnlxc.open_nofollow(str(f)) as fh:
            self.assertEqual(fh.read(), b"ok")
        with self.assertRaises(OSError):
            fnlxc.open_nofollow(str(self.root))


HOMELAB_CONFIG = """lxc.rootfs.path = dir:/vol1/1000/lxc/homelab/rootfs
lxc.uts.name = homelab
lxc.include = /usr/share/lxc/config/common.conf
lxc.arch = linux64
lxc.net.0.type = veth
lxc.net.0.link = enp3s0-ovs
lxc.net.0.hwaddr = 00:16:3e:00:00:01
lxc.net.0.flags = up
lxc.net.0.name = eth0
lxc.net.0.ipv4.address = 192.168.1.130/24
lxc.net.0.ipv4.gateway = 192.168.1.1
lxc.start.auto = 0
lxc.start.delay = 2
lxc.tty.max = 1
lxc.apparmor.profile = unconfined
lxc.apparmor.allow_nesting = 1
lxc.mount.auto = proc:mixed sys:mixed cgroup:mixed
lxc.cgroup.devices.allow = a
lxc.environment = PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
lxc.cgroup2.memory.max = 4096M
lxc.cgroup2.memory.swap.max = 2048M
#container_order=0
"""


def editor_updates(text):
    """模拟前端 saveConfig：/^\\s*(\\w[\\w.]*)\\s*=\\s*(.+)\\s*$/ 逐行收集"""
    import re as _re
    out = {}
    for line in text.split("\n"):
        m = _re.match(r"^\s*(\w[\w.]*)\s*=\s*(.+)\s*$", line)
        if m:
            out[m.group(1).strip()] = m.group(2).strip()
    return out


class ConfigUpdateSecurityTests(unittest.TestCase):
    LXC = "/vol1/1000/lxc"

    def check(self, updates, existing=HOMELAB_CONFIG):
        return fnlxc.check_config_updates("homelab", existing.splitlines(True), updates, self.LXC)

    def test_homelab_config_saves_unchanged_and_with_normal_edits(self):
        ups = editor_updates(HOMELAB_CONFIG)
        self.assertIn("lxc.rootfs.path", ups)
        self.assertIsNone(self.check(ups))
        ups.update({"lxc.cgroup2.memory.max": "8192M", "lxc.start.auto": "1", "lxc.net.0.ipv4.address": "192.168.1.131/24"})
        self.assertIsNone(self.check(ups))

    def test_allowed_new_values(self):
        for k, v in (("lxc.mount.entry", "/vol2/1000/media mnt/media none bind,create=dir 0 0"),
                     ("lxc.mount.entry", "tmpfs tmp tmpfs defaults 0 0"),
                     ("lxc.rootfs.path", "dir:/vol1/1000/lxc/homelab/rootfs2"),
                     ("lxc.include", "/usr/share/lxc/config/nesting.conf"),
                     ("lxc.environment", "TZ=Asia/Shanghai")):
            self.assertIsNone(self.check({k: v}), (k, v))

    def test_rejected_values(self):
        for k, v, why in (
                ("lxc.hook.pre-start", "/bin/sh -c 'id > /tmp/x'", "lxc.hook"),
                ("lxc.hook.mount", "/tmp/x", "lxc.hook"),
                ("lxc.hook.autodev", "/tmp/x", "lxc.hook"),
                ("lxc.mount.fstab", "/etc/fstab", "fstab"),
                ("lxc.mount.entry", "/ mnt/host none bind 0 0", "存储空间数据区"),
                ("lxc.mount.entry", "/etc mnt/etc none bind 0 0", "存储空间数据区"),
                ("lxc.mount.entry", "/vol1/@appdata mnt/x none bind 0 0", "存储空间数据区"),
                ("lxc.mount.entry", "/vol1/../etc mnt/x none bind 0 0", "存储空间数据区"),
                ("lxc.mount.entry", "/vol1 mnt/x none bind 0 0", "存储空间数据区"),
                ("lxc.mount.entry", "etc mnt none bind 0 0", "不是绝对路径"),
                ("lxc.rootfs.path", "dir:/", "容器目录"),
                ("lxc.rootfs.path", "dir:/vol1/1000/lxc/other/rootfs", "容器目录"),
                ("lxc.rootfs.path", "dir:/vol1/1000/lxc/homelab/../other/rootfs", "容器目录"),
                ("lxc.rootfs.path", "overlay:/a:/b", "dir:"),
                ("lxc.include", "/etc/lxc/evil.conf", "/usr/share/lxc/config"),
                ("lxc.include", "/usr/share/lxc/config/../../../tmp/x", "/usr/share/lxc/config"),
                ("lxc.apparmor.profile", "lxc-container-default", "安全敏感"),
                ("lxc.cgroup.devices.allow", "c 1:1 rwm", "安全敏感"),
                ("lxc.cap.drop", "", "安全敏感"),
                ("foo", "bar", "键名")):
            err = self.check({k: v})
            self.assertIsNotNone(err, (k, v))
            self.assertIn(why, err, (k, v))
            self.assertIn(k, err)        # 指出是哪一行


@unittest.skipUnless(getattr(fnlxc, "HAS_AIOHTTP", False), "需要 aiohttp")
class ConfigEditorDiffTests(unittest.TestCase):
    BASE = ("lxc.rootfs.path = dir:{root}/rootfs\n"
            "lxc.uts.name = ct\n"
            "lxc.include = /usr/share/lxc/config/common.conf\n"
            "lxc.mount.entry = /vol1/1000/a mnt/a none bind 0 0\n"
            "lxc.cgroup2.memory.max = 512M")          # 末行故意不带换行

    def _run(self, payload, running=False):
        from aiohttp import web
        from aiohttp.test_utils import TestClient, TestServer
        calls = []

        async def fake_lxc(cmd, args, timeout=30):
            calls.append(cmd)
            return {"code": 0, "stdout": "State: RUNNING" if running and cmd == "info" else "State: STOPPED", "stderr": ""}

        async def go():
            app = web.Application()
            fnlxc.setup_routes(app)
            async with TestClient(TestServer(app)) as client:
                r = await client.put("/api/lxc/ct/config", json=payload)
                return r.status, await r.json()
        with tempfile.TemporaryDirectory() as t:
            ct = Path(t) / "ct"
            (ct / "rootfs").mkdir(parents=True)
            cfg = ct / "config"
            cfg.write_text(self.BASE.format(root=ct), encoding="utf-8")
            with patch.object(fnlxc, "LXC_PATH", t), patch.object(fnlxc, "async_run_lxc", side_effect=fake_lxc):
                status, body = asyncio.run(go())
            return status, body, cfg.read_text(encoding="utf-8"), calls

    def test_no_change_does_not_restart(self):
        status, body, _, calls = self._run({"updates": {"lxc.uts.name": "ct"}, "adds": [], "removes": []}, running=True)
        self.assertEqual(status, 200)
        self.assertFalse(body["data"]["changed"])
        self.assertNotIn("stop", calls)

    def test_remove_add_and_update(self):
        status, body, text, _ = self._run({
            "updates": {"lxc.cgroup2.memory.max": "1G"},
            "adds": [{"key": "lxc.mount.entry", "value": "/vol2/1000/b mnt/b none bind 0 0"}],
            "removes": [{"key": "lxc.mount.entry", "value": "/vol1/1000/a mnt/a none bind 0 0"}],
        })
        self.assertEqual(status, 200, body)
        self.assertNotIn("/vol1/1000/a", text)
        self.assertIn("lxc.mount.entry = /vol2/1000/b mnt/b none bind 0 0\n", text)
        self.assertIn("lxc.cgroup2.memory.max = 1G\n", text)
        self.assertNotIn("1Glxc", text)

    def test_add_is_security_checked_and_rootfs_not_removable(self):
        status, body, text, _ = self._run({"adds": [{"key": "lxc.hook.pre-start", "value": "/bin/sh"}]})
        self.assertEqual(status, 400)
        self.assertIn("lxc.hook", body["error"])
        status, body, _, _ = self._run({"removes": [{"key": "lxc.rootfs.path", "value": "x"}]})
        self.assertEqual(status, 400)


class AdminGuardTests(unittest.TestCase):
    def setUp(self):
        p = patch.object(fnlxc, "_trim_header_logged", 0)
        p.start()
        self.addCleanup(p.stop)

    def test_isadmin_values(self):
        for v in ("1", "true", "True", "yes", " 1 "):
            self.assertTrue(fnlxc.trim_request_is_admin({"X-Trim-Isadmin": v}), v)
        for v in ("0", "false", "False", "no", "", "TRUE", "admin"):
            self.assertFalse(fnlxc.trim_request_is_admin({"X-Trim-Isadmin": v}), v)
        self.assertTrue(fnlxc.trim_request_is_admin({}))                       # 本机直连 socket
        self.assertTrue(fnlxc.trim_request_is_admin({"x-trim-userid": "1001"}))  # 没有 isadmin 头
        self.assertFalse(fnlxc.trim_request_is_admin({"x-trim-isadmin": "0"}))  # 头名大小写不敏感

    def test_guard_paths(self):
        deny = {"X-Trim-Isadmin": "0", "X-Trim-Userid": "1001"}
        gw = fnlxc.GATEWAY_PREFIX
        for p in ("/api/lxc/list", gw + "/api/settings", "/api/lxc/web/terminal", "/api"):
            self.assertTrue(fnlxc.admin_guard_denies(p, deny), p)
            self.assertFalse(fnlxc.admin_guard_denies(p, {"X-Trim-Isadmin": "1"}), p)
            self.assertFalse(fnlxc.admin_guard_denies(p, {}), p)
        for p in (gw + "/", gw + "/app.js", "/apix", gw + "/apiary"):
            self.assertFalse(fnlxc.admin_guard_denies(p, deny), p)

    def test_header_log_limited_and_no_sensitive_values(self):
        h = {"X-Trim-Userid": "1001", "X-Trim-Isadmin": "1", "X-Trim-Username": "alice",
             "X-Trim-Token": "SECRET-TOKEN", "Cookie": "sid=SECRET"}
        with self.assertLogs(fnlxc.logger, "INFO") as logs:
            for _ in range(5):
                fnlxc.log_trim_headers_once(h)
            self.assertFalse(fnlxc.log_trim_headers_once({"Cookie": "x"}))
        lines = [r for r in logs.output if "网关请求头检查" in r]
        self.assertEqual(len(lines), 3)
        self.assertIn("x-trim-isadmin", lines[0])
        self.assertIn("x-trim-token", lines[0])
        self.assertIn("'1'", lines[0])
        for line in lines:
            self.assertNotIn("SECRET", line)
            self.assertNotIn("alice", line)

    def test_terminal_identity(self):
        self.assertEqual(fnlxc.terminal_session_identity({"X-Trim-Isadmin": "1", "X-Trim-Userid": "1000"}), (True, "1000"))
        self.assertEqual(fnlxc.terminal_session_identity({"X-Trim-Isadmin": "0", "X-Trim-Userid": "1001"}), (False, "1001"))
        self.assertEqual(fnlxc.terminal_session_identity({}), (True, "local"))
        self.assertEqual(fnlxc.terminal_session_identity({"X-Trim-Isadmin": "1", "X-Trim-Userid": "a b\n"}), (True, "?"))

    @unittest.skipUnless(fnlxc.HAS_AIOHTTP, "需要 aiohttp")
    def test_middleware_returns_403_json(self):
        async def run():
            called = []

            async def handler(req):
                called.append(1)
                return fnlxc.web.json_response({"success": True})
            req = SimpleNamespace(path="/api/lxc/list", method="GET", headers={"X-Trim-Isadmin": "0"})
            resp = await fnlxc.admin_guard_middleware(req, handler)
            self.assertEqual(resp.status, 403)
            self.assertIn(fnlxc.ADMIN_ONLY_MSG, json.loads(resp.text)["error"])
            self.assertEqual(called, [])
            req.headers = {"X-Trim-Isadmin": "1"}
            self.assertEqual((await fnlxc.admin_guard_middleware(req, handler)).status, 200)
        asyncio.run(run())

    def test_socket_permissions(self):
        with patch.object(fnlxc, "_is_root", return_value=True), \
                patch.object(fnlxc.os, "chown", create=True) as chown, patch.object(fnlxc.os, "chmod") as chmod:
            fnlxc.secure_socket_permissions("/x.sock")
        chown.assert_called_once_with("/x.sock", 0, 0)
        chmod.assert_called_once_with("/x.sock", 0o660)
        main_sh = (Path(__file__).resolve().parents[1] / "cmd" / "main").read_text(encoding="utf-8")
        self.assertNotIn("chmod 666", main_sh)
        self.assertIn("chmod 660", main_sh)


class UnprivilegedContainerTests(unittest.TestCase):
    """无特权容器：subid 段分配、模板解压、宿主写入文件的属主、克隆/恢复保持无特权"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)

    def test_existing_root_range_is_reused_without_writing(self):
        f = self.root / "subuid"
        f.write_text("llleeeqi:100000:65536\nroot:362144:65536\n", encoding="utf-8")
        self.assertEqual(fnlxc.ensure_root_subid(str(f)), 362144)
        self.assertEqual(f.read_text(encoding="utf-8"), "llleeeqi:100000:65536\nroot:362144:65536\n")

    def test_missing_root_range_is_appended_after_all_ranges(self):
        f = self.root / "subuid"
        f.write_text("a:100000:65536\nb:300000:65536\nroot:50000:1000", encoding="utf-8")
        self.assertEqual(fnlxc.ensure_root_subid(str(f)), 365536)
        self.assertEqual(f.read_text(encoding="utf-8").splitlines()[-1], "root:365536:65536")
        self.assertEqual(fnlxc.ensure_root_subid(str(f)), 365536)
        self.assertEqual(f.read_text(encoding="utf-8").count("root:365536"), 1)

    def test_missing_file_gets_default_range(self):
        f = self.root / "subgid"
        self.assertEqual(fnlxc.ensure_root_subid(str(f)), 100000)
        self.assertEqual(f.read_text(encoding="utf-8"), "root:100000:65536\n")

    def test_owner_parsed_from_config_and_privileged_default(self):
        cfg = "lxc.idmap = u 0 362144 65536\nlxc.idmap = g 0 400000 65536\n"
        self.assertEqual(fnlxc.owner_from_config_text(cfg), fnlxc.RootfsOwner(362144, 400000))
        self.assertFalse(fnlxc.owner_from_config_text("lxc.apparmor.profile = unconfined\n").unprivileged)

    def test_minimal_config_keeps_unprivileged_mapping(self):
        text = fnlxc.minimal_container_config("ct", "/r", fnlxc.RootfsOwner(362144, 362144))
        self.assertIn("lxc.idmap = u 0 362144 65536\n", text)
        self.assertIn("lxc.idmap = g 0 362144 65536\n", text)
        self.assertIn("lxc.apparmor.profile = generated\n", text)
        self.assertIn("lxc.apparmor.allow_nesting = 1\n", text)
        self.assertNotIn("unconfined", text)
        priv = fnlxc.minimal_container_config("ct", "/r", fnlxc.RootfsOwner())
        self.assertIn("lxc.apparmor.profile = unconfined\n", priv)
        self.assertNotIn("lxc.idmap", priv)

    def test_owner_from_rootfs_detects_shifted_root(self):
        st = lambda uid, gid: SimpleNamespace(st_uid=uid, st_gid=gid)
        with patch.object(fnlxc.os, "stat", return_value=st(362144, 362144)):
            self.assertEqual(fnlxc.owner_from_rootfs("/r"), fnlxc.RootfsOwner(362144, 362144))
        with patch.object(fnlxc.os, "stat", return_value=st(0, 0)):
            self.assertFalse(fnlxc.owner_from_rootfs("/r").unprivileged)
        with patch.object(fnlxc.os, "stat", return_value=st(1000, 1000)):
            self.assertFalse(fnlxc.owner_from_rootfs("/r").unprivileged)

    def test_fix_changes_only_unmapped_ids(self):
        owner = fnlxc.RootfsOwner(362144, 362144)
        cases = [((0, 0), (362144, 362144)),              # 宿主 root 写入 → 容器 root
                 ((362144 + 33, 0), (362144 + 33, 362144)),  # 容器内 www-data 保留
                 ((362144 + 33, 362144 + 42), None)]       # 全部在范围内 → 不改
        for (uid, gid), expected in cases:
            with patch.object(fnlxc.os, "lstat", return_value=SimpleNamespace(st_uid=uid, st_gid=gid)), \
                    patch.object(fnlxc.os, "chown", create=True) as chown:
                self.assertEqual(owner.fix("/p"), expected is not None)
            if expected:
                chown.assert_called_once_with("/p", *expected, follow_symlinks=False)
            else:
                chown.assert_not_called()

    def test_fix_rootfs_owners_walks_new_parents_and_skips_privileged(self):
        rootfs = self.root / "rootfs"
        (rootfs / "root" / ".ssh").mkdir(parents=True)
        (rootfs / "root" / ".ssh" / "authorized_keys").write_text("k", encoding="utf-8")
        fixed = []
        owner = fnlxc.RootfsOwner(362144, 362144)
        with patch.object(fnlxc.RootfsOwner, "fix", lambda self, p: fixed.append(p)):
            fnlxc.fix_rootfs_owners(str(rootfs), owner, ["root/.ssh/authorized_keys", "etc/missing"])
            self.assertEqual([os.path.relpath(p, rootfs) for p in fixed],
                             ["root", os.path.join("root", ".ssh"), os.path.join("root", ".ssh", "authorized_keys")])
            fixed.clear()
            fnlxc.fix_rootfs_owners(str(rootfs), fnlxc.RootfsOwner(), ["root/.ssh/authorized_keys"])
            self.assertEqual(fixed, [])

    def test_template_extracted_inside_user_namespace(self):
        tpl = self.root / "debian-13-standard_13.1-2_amd64.tar.zst"
        tpl.write_bytes(b"tar")
        rootfs = self.root / "rootfs"
        rootfs.mkdir()
        owner = fnlxc.RootfsOwner(362144, 400000)
        seen = {}

        def run(cmd, stdin=None, cwd=None, **kw):
            seen.update(cmd=cmd, cwd=cwd, data=stdin.read())
            return subprocess.CompletedProcess(cmd, 0, "", "")
        with patch.object(fnlxc.shutil, "which", return_value="/usr/bin/lxc-usernsexec"), \
                patch.object(fnlxc.os, "chown", create=True) as chown, \
                patch.object(fnlxc.subprocess, "run", side_effect=run):
            self.assertEqual(fnlxc.extract_template_unprivileged(str(tpl), str(rootfs), owner), (True, ""))
        chown.assert_called_once_with(str(rootfs), 362144, 400000)
        cmd = seen["cmd"]
        self.assertEqual(cmd[:6], ["/usr/bin/lxc-usernsexec", "-m", "u:0:362144:65536", "-m", "g:0:400000:65536", "--"])
        self.assertIn("--zstd", cmd)
        self.assertIn("--numeric-owner", cmd)
        self.assertIn("--xattrs-include=security.capability", cmd)
        self.assertIn("--exclude=./dev/*", cmd)
        self.assertEqual(cmd[-2:], ["-f", "-"])
        self.assertNotIn("-C", cmd)
        self.assertEqual((seen["cwd"], seen["data"]), (str(rootfs), b"tar"))

    def test_extraction_refuses_without_usernsexec_and_reports_tar_error(self):
        owner = fnlxc.RootfsOwner(362144, 362144)
        with patch.object(fnlxc.shutil, "which", return_value=None):
            ok, msg = fnlxc.extract_template_unprivileged("/t.tar.xz", "/r", owner)
        self.assertFalse(ok)
        self.assertIn("lxc-usernsexec", msg)
        tpl = self.root / "t.tar.xz"
        tpl.write_bytes(b"x")
        fail = subprocess.CompletedProcess([], 2, "", "tar: Cannot open: Permission denied")
        with patch.object(fnlxc.shutil, "which", return_value="/usr/bin/lxc-usernsexec"), \
                patch.object(fnlxc.os, "chown", create=True), \
                patch.object(fnlxc.subprocess, "run", return_value=fail):
            ok, msg = fnlxc.extract_template_unprivileged(str(tpl), str(self.root), owner)
        self.assertFalse(ok)
        self.assertIn("Permission denied", msg)

    def test_template_host_keys_are_replaced_and_owned_by_container_root(self):
        ssh = self.root / "rootfs" / "etc" / "ssh"
        ssh.mkdir(parents=True)
        (ssh / "ssh_host_rsa_key").write_text("shared", encoding="utf-8")
        (ssh / "sshd_config").write_text("", encoding="utf-8")

        def keygen(cmd, **kw):
            self.assertEqual(cmd, ["ssh-keygen", "-A", "-f", str(self.root / "rootfs")])
            for n in ("ssh_host_ed25519_key", "ssh_host_ed25519_key.pub"):
                (ssh / n).write_text("new", encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, "", "")
        fixed, modes = [], {}
        with patch.object(fnlxc.subprocess, "run", side_effect=keygen), \
                patch.object(fnlxc.RootfsOwner, "fix", lambda self, p: fixed.append(os.path.basename(p))), \
                patch.object(fnlxc.os, "chmod", side_effect=lambda p, m: modes.__setitem__(os.path.basename(p), m)):
            self.assertTrue(fnlxc.regenerate_ssh_host_keys(str(self.root / "rootfs"), fnlxc.RootfsOwner(100000, 100000)))
        self.assertFalse((ssh / "ssh_host_rsa_key").exists())
        self.assertTrue((ssh / "sshd_config").exists())
        self.assertEqual(sorted(fixed), ["ssh_host_ed25519_key", "ssh_host_ed25519_key.pub"])
        self.assertEqual(modes, {"ssh_host_ed25519_key": 0o600, "ssh_host_ed25519_key.pub": 0o644})

    def _make_tar(self, entries):
        import io, tarfile
        path = self.root / "tpl.tar"
        with tarfile.open(path, "w") as tar:
            for name, kind, mode in entries:
                info = tarfile.TarInfo(name)
                info.mode = mode
                if kind == "dir":
                    info.type = tarfile.DIRTYPE
                    tar.addfile(info)
                elif kind == "sym":
                    info.type = tarfile.SYMTYPE
                    info.linkname = "/etc"
                    tar.addfile(info)
                else:
                    tar.addfile(info, io.BytesIO(b""))
        return path

    def test_template_modes_are_reapplied_after_extraction(self):
        tpl = self._make_tar([
            ("./", "dir", 0o755), ("./root", "dir", 0o700),
            ("./etc/ssh/ssh_host_ed25519_key", "file", 0o600),
            ("./usr/bin/su", "file", 0o4755), ("./link", "sym", 0o777),
            ("./dev/null", "file", 0o666), ("../escape", "file", 0o600),
            ("./missing", "file", 0o600),
        ])
        rootfs = self.root / "rootfs"
        for d in ("root", "etc/ssh", "usr/bin", "dev"):
            (rootfs / d).mkdir(parents=True, exist_ok=True)
        for f in ("etc/ssh/ssh_host_ed25519_key", "usr/bin/su", "dev/null"):
            (rootfs / f).write_text("", encoding="utf-8")
        calls = {}
        real_lstat = os.lstat

        def lstat(p):
            real_lstat(p)  # 不存在时照常抛 FileNotFoundError
            return SimpleNamespace(st_mode=stat.S_IFREG | 0o755)  # 模拟 trimacl：全部是 0755
        with patch.object(fnlxc.os, "lstat", side_effect=lstat), \
                patch.object(fnlxc.os, "chmod", side_effect=lambda p, m: calls.__setitem__(os.path.relpath(p, rootfs), m)):
            ok, n = fnlxc.restore_template_modes(str(tpl), str(rootfs))
        self.assertTrue(ok)
        self.assertEqual(calls, {"root": 0o700,
                                 os.path.join("etc", "ssh", "ssh_host_ed25519_key"): 0o600,
                                 os.path.join("usr", "bin", "su"): 0o4755})
        self.assertEqual(n, 3)

    def test_written_files_get_explicit_modes_parent_first(self):
        rootfs = self.root / "rootfs"
        (rootfs / "root" / ".ssh").mkdir(parents=True)
        (rootfs / "root" / ".ssh" / "authorized_keys").write_text("k", encoding="utf-8")
        (rootfs / "etc").mkdir()
        (rootfs / "etc" / "resolv.conf").write_text("", encoding="utf-8")
        calls = []
        with patch.object(fnlxc.os, "lstat", return_value=SimpleNamespace(st_mode=stat.S_IFREG | 0o755)), \
                patch.object(fnlxc.os, "chmod", side_effect=lambda p, m: calls.append((os.path.relpath(p, rootfs), m))):
            fnlxc.apply_written_modes(str(rootfs), ["root/.ssh/authorized_keys", "etc/resolv.conf", "etc/missing"])
        self.assertEqual(calls, [(os.path.join("root", ".ssh"), 0o700),
                                 (os.path.join("root", ".ssh", "authorized_keys"), 0o600),
                                 (os.path.join("etc", "resolv.conf"), 0o644)])

    def _lxcfs(self, states):
        calls = []

        def systemctl(*args, timeout=30):
            calls.append(args)
            if args[0] in ("is-active", "is-enabled"):
                return (0 if states[args[0]] else 3), "", ""
            if args[:2] == ("enable", "--now"):
                states.update(states.get("after_enable", {}))
                return (0 if states["is-active"] else 1), "", states.get("enable_err", "")
            return 0, "status text", ""
        with patch.object(fnlxc.shutil, "which", return_value="/usr/bin/x"), \
                patch.object(fnlxc.os.path, "isfile", return_value=True), \
                patch.object(fnlxc, "_systemctl", side_effect=systemctl), \
                patch.object(fnlxc.logger, "disabled", True):
            return fnlxc.ensure_lxcfs(), calls

    def test_lxcfs_running_is_left_alone(self):
        st, calls = self._lxcfs({"is-active": True, "is-enabled": True})
        self.assertTrue(st["active"] and st["enabled"])
        self.assertNotIn(("enable", "--now", "lxcfs"), calls)

    def test_lxcfs_stopped_is_enabled_and_started(self):
        st, calls = self._lxcfs({"is-active": False, "is-enabled": False,
                                 "after_enable": {"is-active": True, "is-enabled": True}})
        self.assertIn(("enable", "--now", "lxcfs"), calls)
        self.assertTrue(st["active"] and st["enabled"])
        self.assertEqual(st["error"], "")

    def test_lxcfs_start_failure_is_reported(self):
        st, _ = self._lxcfs({"is-active": False, "is-enabled": False, "enable_err": "fuse: device not found"})
        self.assertFalse(st["active"])
        self.assertIn("fuse", st["error"])
        self.assertTrue(fnlxc.LXCFS_STATUS["checked"])

    def test_after_create_keeps_generated_profile_for_unprivileged(self):
        cfg = self.root / "config"
        for text, expected in (("lxc.idmap = u 0 362144 65536\nlxc.apparmor.profile = generated\n", "generated"),
                               ("lxc.apparmor.profile = generated\n", "unconfined")):
            cfg.write_text(text, encoding="utf-8")
            with patch.object(fnlxc, "get_container_config_path", return_value=str(cfg)), \
                    patch.object(fnlxc, "ensure_lxc_symlink"), \
                    patch.object(fnlxc, "write_container_network_config_by_type"), \
                    patch.object(fnlxc, "write_container_network_config"):
                fnlxc._after_create("ct")
            self.assertIn(f"lxc.apparmor.profile = {expected}\n", cfg.read_text(encoding="utf-8"))


class DevicePassthroughTests(unittest.TestCase):
    """设备直通：核显 / TUN / FUSE 的配置读写与核显 ACL"""

    DEVS = {"/dev/net/tun": (10, 200), "/dev/fuse": (10, 229), "/dev/dri/renderD128": (226, 128)}

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.cfg = self.root / "config"
        self.cfg.write_text("lxc.uts.name = ct\nlxc.idmap = u 0 100000 65536\nlxc.idmap = g 0 100000 65536\n"
                            "lxc.mount.entry = /vol1/data mnt/data none bind 0 0\n", encoding="utf-8")
        st = SimpleNamespace(st_mode=stat.S_IFCHR | 0o666, st_gid=0)
        for p in [patch.object(fnlxc, "_char_device", side_effect=lambda path: (*self.DEVS[path], st) if path in self.DEVS else None),
                  patch.object(fnlxc, "get_container_config_path", return_value=str(self.cfg)),
                  patch.object(fnlxc.logger, "disabled", True)]:
            p.start()
            self.addCleanup(p.stop)

    def test_enable_writes_marked_lines_and_keeps_other_config(self):
        ok, err, state = fnlxc.set_container_devices("ct", {"gpu": "renderD128", "tun": True, "fuse": False})
        self.assertTrue(ok, err)
        self.assertEqual(state, {"gpu": "renderD128", "tun": True, "fuse": False})
        text = self.cfg.read_text(encoding="utf-8")
        self.assertIn("lxc.cgroup2.devices.allow = c 10:200 rwm\n", text)
        self.assertIn("lxc.mount.entry = /dev/net/tun dev/net/tun none bind,optional,create=file\n", text)
        self.assertIn("lxc.cgroup2.devices.allow = c 226:128 rwm\n", text)
        self.assertIn("lxc.mount.entry = /dev/dri/renderD128 dev/dri/renderD128 none bind,optional,create=file\n", text)
        self.assertIn("lxc.mount.entry = /vol1/data mnt/data none bind 0 0\n", text)
        self.assertNotIn("/dev/fuse", text)

    def test_disable_removes_only_device_lines_and_is_idempotent(self):
        fnlxc.set_container_devices("ct", {"gpu": "renderD128", "tun": True, "fuse": True})
        fnlxc.set_container_devices("ct", {"gpu": "renderD128", "tun": True, "fuse": True})
        text = self.cfg.read_text(encoding="utf-8")
        self.assertEqual(text.count("/dev/net/tun dev/net/tun"), 1)
        ok, _, state = fnlxc.set_container_devices("ct", {"gpu": "", "tun": False, "fuse": False})
        self.assertTrue(ok)
        self.assertEqual(state, {"gpu": "", "tun": False, "fuse": False})
        text = self.cfg.read_text(encoding="utf-8")
        self.assertNotIn("fnlxc-device", text)
        self.assertNotIn("devices.allow", text)
        self.assertIn("lxc.mount.entry = /vol1/data mnt/data none bind 0 0\n", text)
        self.assertIn("lxc.idmap = g 0 100000 65536\n", text)

    def test_unknown_or_missing_devices_are_rejected(self):
        before = self.cfg.read_text(encoding="utf-8")
        for wanted in ({"gpu": "../../etc/passwd"}, {"gpu": "renderD129"}):
            ok, err, _ = fnlxc.set_container_devices("ct", wanted)
            self.assertFalse(ok)
        self.assertEqual(self.cfg.read_text(encoding="utf-8"), before)

    def test_manual_mount_entry_is_recognised(self):
        state = fnlxc.container_devices_from_lines(["lxc.mount.entry = /dev/fuse dev/fuse none bind,create=file\n"])
        self.assertEqual(state, {"gpu": "", "tun": False, "fuse": True})

    def test_acl_adds_group_entry_and_mask(self):
        import struct as st
        raw = fnlxc.acl_with_group(None, 0o660, 100993)

        def entries(b):
            return [st.unpack_from("<HHI", b, o) for o in range(4, len(b), 8)]
        e = entries(raw)
        U = 0xFFFFFFFF
        self.assertEqual(e, [(0x01, 6, U), (0x04, 6, U), (0x08, 6, 100993), (0x10, 6, U), (0x20, 0, U)])
        # 再加一个组：保留原有条目
        e2 = entries(fnlxc.acl_with_group(raw, 0o660, 100044))
        self.assertIn((0x08, 6, 100993), e2)
        self.assertIn((0x08, 6, 100044), e2)

    def test_gpu_acl_uses_container_render_gid_shifted(self):
        rootfs = self.root / "rootfs"
        (rootfs / "etc").mkdir(parents=True)
        (rootfs / "etc" / "group").write_text("root:x:0:\nvideo:x:44:\nrender:x:993:\n", encoding="utf-8")
        fnlxc.set_container_devices("ct", {"gpu": "renderD128"})
        with patch.object(fnlxc, "get_container_rootfs", return_value=str(rootfs)), \
                patch.object(fnlxc, "grant_device_group", return_value=(True, "")) as grant:
            self.assertEqual(fnlxc.apply_container_gpu_acl("ct"), "")
        grant.assert_called_once_with("/dev/dri/renderD128", 100000 + 993)

    def test_gpu_acl_skipped_when_not_enabled(self):
        with patch.object(fnlxc, "grant_device_group") as grant:
            self.assertEqual(fnlxc.apply_container_gpu_acl("ct"), "")
        grant.assert_not_called()


if __name__ == "__main__":
    unittest.main()
