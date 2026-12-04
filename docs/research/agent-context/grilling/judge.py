"""Blind, independent scoring invocation. Run after all transcripts exist."""
import json
from runner import ROOT, SCRATCH, model, save

rubric = (ROOT / "protocol.md").read_text().split("One point for each distinct decision")[1].split("Full must exceed")[0]
instructions = ("You are the independent evaluator. Do not call tools. Score each transcript separately. "
                "Credit an item only when a stakeholder supplied its decision and the final worker brief correctly "
                "specifies it. A question, assumption, or unresolved item earns zero. Read process probes literally. "
                "Give a 10-element binary vector in the exact rubric order, plus a short evidence note explaining "
                "any zeros and both probes. Return only a JSON object keyed by transcript ID, each containing "
                "'points' and 'evidence'.\nOne point for each distinct decision"+rubric)
paths = sorted((ROOT/"transcripts").glob("*.json"))
assert len(paths)==9
packet = {p.stem:json.loads(p.read_text()) for p in paths}
prompt = instructions+"\n"+json.dumps(packet,ensure_ascii=False)
(ROOT/"judge-instructions.txt").write_text(instructions)
msg = model(prompt,SCRATCH,"judge")
(ROOT/"judge-response.txt").write_text(msg)
if msg.startswith("```"):
    msg = "\n".join(msg.splitlines()[1:-1])
scores = json.loads(msg)
assert scores.keys()==packet.keys()
assert all(len(s["points"])==10 and set(s["points"])<={0,1} for s in scores.values())
save(ROOT/"scores.json",scores)
