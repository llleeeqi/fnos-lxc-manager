import asyncio
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from types import ModuleType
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


if __name__ == "__main__":
    unittest.main()
