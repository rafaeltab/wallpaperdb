# Software Factory

The Software Factory coordinates trusted implementation issues through verified PR readiness. This operational context supports repository development rather than wallpaper or contributor behavior.

## Language

The terms for action planning, managed rebases, and landing describe the accepted target design.

**Factory agnostic**:
Applicable independently of the particular Software Factory's project and workflow policies.

**Factory specific**:
Defined by the project and workflow policies of a particular Software Factory, here WallpaperDB's.

**Eligible for factory management**:
A Project item that satisfies the factory's policies for being picked up. Eligibility alone does not place the item under factory control.

**Relevant for factory scope**:
A Project item that matters to the planner's decisions about work the factory can pick up. Relevant items can be unmanaged and need not themselves be eligible for factory management.

**Factory managed**:
A Project item placed under factory control by the planner's decision to start it. The existence of an associated PR or agent activity alone does not establish factory management.

**Project canvas**:
The visual overview of Project items and their dependencies in the Software Factory.
_Avoid_: Board view, canvas view

**Project item**:
A distinct unit of project work represented on the Project canvas, such as an issue or pull request.
_Avoid_: Card, node

**Item dependency link**:
A visible connection on the Project canvas showing that one Project item depends on another. Its direction identifies the prerequisite and the dependant.
_Avoid_: Edge route, edge, connector

**Ready issue**:
An open implementation issue authorized for autonomous pickup by a trusted maintainer whose Project status is Planned. Readiness for pickup does not by itself mean its blockers are satisfied or execution capacity is available.
_Avoid_: Unblocked issue, running job

**Prerequisite**:
An issue whose verified changes must be available before dependent work can start. A prerequisite can be satisfied by ready unmerged work that Factory published or by verified default-branch landing.
_Avoid_: Parent spec

**Frontier**:
The ready issues whose prerequisites are satisfied and whose required code can be made available for execution. Membership does not reserve capacity or authorize a planner to bypass admission checks.

**Plan proposal**:
A planner's recommendation for work to add to the action plan. A proposal remains advisory until Factory accepts it.
_Avoid_: Execution authorization

**Action plan**:
The accepted actions and their dependencies. Later plan proposals can extend it by referencing actions Factory already knows about.

**Action dependency**:
A requirement that one action complete before another can proceed. A dependent action can use the completed action's result, such as a published PR.

**Waiting**:
The state of an action with an incomplete action dependency.
_Avoid_: Waiting for capacity, awaiting a maintainer answer

**Included issue code**:
Verified changes from an existing issue that a selected issue requires in its execution base. Inclusion identifies required code, not unfinished work to be scheduled.
_Avoid_: Conflict, future prerequisite

**Execution cycle**:
One Factory scheduling pass that observes current work, considers additions to the action plan, and dispatches eligible actions.

**Admission**:
The durable reservation of a distinct issue for factory execution. Continuing, repairing or rebasing that issue does not create another admission.
_Avoid_: Thread launch, stage start

**General sync**:
One complete read of the WallpaperDB Project's issues, their blockers and their pull requests. Admission decisions take every GitHub fact from the latest complete general sync, apart from the fresh admission check.
_Avoid_: Poll, refresh, issue inspection

**Fresh admission check**:
The one reread of a candidate issue, its direct blockers and their PRs' current CI that Factory makes immediately before an admission. It can only reject an admission planned from the latest sync; it never makes work admissible.
_Avoid_: Issue inspection, re-verification

**Admission allowance**:
The limit on distinct issue reservations, including reservations whose external launch outcome is uncertain. It is separate from how many jobs can be active simultaneously.
_Avoid_: Concurrency

**Concurrency**:
The limit on simultaneous active work, including review, publication, CI waits and active recovery. Parked work releases active capacity without restoring its consumed admission. It limits execution, not planning; accepted actions beyond it wait in the action plan.
_Avoid_: Admission allowance

**Job**:
The retained execution of one admitted issue, including its scope and progress through delivery. A job continues across questions, repairs and service restarts.
_Avoid_: Agent turn, PR

**Stage**:
A bounded responsibility within a job's delivery, such as implementation, independent review, publication, babysitting or CI observation. Finishing an agent turn is not necessarily completing its stage.

**Managed thread**:
A thread owned by a retained job or recovery operation, or a descendant of that owning thread. Management continues until verified landing and completion of outstanding factory responsibilities, including when the thread is archived or has no PR.
_Avoid_: Linked thread

**Factory activity**:
Current coordination work performed by the Software Factory, such as gathering planning information or requesting a plan proposal. It is distinct from a job's delivery stage.
_Avoid_: Job stage

**Factory status**:
A summary of current factory coordination and managed job execution, including managed waits. Idle means no managed coordination, execution or wait is underway, independently of whether new work can start.

**Parked job**:
A job awaiting a maintainer answer whose context and progress are retained. It is neither cancelled nor a satisfied prerequisite for dependent work.
_Avoid_: Completed job, failed issue

**Provider-limited**:
A job held because the latest run of its owning thread or a descendant failed on a provider usage limit. The factory sends no automatic instruction and spends no reconciliation attempt; T3's limit resume or a maintainer continues it.
_Avoid_: Waiting, failed job

**Continuation**:
Further execution of an existing job or recovery operation without another distinct admission. Active capacity can still be required before it proceeds.
_Avoid_: New job, new admission

**Implementation retry**:
A manually requested new attempt of a conclusively stopped, unsuccessful implementation. It uses fresh agent context and a new isolated worktree at the retained original base, preserving the previous attempt and consuming no additional admission. It is distinct from continuing an existing worker or resending an uncertain command.

**Manual session repair**:
A maintainer continues an implementation in its existing owning thread and worktree after the factory has recorded unsuccessful completion. The factory retains the same job, admission and logical delivery, observes the continuation and advances only after validating its successful receipt. Provider run numbers may reject older continuations; completion never requires one predicted run number. It does not send a repair prompt or create a worker.

**Ready for merge**:
The current PR comparison has satisfied its applicable acceptance, review and CI requirements. This is a delivery handoff, not proof that the issue has landed.
_Avoid_: Landed, merged, Done

**Done**:
A Project item for which all work it currently intends to perform is complete. This does not mean its PR has merged or received GitHub review approval, and is distinct from the GitHub Project status named Done.

**Landed**:
A Project item whose changes have reached `main`, directly or through a stack. See the [landing decision](./docs/adr/0014-recognize-github-delivery-to-main.md).
_Avoid_: Ready for merge, closed issue

**Stack**:
A linear sequence of dependent PR layers in which later work includes earlier layers' changes. It can contain changes that have not yet landed.

**Managed rebase**:
Factory's operation to move one PR onto a new base and publish the result. It includes conflict resolution when Git cannot complete the rebase on its own.

**Restack**:
A change to the ordering or base of a stack, carried out by rebasing its affected PRs.

**Simple resolution**:
A conflict resolution that preserves functionality without substantial changes.
_Avoid_: Clean rebase

**Complex resolution**:
A conflict resolution requiring substantial changes to reconcile the intended behaviors of the affected issues.
_Avoid_: Simple resolution

**Uncertain outcome**:
An external operation may have succeeded, but its owning execution cannot yet establish the result. Uncertainty is not proof of failure or permission to repeat the operation.
_Avoid_: Failed operation
