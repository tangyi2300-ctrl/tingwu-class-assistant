"""Installer policies against isolated filesystem trees and injected failures.

These tests never invoke an installer, helper, launchctl, permissions, or audio.
"""
import hashlib
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from install_support import (  # noqa: E402
    FileSystem,
    FileTransaction,
    InstallSafetyError,
    MacProcesses,
    apply_installation,
    install_versioned_candidate,
    previous_recorder,
    preserved_environment,
    validate_idle_status,
)


class IdlePolicyTests(unittest.TestCase):
    now = 1_000_000

    def snapshot(self, **extra):
        return {"pid": 12345, "updatedAt": self.now, "recording": False, **extra}

    def test_fresh_install_without_status_is_allowed(self):
        validate_idle_status(None, existing=False, now_ms=self.now)

    def test_existing_install_without_status_is_unknown(self):
        with self.assertRaises(InstallSafetyError):
            validate_idle_status(None, existing=True, now_ms=self.now)

    def test_fresh_idle_and_explicit_terminal_active_states_are_allowed(self):
        validate_idle_status(self.snapshot(), existing=True, now_ms=self.now)
        for state in ("saved", "interrupted", "failed"):
            with self.subTest(state=state):
                validate_idle_status(
                    self.snapshot(active={"id": "finished", "status": state}),
                    existing=True,
                    now_ms=self.now,
                )

    def test_live_recording_is_rejected_even_when_heartbeat_is_fresh(self):
        with self.assertRaises(InstallSafetyError):
            validate_idle_status(
                self.snapshot(recording=True, active={"id": "live", "status": "recording"}),
                existing=True,
                now_ms=self.now,
            )

    def test_starting_recording_and_unknown_active_states_are_rejected(self):
        for active in ({"status": "starting"}, {"status": "recording"}, {"status": "unknown"}, {}):
            with self.subTest(active=active), self.assertRaises(InstallSafetyError):
                validate_idle_status(self.snapshot(active=active), existing=True, now_ms=self.now)

    def test_stale_and_invalid_heartbeats_are_rejected(self):
        for updated in (self.now - 6001, None, "unknown", float("nan"), float("inf")):
            with self.subTest(updated=updated), self.assertRaises(InstallSafetyError):
                validate_idle_status(self.snapshot(updatedAt=updated), existing=True, now_ms=self.now)

    def test_unknown_recording_flag_is_not_assumed_idle(self):
        state = self.snapshot()
        del state["recording"]
        with self.assertRaises(InstallSafetyError):
            validate_idle_status(state, existing=True, now_ms=self.now)


class CandidateTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="tingwu-install-policy-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.staged = self.root / "staging" / "听课搭子录音.app"
        self.native = self.root / "installed" / "native"
        (self.staged / "Contents" / "MacOS").mkdir(parents=True)
        (self.staged / "Contents" / "Resources").mkdir()
        self.executable = self.staged / "Contents" / "MacOS" / "recorder"
        self.executable.write_bytes(b"synthetic non-executable recorder bytes")
        self.info = {
            "CFBundleIdentifier": "com.tangyi.tingwuclassassistant.recorder.v2",
            "CFBundleVersion": "0.21.0",
            "CFBundleShortVersionString": "0.21.0",
            "CFBundleExecutable": "recorder",
        }
        (self.staged / "Contents" / "Info.plist").write_bytes(plistlib.dumps(self.info))
        (self.staged / "Contents" / "Resources" / "policy.txt").write_text("staged resource")

    def test_candidate_is_installed_in_immutable_version_directory_and_legacy_is_untouched(self):
        legacy = self.native / "听课搭子录音.app" / "Contents" / "MacOS" / "recorder"
        legacy.parent.mkdir(parents=True)
        legacy.write_bytes(b"existing signed legacy helper")
        original_inode = legacy.stat().st_ino
        candidate = install_versioned_candidate(self.staged, self.native)
        expected = self.native / "versions" / "0.21.0" / "听课搭子录音.app"
        self.assertEqual(Path(candidate["appPath"]), expected)
        self.assertEqual(candidate["version"], "0.21.0")
        self.assertEqual(candidate["bundleIdentifier"], self.info["CFBundleIdentifier"])
        self.assertEqual(candidate["sha256"], hashlib.sha256(self.executable.read_bytes()).hexdigest())
        self.assertEqual((expected / "Contents" / "MacOS" / "recorder").read_bytes(), self.executable.read_bytes())
        self.assertEqual(legacy.read_bytes(), b"existing signed legacy helper")
        self.assertEqual(legacy.stat().st_ino, original_inode)

    def test_identical_version_is_reused_without_replacing_existing_binary(self):
        first = install_versioned_candidate(self.staged, self.native)
        executable = Path(first["appPath"]) / "Contents" / "MacOS" / "recorder"
        inode = executable.stat().st_ino
        second = install_versioned_candidate(self.staged, self.native)
        self.assertEqual(second["sha256"], first["sha256"])
        self.assertEqual(executable.stat().st_ino, inode)

    def test_same_version_different_binary_cannot_overwrite_existing_bundle(self):
        first = install_versioned_candidate(self.staged, self.native)
        installed = Path(first["appPath"]) / "Contents" / "MacOS" / "recorder"
        original = installed.read_bytes()
        self.executable.write_bytes(b"changed binary, identical helper version")
        with self.assertRaises(InstallSafetyError):
            install_versioned_candidate(self.staged, self.native)
        self.assertEqual(installed.read_bytes(), original)

    def test_same_binary_but_changed_signed_resources_also_cannot_overwrite_bundle(self):
        first = install_versioned_candidate(self.staged, self.native)
        resource = Path(first["appPath"]) / "Contents" / "Resources" / "policy.txt"
        (self.staged / "Contents" / "Resources" / "policy.txt").write_text("changed resources")
        with self.assertRaises(InstallSafetyError):
            install_versioned_candidate(self.staged, self.native)
        self.assertEqual(resource.read_text(), "staged resource")

    def test_invalid_version_cannot_escape_the_versions_directory(self):
        self.info["CFBundleShortVersionString"] = "../../outside"
        self.info["CFBundleVersion"] = "../../outside"
        (self.staged / "Contents" / "Info.plist").write_bytes(plistlib.dumps(self.info))
        with self.assertRaises(InstallSafetyError):
            install_versioned_candidate(self.staged, self.native)
        self.assertFalse((self.root / "outside").exists())

    def test_native_versions_and_version_parent_symlinks_are_all_rejected(self):
        for parent_kind in ("native", "versions", "version"):
            with self.subTest(parent_kind=parent_kind):
                native = self.root / parent_kind / "native"
                external = self.root / (parent_kind + "-external")
                external.mkdir()
                if parent_kind == "native":
                    native.parent.mkdir(parents=True)
                    native.symlink_to(external, target_is_directory=True)
                elif parent_kind == "versions":
                    native.mkdir(parents=True)
                    (native / "versions").symlink_to(external, target_is_directory=True)
                else:
                    (native / "versions").mkdir(parents=True)
                    (native / "versions" / "0.21.0").symlink_to(external, target_is_directory=True)
                with self.assertRaises(InstallSafetyError):
                    install_versioned_candidate(self.staged, native)
                self.assertEqual(list(external.iterdir()), [])

    def test_applied_recorder_is_retained_across_later_pending_and_permission_required_upgrades(self):
        candidate = install_versioned_candidate(self.staged, self.native)
        applied = {"schema": 1, "state": "applied", **candidate}
        expected = {key: candidate[key] for key in ("version", "appPath", "sha256")}
        self.assertEqual(previous_recorder(applied, self.native), expected)
        self.info["CFBundleShortVersionString"] = "0.22.0"
        self.info["CFBundleVersion"] = "0.22.0"
        (self.staged / "Contents" / "Info.plist").write_bytes(plistlib.dumps(self.info))
        next_candidate = install_versioned_candidate(self.staged, self.native)
        for state in ("pending", "permission_required"):
            with self.subTest(state=state):
                pending = {"schema": 1, "state": state, **next_candidate, "previousRecorder": expected}
                self.assertEqual(previous_recorder(pending, self.native), expected)
        self.assertEqual((Path(expected["appPath"]) / "Contents" / "MacOS" / "recorder").read_bytes(), self.executable.read_bytes())

    def test_pending_legacy_upgrade_without_previous_recorder_has_no_fabricated_applied_reference(self):
        self.assertIsNone(previous_recorder(None, self.native))
        for state in ("pending", "permission_required"):
            with self.subTest(state=state):
                self.assertIsNone(previous_recorder({"schema": 1, "state": state}, self.native))

    def test_previous_recorder_path_and_hash_conflicts_are_rejected(self):
        candidate = install_versioned_candidate(self.staged, self.native)
        applied = {"schema": 1, "state": "applied", **candidate}
        for change in ({"sha256": "0" * 64}, {"appPath": str(self.staged)}):
            with self.subTest(change=change), self.assertRaises(InstallSafetyError):
                previous_recorder({**applied, **change}, self.native)

    def test_previous_recorder_info_version_must_match_its_descriptor(self):
        candidate = install_versioned_candidate(self.staged, self.native)
        info = Path(candidate["appPath"]) / "Contents" / "Info.plist"
        contents = plistlib.loads(info.read_bytes())
        contents["CFBundleShortVersionString"] = "0.22.0"
        info.write_bytes(plistlib.dumps(contents))
        with self.assertRaises(InstallSafetyError):
            previous_recorder({"schema": 1, "state": "applied", **candidate}, self.native)

    def test_previous_recorder_binary_and_info_symlinks_are_rejected(self):
        candidate = install_versioned_candidate(self.staged, self.native)
        app = Path(candidate["appPath"])
        for relative in ("Contents/MacOS/recorder", "Contents/Info.plist"):
            with self.subTest(relative=relative):
                target = app / relative
                original = target.read_bytes()
                external = self.root / (target.name + ".external")
                external.write_bytes(original)
                target.unlink()
                target.symlink_to(external)
                try:
                    with self.assertRaises(InstallSafetyError):
                        previous_recorder({"schema": 1, "state": "applied", **candidate}, self.native)
                finally:
                    target.unlink()
                    target.write_bytes(original)


