export const problems = 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/';
export function problem(status: number, type: string, title: string) {
  return { type: `${problems}${type}.md`, title, status };
}
