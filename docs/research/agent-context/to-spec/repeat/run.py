"""Generate closed-book specs and implementations, then replay the frozen probe."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
STUDY = ROOT.parent
ORDER = [
    ("concise", "34"), ("full", "82"), ("none", "61"),
    ("none", "25"), ("concise", "77"), ("full", "46"),
    ("full", "53"), ("none", "94"), ("concise", "19"),
]
module = importlib.util.spec_from_file_location("interview", STUDY.parent / "grilling/runner.py")
caller = importlib.util.module_from_spec(module)
module.loader.exec_module(caller)
caller.ROOT = ROOT

def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")

def invoke(text, key):
    with tempfile.TemporaryDirectory() as work:
        return caller.model("Closed-book benchmark. All necessary input follows. Do not use tools or delegate.\n" + text, work, key)

def fixture_files(names):
    return {name: (STUDY / "fixture" / name).read_text() for name in names}

def inputs(arm):
    return {**fixture_files(["index.ts", "resolver.test.ts", "standards.md", "testing.md", "discussion.md"]),
            "instructions.md": (STUDY / "conditions" / (arm + ".md")).read_text()}

def build_tree(arm):
    with tempfile.TemporaryDirectory() as work:
        for name, value in inputs(arm).items():
            (Path(work) / name).write_text(value)
        for args in [["init","-q"],["add","."],["-c","user.name=Trial","-c","user.email=trial@example.invalid","commit","-qm","fixture"]]:
            subprocess.run(["git",*args],cwd=work,check=True)
        return subprocess.check_output(["git","rev-parse","HEAD","HEAD^{tree}"],cwd=work,text=True).splitlines()

def author_input(arm):
    return "Write a standalone spec for the agreed change. The seam is approved. Draft only. Apply instructions.md if present. Output just the spec.\n" + json.dumps(inputs(arm), ensure_ascii=False)

def implementer_input(spec):
    return "Implement this spec. Return only the complete TypeScript resolver module. Preserve the export. Tests describe baseline behavior.\n" + json.dumps({**fixture_files(["index.ts","resolver.test.ts"]), "spec.md": spec}, ensure_ascii=False)

def worker(pair):
    arm, key = pair
    spec = invoke(author_input(arm), "author-" + key)
    (ROOT / "specs" / (key + ".md")).write_text(spec)
    code = invoke(implementer_input(spec), "implementation-" + key).strip()
    fence = re.fullmatch(r"```(?:ts|typescript|javascript|js)?\s*\n(.*?)\n```",code,re.S)
    path = ROOT / "implementations" / (key + ".ts")
    path.write_text((fence.group(1) if fence else code) + "\n")
    score = subprocess.check_output(["make","-s","probe","ARTIFACT=" + str(path)], cwd=STUDY,text=True)
    (ROOT / "results" / (key + ".json")).write_text(score)
    print("Completed packet", key, flush=True)

if __name__ == "__main__":
    for directory in ["audit","implementations","specs","results"]:
        (ROOT / directory).mkdir(exist_ok=True)
    write_json(ROOT / "fixture-commits.json", {arm: build_tree(arm) for arm in ["full","concise","none"]})
    with ThreadPoolExecutor(5) as pool:
        list(pool.map(worker, ORDER))