class EnvironmentTests(unittest.TestCase):
    def test_upgrade_preserves_existing_fallback_override_and_all_other_environment(self):
        previous = {"TINGWU_LOCAL_RECORDER_APP": "/existing signed fallback.app", "CUSTOM_FLAG": "preserved"}
        actual = preserved_environment(previous, Path("/native/versions/0.21.0/new.app"), fresh=False)
        self.assertEqual(actual, previous)
        self.assertIsNot(actual, previous)

    def test_fresh_install_selects_versioned_candidate_without_rewriting_an_existing_override(self):
        candidate = Path("/native/versions/0.21.0/new.app")
        self.assertEqual(preserved_environment({}, candidate, fresh=True), {"TINGWU_LOCAL_RECORDER_APP": str(candidate)})
        self.assertEqual(preserved_environment({"TINGWU_LOCAL_RECORDER_APP": "/custom.app"}, candidate, fresh=True), {"TINGWU_LOCAL_RECORDER_APP": "/custom.app"})

    def test_upgrade_without_override_does_not_silently_change_fallback(self):
        self.assertEqual(preserved_environment({"CUSTOM_FLAG": "value"}, Path("/candidate.app"), fresh=False), {"CUSTOM_FLAG": "value"})


class MacProcessIdentityTests(unittest.TestCase):
    def test_process_identity_and_enumeration_force_utf8_and_full_width_under_c_locale(self):
        native = Path("/isolated/中文安装目录 with spaces/" + "很长路径 " * 20) / "native"
        executable = native / "versions" / "0.21.0" / "听课搭子录音.app" / "Contents" / "MacOS" / "recorder"
        self.assertGreater(len(str(executable)), 160)

        def fake_run(args, **options):
            self.assertIn("-ww", args)
            self.assertEqual(options["env"]["LC_ALL"], "en_US.UTF-8")
            if "-p" in args:
                self.assertEqual(args[args.index("-p") + 1], "12345")
                output = str(executable) + "\n"
            else:
                output = f" 12345 {executable}\n 88888 {native}-other/听课搭子录音.app/Contents/MacOS/recorder\n"
            return subprocess.CompletedProcess(args, 0, stdout=output, stderr="")

        # Both queries call mocked subprocess.run, never real ps or a helper.
        with patch.dict(os.environ, {"LANG": "C", "LC_ALL": "C", "COLUMNS": "12"}, clear=True), patch("install_support.subprocess.run", side_effect=fake_run) as run:
            processes = MacProcesses()
            self.assertEqual(processes.executable(12345), str(executable))
            self.assertEqual(processes.helper_pids(native), [12345])
            self.assertEqual(run.call_count, 2)


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="tingwu-install-transaction-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.stage = self.root / "stage"
        self.target = self.root / "installed"
        self.stage.mkdir()
        self.target.mkdir()
        self.data = self.target / "data"
        self.data.mkdir()
        (self.data / "recording.json").write_text("unrelated preserved recording metadata")

    def test_rollback_restores_files_and_directories_and_removes_new_targets(self):
        source_file = self.stage / "package.json"
        source_file.write_text("new package")
        target_file = self.target / "package.json"
        target_file.write_text("old package")
        source_dir = self.stage / "desktop"
        source_dir.mkdir()
        (source_dir / "server.mjs").write_text("new server")
        target_dir = self.target / "desktop"
        target_dir.mkdir()
        (target_dir / "server.mjs").write_text("old server")
        added = self.stage / "new-file"
        added.write_text("new target")
        transaction = FileTransaction()
        transaction.replace(source_file, target_file)
        transaction.replace(source_dir, target_dir)
        transaction.replace(added, self.target / "new-file")
        self.assertEqual(target_file.read_text(), "new package")
        transaction.rollback()
        self.assertEqual(target_file.read_text(), "old package")
        self.assertEqual((target_dir / "server.mjs").read_text(), "old server")
        self.assertFalse((self.target / "new-file").exists())
        self.assertEqual((self.data / "recording.json").read_text(), "unrelated preserved recording metadata")

    def test_failure_activating_second_target_still_restores_its_backed_up_original(self):
        first, second = self.target / "first", self.target / "second"
        first.write_text("old first")
        second.write_text("old second")
        one, two = self.stage / "one", self.stage / "two"
        one.write_text("new first")
        two.write_text("new second")

        class FailOnce(FileSystem):
            armed = True

            def replace(self, source, target):
                if Path(target) == second and self.armed:
                    self.armed = False
                    raise OSError("synthetic activation failure")
                return super().replace(source, target)

        transaction = FileTransaction(fs=FailOnce())
        transaction.replace(one, first)
        with self.assertRaises((OSError, InstallSafetyError)):
            transaction.replace(two, second)
        transaction.rollback()
        self.assertEqual(first.read_text(), "old first")
        self.assertEqual(second.read_text(), "old second")
        self.assertEqual((self.data / "recording.json").read_text(), "unrelated preserved recording metadata")

    def test_commit_keeps_new_files_and_cleans_sibling_backups(self):
        source = self.stage / "package.json"
        source.write_text("new package")
        target = self.target / "package.json"
        target.write_text("old package")
        transaction = FileTransaction()
        transaction.replace(source, target)
        transaction.commit()
        self.assertEqual(target.read_text(), "new package")
        self.assertEqual({item.name for item in self.target.iterdir()}, {"data", "package.json"})

    def test_backup_cleanup_failure_cannot_roll_back_successfully_committed_new_files(self):
        source = self.stage / "package.json"
        source.write_text("new package")
        target = self.target / "package.json"
        target.write_text("old package")

        class CleanupFailure(FileSystem):
            fail_cleanup = False

            def remove(self, path):
                if self.fail_cleanup:
                    raise OSError("synthetic backup cleanup failure")
                return super().remove(path)

        filesystem = CleanupFailure()
        transaction = FileTransaction(fs=filesystem)
        transaction.replace(source, target)
        filesystem.fail_cleanup = True
        transaction.commit()
        transaction.rollback()
        self.assertEqual(target.read_text(), "new package")
        self.assertEqual((self.data / "recording.json").read_text(), "unrelated preserved recording metadata")

    def test_rollback_restore_failure_keeps_its_backup_and_continues_restoring_other_targets(self):
        first, second = self.target / "first", self.target / "second"
        first.write_text("old first")
        second.write_text("old second")
        one, two = self.stage / "one", self.stage / "two"
        one.write_text("new first")
        two.write_text("new second")

        class RestoreFailure(FileSystem):
            failing_source = None

            def replace(self, source, target):
                if self.failing_source is not None and Path(source) == self.failing_source:
                    raise OSError("synthetic restoration failure")
                return super().replace(source, target)

        filesystem = RestoreFailure()
        transaction = FileTransaction(fs=filesystem)
        transaction.replace(one, first)
        transaction.replace(two, second)
        backup = next(item for item in self.target.iterdir() if item.is_file() and item.read_text() == "old second")
        filesystem.failing_source = backup
        with self.assertRaises(InstallSafetyError):
            transaction.rollback()
        self.assertEqual(first.read_text(), "old first")
        self.assertFalse(second.exists())
        self.assertEqual(backup.read_text(), "old second")
        self.assertEqual((self.data / "recording.json").read_text(), "unrelated preserved recording metadata")
        filesystem.failing_source = None
        transaction.rollback()
        self.assertEqual(second.read_text(), "old second")


