"""Print the worker folders to deploy as a JSON array.

A worker named in WORKER is returned alone. Otherwise the folders under workers/ touched
between BEFORE and HEAD are returned; a push with no usable BEFORE (new branch, first
commit) deploys every worker.
"""
import json
import os
import subprocess
from pathlib import Path

ROOT = Path("workers")
NULL_SHA = "0" * 40


def all_workers() -> list[str]:
    return sorted(p.name for p in ROOT.iterdir() if (p / "wrangler.toml").is_file())


def changed_workers(before: str) -> list[str]:
    diff = subprocess.run(
        ["git", "diff", "--name-only", before, "HEAD", "--", "workers"],
        capture_output=True, text=True,
    )
    if diff.returncode != 0:
        return all_workers()
    touched = {line.split("/")[1] for line in diff.stdout.splitlines() if line.count("/") >= 2}
    return [name for name in all_workers() if name in touched]


def main() -> None:
    worker = os.environ.get("WORKER", "").strip()
    before = os.environ.get("BEFORE", "").strip()
    if worker:
        names = [worker] if worker in all_workers() else []
    elif not before or before == NULL_SHA:
        names = all_workers()
    else:
        names = changed_workers(before)

    matrix = json.dumps(names)
    print(matrix)
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write(f"workers={matrix}\n")


if __name__ == "__main__":
    main()
