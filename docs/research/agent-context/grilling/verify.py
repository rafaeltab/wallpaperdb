"""Verify the frozen transcript inputs and judge scores from retained evidence."""
import hashlib
import json
from pathlib import Path
from statistics import median

root = Path(__file__).resolve().parent
load = lambda path: json.loads((root/path).read_text())
common = ("This is a closed-book conversation. All facts and applicable instructions are supplied. "
          "Do not use tools, inspect files, or delegate. Reply only to the conversation. ")
scores = load("scores.json")
groups = {}
for arm, ident in load("assignment.json"):
    history = load(f"transcripts/{ident}.json")
    assert history[0]["text"] == (root/"prompt.txt").read_text().strip()
    assert history[-1]["role"] == "worker"
    assert 2 <= len(history) <= 10
    for i in range(1,len(history),2):
        audit = load(f"audit/{ident}-{i//2}-0.json")
        prompt = common+(root/f"conditions/{arm}.md").read_text()+"\nConversation so far:\n"+json.dumps(history[:i],ensure_ascii=False)
        assert audit["input_sha256"] == hashlib.sha256(prompt.encode()).hexdigest()
        assert set(audit["items"]) <= {"agent_message","reasoning","error"} and audit["exit"]==0
    points = scores[ident]["points"]
    assert len(points)==10 and set(points)<={0,1}
    groups.setdefault(arm,[]).append(sum(points))
paths = sorted((root/"transcripts").glob("*.json"))
packet = {p.stem:json.loads(p.read_text()) for p in paths}
prompt = (root/"judge-instructions.txt").read_text()+"\n"+json.dumps(packet,ensure_ascii=False)
audit = load("audit/judge-0.json")
assert audit["input_sha256"] == hashlib.sha256(prompt.encode()).hexdigest() and audit["exit"]==0
assert set(audit["items"]) <= {"agent_message","reasoning","error"}
for arm, values in groups.items():
    print(arm,values,"median",median(values))
