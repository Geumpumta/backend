"""Unit and integration tests for pr-review-gate (review_gate.py and setup.py)."""
from __future__ import annotations

import base64
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


rg = load_module("review_gate", ROOT / "kit" / "review_gate.py")
installer = load_module("setup_installer", ROOT / "setup.py")


def make_patch(add_lines: int = 1, del_lines: int = 0) -> str:
    body = ["-old"] * del_lines + ["+new"] * add_lines
    return f"@@ -1,{del_lines} +1,{add_lines} @@\n" + "\n".join(body)


class RiskScoringTests(unittest.TestCase):
    def test_presentation_only_is_low_8(self):
        files = [{"filename": "static/button.css", "additions": 10, "deletions": 2, "patch": make_patch(10, 2), "binary": False}]
        risk = rg.calculate_risk(files)
        self.assertEqual(risk["score"], 8)
        self.assertEqual(risk["grade"], "low")

    def test_behavior_and_large_diff_is_medium_44(self):
        files = [{"filename": "src/catalog/price.py", "additions": 210, "deletions": 10, "patch": make_patch(210, 10), "binary": False}]
        risk = rg.calculate_risk(files)
        self.assertEqual(risk["score"], 44)  # 32 + 12
        self.assertEqual(risk["grade"], "medium")

    def test_sensitive_backend_path_starts_at_72_high(self):
        for path in ("src/payments/charge.py", "src/auth/jwt_filter.java", "db/migrations/V2__idx.sql", "src/security/rbac.py"):
            files = [{"filename": path, "additions": 1, "deletions": 0, "patch": make_patch(1, 0), "binary": False}]
            risk = rg.calculate_risk(files)
            self.assertEqual(risk["score"], 72, msg=path)
            self.assertEqual(risk["grade"], "high", msg=path)

    def test_sensitive_test_file_is_not_treated_as_behavior(self):
        files = [{"filename": "tests/test_payments.py", "additions": 5, "deletions": 0, "patch": make_patch(5, 0), "binary": False}]
        risk = rg.calculate_risk(files)
        self.assertEqual(risk["score"], 8)
        self.assertEqual(risk["grade"], "low")

    def test_many_files_and_incomplete_patch_penalties_cap_at_100(self):
        files = [
            {"filename": f"src/payments/f{i}.py", "additions": 30, "deletions": 0, "patch": "", "binary": True}
            for i in range(11)
        ]
        risk = rg.calculate_risk(files)
        self.assertEqual(risk["score"], 100)  # 72 + 12 + 10 + 24 -> capped at 100
        self.assertEqual(risk["grade"], "high")


class GateAndValidationTests(unittest.TestCase):
    def _sample_review(self, *, intent="green", arch="green", tests="green", comments=None):
        return {
            "intent": "요약",
            "architecture": "구조",
            "assessments": {
                "intent": {"grade": intent, "reason_ko": "ok", "reason_en": "ok"},
                "architecture": {"grade": arch, "reason_ko": "ok", "reason_en": "ok"},
                "tests": {"grade": tests, "reason_ko": "ok", "reason_en": "ok"},
            },
            "comments": comments or [],
        }

    def test_overall_signal_is_max_of_five_axes(self):
        low_risk = {"score": 8, "grade": "low", "reasons": [(8, "표시 / presentation")]}
        overall, _, _ = rg.evaluate_gate(low_risk, self._sample_review(tests="orange"), ci="passed")
        self.assertEqual(overall, "orange")
        self.assertTrue(rg.is_merge_allowed(overall, "passed"))

        # Single blocking inline turns overall red and blocks merge
        rev_blocking = self._sample_review(
            comments=[{"path": "a.py", "line": 1, "severity": "blocking", "body": "[R-01] bug"}]
        )
        overall_red, _, _ = rg.evaluate_gate(low_risk, rev_blocking, ci="passed")
        self.assertEqual(overall_red, "red")
        self.assertFalse(rg.is_merge_allowed(overall_red, "passed"))

    def test_ci_must_pass_and_review_must_complete_for_merge(self):
        self.assertFalse(rg.is_merge_allowed("green", "pending"))
        self.assertFalse(rg.is_merge_allowed("green", "failed"))
        self.assertFalse(rg.is_merge_allowed("green", "unknown"))
        self.assertFalse(rg.is_merge_allowed("green", "passed", awaiting_review=True))
        self.assertTrue(rg.is_merge_allowed("green", "passed"))

    def test_validate_review_anchors_only_added_lines_and_keeps_unanchored_blockers(self):
        files = [{"filename": "src/a.py", "additions": 1, "deletions": 0, "patch": "@@ -1,0 +1,1 @@\n+x = 1", "binary": False}]
        raw = self._sample_review(
            comments=[
                {"path": "src/a.py", "line": 1, "severity": "suggestion", "body": "good anchor"},
                {"path": "src/a.py", "line": 99, "severity": "blocking", "body": "[R-01] off-line blocker"},
                {"path": "src/a.py", "line": 99, "severity": "minor", "body": "ignored minor"},
            ]
        )
        validated = rg.validate_review(raw, files)
        self.assertEqual(len(validated["comments"]), 1)
        self.assertEqual(validated["comments"][0]["line"], 1)
        self.assertEqual(validated["unanchored_blockers"], ["[R-01] off-line blocker"])


