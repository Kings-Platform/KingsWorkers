"""Release metadata of the workers, read from each worker's package.json `releaseSuffix`.

  check              fails unless every worker has a short, unique lowercase suffix
  suffix <worker>    prints the tag suffix of one worker (e.g. -wd)
  released <sha>     prints "<worker> <tag>" for each worker released on that commit
  versions           sets `versions` (JSON {worker: x.y.z}) to the next version of each worker in
                     WORKERS (JSON list) for the BUMP type; reads SHA and VERSION_BUMP (path of the
                     version-bump script of KingsActions). Tags nothing: that is the deploy's job
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path("workers")
SUFFIX = re.compile(r"[a-z][a-z0-9]{1,5}")


def suffixes() -> dict[str, str]:
    found = {}
    for folder in sorted(p for p in ROOT.iterdir() if (p / "wrangler.toml").is_file()):
        package = folder / "package.json"
        data = json.loads(package.read_text()) if package.is_file() else {}
        found[folder.name] = data.get("releaseSuffix", "")
    return found


def check() -> int:
    errors = []
    seen = {}
    for worker, suffix in suffixes().items():
        if not SUFFIX.fullmatch(suffix):
            errors.append(f"{worker}: package.json needs a releaseSuffix of 2-6 lowercase letters or digits (got '{suffix}')")
        elif suffix in seen:
            errors.append(f"{worker}: releaseSuffix '{suffix}' is already used by {seen[suffix]}")
        seen.setdefault(suffix, worker)
    for error in errors:
        print(f"::error title=worker-release::{error}")
    return 1 if errors else 0


def released(sha: str) -> int:
    tags = subprocess.run(["git", "ls-remote", "--tags", "origin"], capture_output=True, text=True, check=True)
    by_suffix = {suffix: worker for worker, suffix in suffixes().items()}
    for line in tags.stdout.splitlines():
        commit, _, ref = line.partition("\t")
        name = ref.removeprefix("refs/tags/").removesuffix("^{}")
        match = re.fullmatch(r"\d+\.\d+\.\d+-([a-z0-9]+)", name)
        if commit == sha and match and match.group(1) in by_suffix:
            print(f"{by_suffix[match.group(1)]} {name}")
    return 0


def versions() -> int:
    workers = json.loads(os.environ["WORKERS"])
    found = {}
    for worker in workers:
        with tempfile.NamedTemporaryFile("w+") as out:
            env = {**os.environ, "TAG_SUFFIX": "-" + suffixes()[worker], "GITHUB_OUTPUT": out.name}
            subprocess.run([sys.executable, os.environ["VERSION_BUMP"]], env=env, check=True)
            out.seek(0)
            found[worker] = dict(line.split("=", 1) for line in out.read().splitlines())["version"]
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write(f"versions={json.dumps(found)}\n")
    return 0


def main() -> int:
    command, *args = sys.argv[1:] or ["check"]
    if command == "check":
        return check()
    if command == "suffix":
        print("-" + suffixes()[args[0]])
        return 0
    if command == "released":
        return released(args[0])
    if command == "versions":
        return versions()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
