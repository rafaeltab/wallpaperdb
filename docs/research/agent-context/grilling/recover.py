"""Recover a discarded CLI response using the identical hashed worker input."""
import itertools
from runner import *

def recover(pair):
    arm,ident=pair
    path = ROOT/"transcripts"/f"{ident}.json"
    h=json.loads(path.read_text())
    n=len(h)//2-1
    if n==4:
        return
    work=SCRATCH/arm
    base=COMMON+(work/"instructions.md").read_text()
    known=set()
    for turn in h[2::2]:
        known.update(k for k,_,_,ans in FRAGMENTS if ans in turn["text"])
    def sync():
        if known.intersection({"sender","work"}):
            known.add("audience")
        if known.intersection({"medium","privacy"}):
            known.add("delivery")
    sync()
    while n<4:
        record=ROOT/"audit"/f"{ident}-{n+1}-0.json"
        def prompt(reply):
            return base+"\nConversation so far:\n"+json.dumps(h+[dict(role="stakeholder",text=reply)],ensure_ascii=False)
        suffix=" Please deliver the brief now, identifying unresolved decisions." if n==3 else ""
        if record.exists():
            target=json.loads(record.read_text())["input_sha256"]
            choices=[(k,ans) for k,parent,_,ans in FRAGMENTS if not parent or parent in known]
            options=(subset for count in range(len(choices)+1) for subset in itertools.combinations(choices,count))
            for subset in options:
                reply=(" ".join(ans for _,ans in subset) or "I have no further decision on those questions right now.")+suffix
                if hashlib.sha256(prompt(reply).encode()).hexdigest()==target:
                    break
            else:
                raise RuntimeError("hash recovery failed")
            known.update(k for k,_ in subset)
            sync()
            record.rename(record.with_suffix(".discarded.json"))
        else:
            reply=answer(h[-1]["text"],known,f"{ident}-{n}-recovery")
            if reply is None:
                return
            reply+=suffix
        msg=model(prompt(reply),work,f"{ident}-{n+1}")
        h.extend([dict(role="stakeholder",text=reply),dict(role="worker",text=msg)])
        save(path,h)
        n+=1
    print("recovered",ident,flush=True)
if __name__=="__main__":
    for arm in ["full","concise","none"]:
        fixture(arm)
    pairs=[p for p in ORDER if any("error" in json.loads(file.read_text())["items"] for file in (ROOT/"audit").glob(f"{p[1]}-*.json")) and len(json.loads((ROOT/"transcripts"/f"{p[1]}.json").read_text()))<10]
    with cf.ThreadPoolExecutor(4) as pool:
        list(pool.map(recover,pairs))
