def valid_count: type == "number" and . >= 0 and . == floor;

def valid_workspace:
  (.workspace | type == "string" and length > 0)
  and ([.eligibleSourceFiles, .processed, .total, .pending, .errors] | all(.[]; valid_count))
  and (.complete | type == "boolean")
  and (.counts | type == "object" and all(.[]; valid_count));

def valid_report:
  (.outcome as $outcome | ["completed", "no-changes", "incomplete", "failed", "cancelled"] | index($outcome) != null)
  and (.selectedWorkspaces | type == "array" and length > 0 and all(.[]; valid_workspace));

def observed($count):
  if .complete then $count
  elif .processed > 0 then "\($count) observed"
  else "Unavailable"
  end;

def workspace_status:
  if .preparation.outcome == "failed" then "Preparation failed"
  elif .preparation.outcome == "budget-exhausted" then "Preparation budget exhausted"
  elif .preparation.outcome == "cancelled" then "Preparation cancelled"
  elif .complete then "Complete"
  else "Incomplete"
  end;

def workspace_row:
  [
    .workspace,
    workspace_status,
    observed(.counts.Survived // 0),
    observed(.counts.NoCoverage // 0),
    "\(.processed) / \(.total)",
    .pending,
    .errors
  ] | "| " + join(" | ") + " |";

def first_line: split("\n")[0];

if valid_report | not then
  error("Invalid mutation outcome or selected workspace results")
elif $ARGS.named.outcomeOnly then
  .outcome
else
  [.selectedWorkspaces[] | select(.eligibleSourceFiles > 0)] as $selected
  | [
      "## Mutation testing",
      "",
      "Advisory analysis outcome **\(.outcome)**.",
      (.scope | strings | "Scope **\(.)**."),
      (.inputIdentity | strings | "Input identity `\(.)`."),
      (if .checkpointSaved == true then "Checkpoint saved for continuation."
       elif .checkpointSaved == false then "Checkpoint unavailable."
       else empty
       end),
      "",
      (if ($selected | length) == 0 then
        "No eligible workspace sources were selected."
      else
        "| Workspace | Status | Surviving mutants | No coverage | Processed / discovered | Pending | Errors |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
        ($selected[] | workspace_row)
      end),
      "",
      (.diagnostic, .error, .publicationError | strings | first_line),
      ($selected[] | select(.preparation.error) | "- **\(.workspace) preparation** \(.preparation.error | first_line)"),
      (
        .stages[]?
        | (.fixtureError // .cleanupError // .error // .diagnostic) as $diagnostic
        | "- **\(.workspace)/\(.suite)** \(.outcome), \(.executed // 0) executed, \(.reused // 0) reused, \(.selectedTests // 0) coverage-selected test invocations"
          + (if $diagnostic then ". \($diagnostic | first_line)" else "" end)
      )
    ]
  | join("\n")
end
