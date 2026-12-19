"""Safely preview or install the PR Review Gate kit into a local Git repository."""
from __future__ import annotations

import argparse
from pathlib import Path
import subprocess
import sys

KIT_DIR = Path(__file__).resolve().parent / "kit"
INSTALL_MAP = {
    ".github/pr-review-gate/review_gate.py": "review_gate.py",
    ".github/workflows/pr-review-gate.yml": "pr-review-gate.yml",
}
AUTO_MERGE_PATCHES = (
    ("  contents: read\n", "  contents: write\n"),
    ("    timeout-minutes: 5\n", "    timeout-minutes: 30\n"),
    (" --post\n", " --post --merge-if-ready --wait-ci 20\n"),
)


def render_workflow(auto_merge: bool) -> bytes:
    text = (KIT_DIR / "pr-review-gate.yml").read_text(encoding="utf-8")
    if auto_merge:
        for old, new in AUTO_MERGE_PATCHES:
            if text.count(old) != 1:
                raise ValueError(f"Unexpected workflow template near {old.strip()!r}")
            text = text.replace(old, new)
    return text.encode("utf-8")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path, help="root path of the target Git repository")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="preview install paths only (default)")
    mode.add_argument("--apply", action="store_true", help="write the workflow and engine files")
    parser.add_argument(
        "--auto-merge",
        choices=("on", "off"),
        help="on: merge when CI passed and overall signal is not red; off: post review and label only",
    )
    args = parser.parse_args(argv)

    if args.apply and not args.auto_merge:
        parser.error("Choose --auto-merge on or --auto-merge off before running --apply.")

    root = args.target.resolve()
    if not root.is_dir():
        parser.error(f"Target directory does not exist: {root}")

    try:
        top = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
            check=False,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError:
        parser.error("Git was not found in PATH.")
    if top.returncode != 0 or Path(top.stdout.strip()).resolve() != root:
        parser.error("Target must be the root of a Git repository (run `git init` first).")

    pending: dict[Path, bytes] = {}
    for rel_dest, src_name in INSTALL_MAP.items():
        dest = root / rel_dest
        content = render_workflow(args.auto_merge == "on") if src_name.endswith(".yml") else (KIT_DIR / src_name).read_bytes()
        if dest.is_symlink() or dest.resolve() != dest:
            parser.error(f"Refusing symlink destination: {rel_dest}")
        if any(p.exists() and not p.is_dir() for p in (dest.parent, dest.parent.parent)):
            parser.error(f"Parent path is not a directory for: {rel_dest}")
        if dest.exists():
            if not dest.is_file() or dest.read_bytes() != content:
                parser.error(f"Destination already differs: {rel_dest}. Inspect before retrying.")
            print(f"KEEP  {rel_dest}")
        else:
            pending[dest] = content
            print(f"WRITE {rel_dest}")

    if args.apply:
        created: list[Path] = []
        try:
            for dest, content in pending.items():
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("xb") as fh:
                    created.append(dest)
                    fh.write(content)
        except OSError as exc:
            for dest in created:
                dest.unlink(missing_ok=True)
            sys.exit(f"Install failed and rolled back: {exc}")

    print("Mode:", "apply" if args.apply else "dry-run")
    print("Auto-merge:", args.auto_merge or "not chosen (pass --auto-merge on|off)")


if __name__ == "__main__":
    main()
