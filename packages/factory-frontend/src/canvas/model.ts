import type { FactoryV2Snapshot, WorkItem } from '@wallpaperdb/factory-http-contract';
export type Board = FactoryV2Snapshot;
export type IssueId = keyof Board['entities']['issues'];
export type Issue = Board['entities']['issues'][IssueId];
export type PullRequest =
  Board['entities']['pullRequests'][keyof Board['entities']['pullRequests']];
export type Stage = WorkItem['section'];
export const stages: { id: Stage; name: string }[] = [
  { id: 'planned', name: 'Planned' },
  { id: 'working', name: 'Working' },
  { id: 'in-review', name: 'In review' },
  { id: 'unclassified', name: 'Unclassified' },
];
export function subject(board: Board, item: WorkItem) {
  return item.subject.kind === 'issue'
    ? board.entities.issues[item.subject.issueId]
    : board.entities.pullRequests[item.subject.pullRequestId];
}
export function metadataIssue(board: Board, item: WorkItem) {
  const id = item.subject.kind === 'issue' ? item.subject.issueId : item.subject.metadataIssueId;
  return id ? board.entities.issues[id] : undefined;
}
export function issueIds(item: WorkItem): readonly IssueId[] {
  return item.subject.kind === 'issue' ? [item.subject.issueId] : item.subject.issueIds;
}
export function title(entity?: Issue | PullRequest) {
  return entity?.metadata.state === 'known' ? entity.metadata.value.title : 'Title unavailable';
}
