import type { ListedProjectItem } from '@wallpaperdb/github-sdk';

export type ItemFilter = (item: ListedProjectItem) => boolean;

const kinds: Readonly<Record<string, ListedProjectItem['type']>> = {
  'is:issue': 'ISSUE',
  'is:pr': 'PULL_REQUEST',
};

/** GitHub compares the day an item itself was last changed, whatever happened to its content. */
const comparisons: Readonly<Record<string, (day: string, date: string) => boolean>> = {
  '>=': (day, date) => day >= date,
  '>': (day, date) => day > date,
  '<=': (day, date) => day <= date,
  '<': (day, date) => day < date,
};

function termFilter(term: string): ItemFilter | null {
  const kind = kinds[term];
  if (kind) return ({ type }) => type === kind;
  const [, operator, date] = /^updated:(>=|>|<=|<)(\d{4}-\d{2}-\d{2})$/.exec(term) ?? [];
  if (operator === undefined || date === undefined) return null;
  return ({ updatedAt }) => comparisons[operator](updatedAt.slice(0, 10), date);
}

export function itemFilter(query: string): ItemFilter | null {
  const filters = query.split(/\s+/).filter(Boolean).map(termFilter);
  if (filters.includes(null)) return null;
  return (item) => filters.every((matches) => matches?.(item));
}
