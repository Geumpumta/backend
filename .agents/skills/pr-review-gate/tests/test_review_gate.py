"""Unit and integration tests for pr-review-gate (review_gate.py and setup.py)."""
from __future__ import annotations

import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout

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


if __name__ == "__main__":
    unittest.main()