class FakeProcesses:
    """In-memory launchd substitute; every operation is recorded, never run."""

    def __init__(self, services):
        self.labels = {Path(service["plist"]): service["label"] for service in services}
        self.loaded = {service["label"]: {"generation": "old"} for service in services if service["loaded"]}
        self.events = []
        self.fail_start_after_load = None
        self.fail_stop_after_restart = None
        self.restart_count = 0

    def service(self, label):
        return self.loaded.get(label)

    def stop_service(self, plist, label):
        self.events.append(("stop", label))
        if label == self.fail_stop_after_restart and self.loaded.get(label, {}).get("generation") == "new":
            raise OSError("synthetic running service refuses to stop")
        self.loaded.pop(label, None)

    def start_service(self, plist):
        label = self.labels[Path(plist)]
        self.events.append(("start", label))
        self.loaded[label] = {"generation": "new"}
        self.restart_count += 1
        if label == self.fail_start_after_load:
            self.fail_start_after_load = None
            raise OSError("synthetic bootstrap loaded a service before reporting failure")


class InstallationOrchestrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="tingwu-install-orchestration-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "staged-server.mjs"
        self.source.write_text("new server")
        self.target = self.root / "installed" / "desktop" / "server.mjs"
        self.target.parent.mkdir(parents=True)
        self.target.write_text("old server")
        self.data = self.root / "installed" / "data" / "recording.json"
        self.data.parent.mkdir()
        self.data.write_text("unrelated recording remains intact")
        self.services = [
            {"plist": self.root / "guard.plist", "label": "test.guard", "loaded": True, "start": True},
            {"plist": self.root / "agent.plist", "label": "test.agent", "loaded": True, "start": True},
        ]
        self.processes = FakeProcesses(self.services)
        self.idle_checks = 0

    def idle(self):
        self.idle_checks += 1

    def apply(self, **extra):
        return apply_installation(
            [(self.source, self.target)],
            self.services,
            processes=self.processes,
            check_idle=extra.pop("check_idle", self.idle),
            verify=extra.pop("verify", lambda: None),
            **extra,
        )

    def assert_original_files(self):
        self.assertEqual(self.target.read_text(), "old server")
        self.assertEqual(self.data.read_text(), "unrelated recording remains intact")

    def assert_original_services(self):
        self.assertEqual(set(self.processes.loaded), {"test.guard", "test.agent"})

    def test_permission_failure_leaves_services_and_installed_files_untouched(self):
        def authorize():
            raise InstallSafetyError("candidate permission not authorized")

        with self.assertRaises(InstallSafetyError):
            self.apply(authorize=authorize)
        self.assertEqual(self.processes.events, [])
        self.assertEqual(self.idle_checks, 0)
        self.assert_original_files()
        self.assert_original_services()

    def test_unconfirmed_initial_service_exit_never_bootstraps_a_competing_service(self):
        processes = self.processes

        def stop_fails_before_pid_exit(plist, label):
            processes.events.append(("stop", label))
            raise InstallSafetyError("old service PID may still be running")

        processes.stop_service = stop_fails_before_pid_exit
        with self.assertRaises(InstallSafetyError):
            self.apply()
        self.assertEqual(self.processes.events, [("stop", "test.guard")])
        self.assert_original_files()
        self.assert_original_services()

    def test_service_loaded_during_staging_aborts_before_stopping_or_replacing_anything(self):
        self.services[0]["loaded"] = False
        with self.assertRaises(InstallSafetyError):
            self.apply()
        self.assertEqual(self.processes.events, [])
        self.assert_original_files()
        self.assert_original_services()

    def test_previously_loaded_service_disappearing_during_staging_also_aborts(self):
        self.processes.loaded.pop("test.agent")
        with self.assertRaises(InstallSafetyError):
            self.apply()
        self.assertEqual(self.processes.events, [])
        self.assert_original_files()
        self.assertEqual(set(self.processes.loaded), {"test.guard"})

    def test_prepare_runs_only_after_all_services_stop_and_second_idle_check_before_file_replacement(self):
        observations = []

        def prepare():
            self.assertEqual(self.processes.loaded, {})
            self.assertEqual(self.idle_checks, 2)
            self.assert_original_files()
            self.assertEqual(self.processes.events, [("stop", "test.guard"), ("stop", "test.agent")])
            observations.append("prepared")

        self.apply(prepare=prepare)
        self.assertEqual(observations, ["prepared"])
        self.assertEqual(self.target.read_text(), "new server")

    def test_a_service_reappearing_after_stop_prevents_prepare_and_replacement(self):
        def stop_without_actually_unloading(plist, label):
            self.processes.events.append(("stop", label))

        self.processes.stop_service = stop_without_actually_unloading
        observations = []
        with self.assertRaises(InstallSafetyError):
            self.apply(prepare=lambda: observations.append("unsafe preparation"))
        self.assertEqual(observations, [])
        self.assertEqual(self.processes.events, [("stop", "test.guard"), ("stop", "test.agent")])
        self.assert_original_files()
        self.assert_original_services()

    def test_prepare_failure_preserves_files_and_restores_prior_services(self):
        def prepare():
            raise InstallSafetyError("changed recorder descriptor is unsafe")

        with self.assertRaises(InstallSafetyError):
            self.apply(prepare=prepare)
        self.assert_original_files()
        self.assert_original_services()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
        ])

    def test_success_stops_guard_then_agent_and_starts_agent_then_guard(self):
        self.apply()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
        ])
        self.assertGreaterEqual(self.idle_checks, 2)
        self.assertEqual(self.target.read_text(), "new server")
        self.assertEqual(self.data.read_text(), "unrelated recording remains intact")

    def test_new_recording_after_old_service_exit_blocks_replacement_and_restores_old_services(self):
        def changed_to_active():
            self.idle_checks += 1
            if self.idle_checks == 2:
                raise InstallSafetyError("a recording started before the quiet point")

        with self.assertRaises(InstallSafetyError):
            self.apply(check_idle=changed_to_active)
        self.assert_original_files()
        self.assert_original_services()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
        ])

    def test_bootstrap_side_effect_is_stopped_before_restoring_old_files_and_services(self):
        self.processes.fail_start_after_load = "test.agent"
        with self.assertRaises((OSError, InstallSafetyError)):
            self.apply()
        self.assert_original_files()
        self.assert_original_services()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"), ("start", "test.agent"),
            ("stop", "test.agent"), ("start", "test.agent"), ("start", "test.guard"),
        ])

    def test_verification_failure_stops_new_guard_then_agent_before_restoring_original_services(self):
        def verify():
            raise InstallSafetyError("updated server verification failed")

        with self.assertRaises(InstallSafetyError):
            self.apply(verify=verify)
        self.assert_original_files()
        self.assert_original_services()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
        ])

    def test_keyboard_interrupt_during_verification_restores_files_and_services_and_preserves_interrupt(self):
        interrupted = KeyboardInterrupt("cancel during verification")

        def verify():
            self.assertEqual(self.target.read_text(), "new server")
            raise interrupted

        with self.assertRaises(KeyboardInterrupt) as raised:
            self.apply(verify=verify)
        self.assertIs(raised.exception, interrupted)
        self.assert_original_files()
        self.assert_original_services()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
        ])

    def test_keyboard_interrupt_after_directory_activation_restores_original_before_services_restart(self):
        # The desktop directory is a real installer target. Interrupt after the
        # rename syscall has succeeded, before FileTransaction can set flags.
        source = self.root / "staged-desktop"
        source.mkdir()
        (source / "server.mjs").write_text("new server")
        target = self.target.parent
        interrupted = KeyboardInterrupt("cancel just after atomic activation")
        test_case = self

        class InterruptAfterActivation(FileSystem):
            armed = True

            def replace(self, source, destination):
                result = super().replace(source, destination)
                if self.armed and Path(destination) == target and ".new-" in Path(source).name:
                    self.armed = False
                    test_case.assertEqual((target / "server.mjs").read_text(), "new server")
                    raise interrupted
                return result

        with self.assertRaises(KeyboardInterrupt) as raised:
            apply_installation(
                [(source, target)], self.services, processes=self.processes,
                check_idle=self.idle, verify=lambda: None, fs=InterruptAfterActivation(),
            )
        self.assertIs(raised.exception, interrupted)
        self.assert_original_files()
        self.assert_original_services()
        self.assertEqual(self.processes.events, [
            ("stop", "test.guard"), ("stop", "test.agent"),
            ("start", "test.agent"), ("start", "test.guard"),
        ])

    def test_a_new_service_still_running_prevents_replacing_its_program_with_old_files(self):
        self.processes.fail_stop_after_restart = "test.guard"

        def verify():
            raise InstallSafetyError("updated server verification failed")

        with self.assertRaises((InstallSafetyError, OSError)):
            self.apply(verify=verify)
        self.assertEqual(self.target.read_text(), "new server")
        self.assertEqual(self.data.read_text(), "unrelated recording remains intact")
        self.assertIn(("stop", "test.agent"), self.processes.events[4:])

    def test_fresh_install_verification_failure_removes_new_targets_without_starting_previous_services(self):
        self.target.unlink()
        for service in self.services:
            service["loaded"] = False
        self.processes = FakeProcesses(self.services)

        def verify():
            raise InstallSafetyError("fresh server verification failed")

        with self.assertRaises(InstallSafetyError):
            self.apply(verify=verify)
        self.assertFalse(self.target.exists())
        self.assertEqual(self.processes.loaded, {})
        self.assertEqual(self.data.read_text(), "unrelated recording remains intact")


if __name__ == "__main__":
    unittest.main()
