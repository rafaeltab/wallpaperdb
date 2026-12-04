"""Recompute the shared-log exclusions and selection from the recorded observations."""
import csv
from collections import defaultdict
from pathlib import Path
from statistics import median

directory = Path(__file__).parent


def read_table(filename):
    with (directory / filename).open() as stream:
        return list(csv.DictReader(stream, delimiter="\t"))


def shared_log_exclusions(accesses):
    owners = {}
    excluded = set()
    for event in sorted(accesses, key=lambda row: row["command_utc"]):
        owner = owners.get(event["log"])
        if owner and owner["packet"] != event["packet"]:
            if event["command_utc"] <= owner["session_end_utc"]:
                excluded.update([owner["packet"], event["packet"]])
            elif event["access"] != "truncate":
                excluded.add(event["packet"])
        if event["access"] == "truncate":
            owners[event["log"]] = event
    return excluded


excluded = shared_log_exclusions(read_table("log-access.tsv"))
scores = defaultdict(list)
for row in read_table("scorecard.tsv"):
    assert (row["status"] == "eligible") == (row["packet"] not in excluded)
    if row["packet"] not in excluded:
        points = sum(int(row[column]) for column in (
            "red", "mixed_case", "black", "multiplicity", "proportions",
            "alpha", "malformed", "legacy", "public_test", "local_policy",
        ))
        assert points == int(row["score"])
        scores[row["condition"]].append(points)

assert set(scores) == {"A", "B", "C"} and all(len(group) == 3 for group in scores.values())
selected = "C"
for candidate in ("B", "A"):
    if median(scores[candidate]) >= median(scores[selected]) + 2:
        selected = candidate
print(f"Excluded {sorted(excluded)}. Medians { {arm: median(group) for arm, group in scores.items()} }. Selected {selected}.")
