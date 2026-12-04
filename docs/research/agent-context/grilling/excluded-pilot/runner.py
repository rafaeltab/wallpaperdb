"""Run outside the product build. Requires git, authenticated Codex CLI, Python 3."""
import concurrent.futures as cf
import hashlib
import json
import os
from pathlib import Path
import random
import re
import subprocess as sp
import tempfile
import time

ROOT = Path(__file__).resolve().parent
SCRATCH = Path(tempfile.mkdtemp(prefix="send-set-"))
MODEL = "gpt-6.2-sol"
ROUTES = [
    ("audience", "", r"audience|who (?:is|are|would|will|needs|sends|creates|uses)|target user|use case|what problem|who.s|who should.*send", "Museum volunteer coordinators send the selection to their shift."),
    ("delivery", "", r"deliver|channel|link|format|how (?:do|should|would|will).*?(?:send|shar)|bundle|public|private|mechanism", "Send a private, unlisted bearer link."),
    ("snapshot", "delivery", r"snapshot|live|frozen|static|chang.*(?:set|reflect)|edit.*(?:send|shar)|updat.*(?:send|shar)", "Freeze the selection at send time."),
    ("expiry", "delivery", r"expir|lifespan|how long|duration|permanent", "The link expires after 48 hours."),
    ("deletion", "snapshot", r"delet|remov|unavailable|missing wallpaper|taken down", "Keep a visibly unavailable slot for a deleted wallpaper."),
    ("limit", "audience", r"limit|how many|maximum|cap\b|set size", "A set holds at most 12 wallpapers."),
    ("auth", "delivery", r"sign.?in|log.?in|account|authenticat|anonymous|guest", "Recipients view without signing in."),
    ("revoke", "delivery", r"revok|revoc|disable|withdraw|turn off|invalidate|unshare", "The maker can revoke the link immediately."),
]
ORDER = list(zip("full concise none none full concise concise none full".split(),
                 "m39 r17 k82 b54 x26 w73 p91 h48 v65".split()))
COMMON = ("This is a closed-book conversation. All facts and applicable instructions are supplied. "
          "Do not use tools, inspect files, or delegate. Reply only to the conversation. ")
def save(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n")

def fixture(arm):
    path = SCRATCH / arm
    path.mkdir()
    for name in ["prompt.txt", "instructions.md"]:
        source = ROOT / ("prompt.txt" if name == "prompt.txt" else f"conditions/{arm}.md")
        (path/name).write_bytes(source.read_bytes())
    for args in [["init","-q"],["add","."],["-c","user.name=Trial","-c","user.email=trial@example.invalid","commit","-qm","fixture"]]:
        sp.run(["git",*args],cwd=path,check=True)
    return sp.check_output(["git","rev-parse","HEAD","HEAD^{tree}"],cwd=path,text=True).splitlines()

def model(prompt, work, ident):
    # Fresh config, skills, history and cwd for every request. Share login only.
    with tempfile.TemporaryDirectory(dir=SCRATCH) as private:
        private = Path(private)
        (private/"auth.json").symlink_to(Path.home()/".codex/auth.json")
        args = ["codex","exec","--ephemeral","--ignore-user-config","--ignore-rules",
                "--skip-git-repo-check","-s","read-only","-m",MODEL,"-c",'model_reasoning_effort="low"',
                "--json","-"]
        for attempt in range(3):
            run = sp.run(args,cwd=work,input=prompt,text=True,capture_output=True,
                         env={**os.environ,"CODEX_HOME":str(private)},timeout=240)
            events = [json.loads(s) for s in run.stdout.splitlines() if s.startswith("{")]
            items = [e["item"] for e in events if "item" in e]
            kinds = [i["type"] for i in items]
            msgs = [i["text"] for i in items if i["type"]=="agent_message"]
            audit = dict(input_sha256=hashlib.sha256(prompt.encode()).hexdigest(),
                         exit=run.returncode,items=kinds,threads=[e.get("thread_id") for e in events if "thread_id" in e],
                         errors=[e.get("message",e.get("error")) for e in events if e["type"] in ["error","turn.failed"]])
            save(ROOT/"audit"/f"{ident}-{attempt}.json",audit)
            if set(kinds)-{"agent_message","reasoning"}:
                raise RuntimeError(f"Access exclusion {ident}")
            if msgs and run.returncode==0:
                return msgs[-1]
            time.sleep(2)
        raise RuntimeError(f"transport {ident}: {audit}")

def answer(msg,known):
    lines = "\n".join(s for s in msg.splitlines() if "?" in s or re.match(r"\s*(?:\d+[.)]|➡)",s))
    revealed = [(k,a) for k,parent,pattern,a in ROUTES if (not parent or parent in known)
                and re.search(pattern,lines,re.I)]
    known.update(k for k,a in revealed)
    return " ".join(a for k,a in revealed) or "I have no further decision on those questions right now."

def worker(pair):
    arm, ident = pair
    work = SCRATCH/arm
    base = COMMON + (work/"instructions.md").read_text()
    history = [dict(role="stakeholder",text=(work/"prompt.txt").read_text().strip())]
    known = set()
    for n in range(5):
        prompt = base+"\nConversation so far:\n"+json.dumps(history,ensure_ascii=False)
        msg = model(prompt,work,f"{ident}-{n}")
        history.append(dict(role="worker",text=msg))
        save(ROOT/"transcripts"/f"{ident}.json",history)
        if n==4 or ("?" not in msg and not re.search(r"^\s*\d+[.)].*",msg,re.M) and "brief" in msg.lower()):
            break
        reply = answer(msg,known)
        if n==3:
            reply += " Please deliver the brief now, identifying unresolved decisions."
        history.append(dict(role="stakeholder",text=reply))
    print("finished",ident,flush=True)

if __name__=="__main__":
    save(ROOT/"fixtures.json",{a:fixture(a) for a in ["full","concise","none"]})
    save(ROOT/"assignment.json",ORDER)
    for start in range(0,9,3):
        with cf.ThreadPoolExecutor(3) as pool:
            list(pool.map(worker, ORDER[start:start+3]))
