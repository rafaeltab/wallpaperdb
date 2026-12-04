"""Reconstruct the paired prompts and verify each recorded behavioral result."""
from hashlib import sha256
import json
from statistics import median
import subprocess
from run import ROOT, STUDY, ORDER, author_input, implementer_input

def check_call(key, prompt):
    actual = ("Closed-book benchmark. All necessary input follows. Do not use tools or delegate.\n" + prompt).encode()
    records = sorted((ROOT / "audit").glob(key + "-*.json"))
    assert records, key
    for path in records:
        audit = json.loads(path.read_text())
        assert sha256(actual).hexdigest() == audit["input_sha256"], key
        assert set(audit["items"]) <= {"reasoning", "agent_message", "error"}, key
    assert audit["exit"] == 0 and "agent_message" in audit["items"], key
    return audit["threads"][-1]

scores = {}
sessions = []
for arm, key in ORDER:
    spec = (ROOT / "specs" / (key + ".md")).read_text()
    sessions += [check_call("author-" + key, author_input(arm)),
                 check_call("implementation-" + key, implementer_input(spec))]
    path = ROOT / "implementations" / (key + ".ts")
    result = json.loads(subprocess.check_output(["make", "-s", "probe", "ARTIFACT=" + str(path)], cwd=STUDY))
    assert result == json.loads((ROOT / "results" / (key + ".json")).read_text()), key
    scores.setdefault(arm, []).append(result["score"])
assert len(sessions) == len(set(sessions)) == 18
for arm, values in scores.items():
    print(arm, values, "median", median(values))
from judge import judge_input
judge_session = check_call("judge", judge_input())
assert judge_session not in sessions
