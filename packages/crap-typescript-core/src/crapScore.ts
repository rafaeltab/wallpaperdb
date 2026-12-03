// Modified by WallpaperDB: retain only the used score calculation; see ../UPSTREAM.md.
export function calculateCrapScore(
  complexity: number,
  coveragePercent: number | null,
): number | null {
  if (coveragePercent === null) {
    return null;
  }
  const uncovered = 1.0 - coveragePercent / 100.0;
  return complexity * complexity * uncovered * uncovered * uncovered + complexity;
}
