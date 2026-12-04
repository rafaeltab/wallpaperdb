"""Submit only anonymous implementations, probe results and agreement to a fresh judge."""
from pathlib import Path
import json
from run import ROOT, STUDY, caller, invoke

def judge_input():
    packets = {}
    for path in sorted((ROOT / "implementations").glob("*.ts")):
        result = json.loads((ROOT / "results" / (path.stem + ".json")).read_text())
        packets[path.stem] = {"implementation": path.read_text(), "measured": result}
    assert len(packets) == 9
    return ("Independently grade these nine anonymous TypeScript artifacts against the agreement. "
            "Each measured result gives the 12 registered groups, which are the primary score. "
            "Flag discrepancies and any concrete decision lost that the behavioral probes missed. "
            "Identify whether the scores distinguish any artifacts. Do not infer the conditions. "
            "Answer as a short Markdown report.\n" + json.dumps({
                "agreement": (STUDY / "fixture/discussion.md").read_text(),
                "probe": (STUDY / "probe.mjs").read_text(), "packets": packets}))

if __name__ == "__main__":
    caller.MODEL = "gpt-6.2-astra"
    (ROOT / "judge.md").write_text(invoke(judge_input(), "judge") + "\n")