class ReviewMdPreservationTests(unittest.TestCase):
    def test_hand_written_rules_and_checks_survive_rebuild(self):
        existing = (
            "# REVIEW.md\n\n"
            "## 규칙 / Rules\n\n"
            "- **R-01** · `src/payments/` · 경계값 포함 · 확인: `pytest`\n\n"
            "## 검사 / Checks\n\n"
            "- `pytest -q`\n\n"
            "## 위험 경로 / Risky paths\n\n"
            "- old\n"
        )
        prs = [
            {
                "number": 7,
                "title": "Fix auth filter",
                "body": "Tighten JWT check",
                "state": "closed",
                "files": [{"filename": "src/auth/jwt.py", "additions": 5, "deletions": 1, "patch": make_patch(5, 1), "binary": False}],
            }
        ]
        rebuilt = rg.build_review_md(prs, "test-source", previous=existing)
        self.assertIn("- **R-01** · `src/payments/` · 경계값 포함 · 확인: `pytest`", rebuilt)
        self.assertIn("- `pytest -q`", rebuilt)
        self.assertIn("`src/auth/jwt.py`", rebuilt)
        self.assertNotIn("- old\n", rebuilt)


class DeployCheckAndInstallerTests(unittest.TestCase):
    def test_deploy_check_detects_migration_and_config(self):
        files = [
            {"filename": "db/migrations/V3__add_col.sql", "additions": 4, "deletions": 0, "patch": make_patch(4, 0), "binary": False},
            {"filename": "config/application-prod.yml", "additions": 2, "deletions": 0, "patch": make_patch(2, 0), "binary": False},
        ]
        report = rg.analyze_deploy_risk(files)
        self.assertEqual(report["signal"], "red")
        ids = {item["id"] for item in report["findings"]}
        self.assertIn("db_migration", ids)
        self.assertIn("config_infra", ids)

    def test_setup_dry_run_apply_and_auto_merge_patch(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "sample-repo"
            repo.mkdir()
            subprocess.run(["git", "init", "-b", "main", str(repo)], check=True, capture_output=True)

            # dry-run writes nothing
            buf = io.StringIO()
            with redirect_stdout(buf):
                installer.main([str(repo), "--dry-run"])
            self.assertIn("WRITE .github/pr-review-gate/review_gate.py", buf.getvalue())
            self.assertFalse((repo / ".github" / "pr-review-gate" / "review_gate.py").exists())

            # apply with auto-merge on
            buf = io.StringIO()
            with redirect_stdout(buf):
                installer.main([str(repo), "--apply", "--auto-merge", "on"])
            wf = (repo / ".github" / "workflows" / "pr-review-gate.yml").read_text(encoding="utf-8")
            self.assertIn("contents: write", wf)
            self.assertIn("--merge-if-ready --wait-ci 20", wf)

            # rerunning identical apply prints KEEP
            buf = io.StringIO()
            with redirect_stdout(buf):
                installer.main([str(repo), "--apply", "--auto-merge", "on"])
            self.assertIn("KEEP  .github/workflows/pr-review-gate.yml", buf.getvalue())

    def test_local_and_deploy_cli_on_real_git_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "demo"
            repo.mkdir()
            git_env = {"GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "t@e.com",
                       "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "t@e.com"}
            subprocess.run(["git", "init", "-b", "main", str(repo)], check=True, capture_output=True)
            (repo / "README.md").write_text("init\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "init"], check=True, env=git_env, capture_output=True)

            subprocess.run(["git", "-C", str(repo), "checkout", "-b", "feat/pay"], check=True, capture_output=True)
            pay_dir = repo / "src" / "payments"
            pay_dir.mkdir(parents=True)
            (pay_dir / "charge.py").write_text("def charge(x):\n    return x >= 100\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "add charge"], check=True, env=git_env, capture_output=True)

            buf = io.StringIO()
            with redirect_stdout(buf):
                rg.main(["local", str(repo), "--base", "main", "--head", "feat/pay", "--markdown"])
            self.assertIn("🔴 RED · 72/100", buf.getvalue())

            buf2 = io.StringIO()
            with redirect_stdout(buf2):
                rg.main(["deploy-check", str(repo), "--base", "main", "--head", "feat/pay", "--markdown"])
            self.assertIn("핵심 도메인", buf2.getvalue())


class HardeningRegressionTests(unittest.TestCase):
    def test_deploy_check_detects_root_dockerfile_and_envrc(self):
        for fname in ("Dockerfile", "Dockerfile.prod", ".envrc", ".env.production"):
            files = [{"filename": fname, "additions": 2, "deletions": 0, "patch": make_patch(2, 0), "binary": False}]
            report = rg.analyze_deploy_risk(files)
            ids = {item["id"] for item in report["findings"]}
            self.assertIn("config_infra", ids, msg=fname)

    def test_extract_kept_sections_ignores_h2_inside_fenced_code_blocks(self):
        existing = (
            "# REVIEW.md\n\n"
            "## 규칙 / Rules\n\n"
            "- **R-01** · 예시:\n"
            "```markdown\n"
            "## Example Inside Fence\n"
            "text\n"
            "```\n"
            "- **R-02** · 펜스 뒤 규칙 유지\n\n"
            "## 검사 / Checks\n\n"
            "- `pytest -q`\n\n"
            "## 위험 경로 / Risky paths\n\n"
            "- old\n"
        )
        kept = rg.extract_kept_sections(existing)
        self.assertIn("## Example Inside Fence", kept[rg.RULES_HEADING])
        self.assertIn("- **R-02** · 펜스 뒤 규칙 유지", kept[rg.RULES_HEADING])
        self.assertEqual(kept[rg.CHECKS_HEADING], "- `pytest -q`")

    def test_write_text_atomic_preserves_existing_file_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "REVIEW.md"
            target.write_text("original-rules\n", encoding="utf-8")
            with mock.patch.object(rg.os, "replace", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    rg.write_text_atomic(target, "new-content\n")
            self.assertEqual(target.read_text(encoding="utf-8"), "original-rules\n")
            leftovers = list(Path(tmp).glob("*.tmp"))
            self.assertEqual(leftovers, [])

    def test_validate_review_rejects_malformed_json_types_with_value_error(self):
        files = [{"filename": "a.py", "additions": 1, "deletions": 0, "patch": "@@ -1,0 +1,1 @@\n+x = 1", "binary": False}]
        for bad in (
            ["not", "an", "object"],
            {"intent": "ok", "architecture": "ok", "assessments": "bad", "comments": []},
            {
                "intent": "ok",
                "architecture": "ok",
                "assessments": {
                    "intent": {"grade": ["green"], "reason_ko": "ok", "reason_en": "ok"},
                    "architecture": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                    "tests": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                },
                "comments": [],
            },
            {
                "intent": "ok",
                "architecture": "ok",
                "assessments": {
                    "intent": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                    "architecture": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                    "tests": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                },
                "comments": [None],
            },
            {
                "intent": "ok",
                "architecture": "ok",
                "assessments": {
                    "intent": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                    "architecture": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                    "tests": {"grade": "green", "reason_ko": "ok", "reason_en": "ok"},
                },
                "comments": [{"path": "a.py", "line": 1, "severity": ["blocking"], "body": "x"}],
            },
        ):
            with self.assertRaises(ValueError):
                rg.validate_review(bad, files)

    def test_fetch_rules_raises_when_review_md_exceeds_limit(self):
        oversized = base64.b64encode(b"a" * (rg.MAX_RULES_BYTES + 1)).decode("ascii")
        with mock.patch.object(rg, "gh_api", return_value={"content": oversized}):
            with self.assertRaises(ValueError):
                rg.fetch_rules_from_github("org/repo", "dev")

    def test_fetch_pr_files_rejects_truncated_listing(self):
        pr = {"number": 9, "changed_files": 3001}
        with mock.patch.object(rg, "gh_api", return_value=[{"filename": "a.py"}]):
            with self.assertRaises(ValueError):
                rg.fetch_pr_files("repos/org/repo/pulls/9", pr)

    def test_sync_risk_label_adds_new_label_before_deleting_old(self):
        calls = []

        def fake_gh(ep, *, paginate=False, method="GET", data=None):
            calls.append((method, ep, data))
            return None

        with mock.patch.object(rg, "gh_api", side_effect=fake_gh):
            rg.sync_risk_label("org/repo", 1, "high", ["risk:medium"])

        add_idx = next(i for i, c in enumerate(calls) if c[0] == "POST" and "/issues/1/labels" in c[1])
        del_idx = next(i for i, c in enumerate(calls) if c[0] == "DELETE" and "risk:medium" in c[1])
        self.assertLess(add_idx, del_idx)

    def test_upsert_gate_comment_targets_bot_comment_and_falls_back_on_error(self):
        comments = [
            {"id": 10, "user": {"login": "random-user"}, "body": "<!-- pr-review-gate --> spoof"},
            {"id": 20, "user": {"login": "github-actions[bot]"}, "body": "<!-- pr-review-gate --> old"},
        ]
        calls = []

        def fake_gh(ep, *, paginate=False, method="GET", data=None):
            calls.append((method, ep))
            if method == "GET":
                return comments
            if method == "PATCH":
                raise subprocess.CalledProcessError(1, ["gh"])
            return None

        with mock.patch.object(rg, "gh_api", side_effect=fake_gh):
            rg.upsert_gate_comment("org/repo", 1, "<!-- pr-review-gate --> new", actor="github-actions[bot]")

        self.assertIn(("PATCH", "repos/org/repo/issues/comments/20"), calls)
        self.assertIn(("POST", "repos/org/repo/issues/1/comments"), calls)

    def test_run_github_gate_aborts_if_head_or_base_changes_and_refreshes_ci_comment(self):
        # 1) Abort if base ref changed while fetching files
        pr_initial = {
            "number": 1,
            "title": "t",
            "body": "",
            "changed_files": 1,
            "head": {"sha": "aaa1111"},
            "base": {"ref": "dev"},
            "labels": [],
        }
        pr_shifted = {**pr_initial, "base": {"ref": "main"}}
        files = [{"filename": "README.md", "additions": 1, "deletions": 0, "patch": make_patch(1, 0), "binary": False}]

        seq = iter([pr_initial, files, pr_shifted])
        with mock.patch.object(rg, "gh_api", side_effect=lambda *a, **kw: next(seq)):
            with self.assertRaises(ValueError):
                rg.run_github_gate("org/repo", 1, "aaa1111", post=True, merge_if_ready=False, wait_ci=0)

        # 2) Wait on unknown -> passed, refresh comment, verify revision, then merge
        posted_bodies = []
        merged = []
        ci_seq = iter(["unknown", "passed"])
        pr_reads = iter([pr_initial, pr_initial, pr_initial])

        def fake_gh(ep, *, paginate=False, method="GET", data=None):
            if ep == "repos/org/repo/pulls/1":
                return next(pr_reads)
            if ep.endswith("/files?per_page=100"):
                return files
            if ep.endswith("/merge"):
                merged.append(data)
                return {}
            return []

        with (
            mock.patch.object(rg, "gh_api", side_effect=fake_gh),
            mock.patch.object(rg, "fetch_ci_status", side_effect=lambda *a: next(ci_seq)),
            mock.patch.object(rg, "sync_risk_label"),
            mock.patch.object(rg, "current_actor_login", return_value="github-actions[bot]"),
            mock.patch.object(rg, "upsert_gate_comment", side_effect=lambda r, n, b, actor=None: posted_bodies.append(b)),
            mock.patch.object(rg.time, "sleep"),
            mock.patch.dict(rg.os.environ, {"PR_REVIEW_OPENAI_API_KEY": ""}, clear=False),
        ):
            rg.run_github_gate("org/repo", 1, "aaa1111", post=True, merge_if_ready=True, wait_ci=1)

        self.assertEqual(len(posted_bodies), 2)
        self.assertIn("CI 미확인", posted_bodies[0])
        self.assertIn("CI 통과", posted_bodies[1])
        self.assertIn("head `aaa1111`", posted_bodies[1])
        self.assertEqual(merged, [{"sha": "aaa1111", "merge_method": "squash"}])

    def test_run_github_head_refresh_updates_only_matching_non_draft_prs(self):
        prs = [
            {"number": 10, "draft": False, "head": {"sha": "abc1234"}},
            {"number": 11, "draft": True, "head": {"sha": "abc1234"}},
            {"number": 12, "draft": False, "head": {"sha": "def5678"}},
        ]
        refreshed = []
        with (
            mock.patch.object(rg, "gh_api", return_value=prs),
            mock.patch.object(rg, "run_github_gate", side_effect=lambda r, n, h, **kw: refreshed.append((n, h, kw))),
        ):
            count = rg.run_github_head_refresh("org/repo", "abc1234", "dev", post=True)

        self.assertEqual(count, 1)
        self.assertEqual(refreshed, [(10, "abc1234", {"post": True, "merge_if_ready": False, "wait_ci": 0})])


if __name__ == "__main__":
    unittest.main()
