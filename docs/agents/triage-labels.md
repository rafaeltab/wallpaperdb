# Triage labels

| Label | Meaning |
| --- | --- |
| `needs-triage` | Maintainer needs to evaluate this issue |
| `needs-info` | Waiting on reporter for more information |
| `ready-for-agent` | Ready for autonomous implementation, including necessary investigation |
| `ready-for-human` | Needs maintainer attention or a human decision before an agent can proceed |
| `wontfix` | Will not be actioned |

Finish triage with exactly one of these labels. Choose `ready-for-agent` when the evidence, scope, and acceptance criteria let an agent proceed without a human decision. An unknown root cause alone doesn't need a human. Agent-ready work is `Planned` or later in the [project](issue-tracker.md#project-lifecycle).

## Deferred work

`future-work` marks an open issue the maintainer has postponed. It's a tag, not a triage label: the issue keeps its other labels and its project status. Leave `future-work` issues out of routine triage and priority overviews, for example with `-label:future-work`, unless the user names one. Remove the tag when the work comes back.
