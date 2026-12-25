/**
 * Format aspect ratio to readable format (e.g., "16:9" or "1.78")
 */
export function formatAspectRatio(ratio: number): string {
  const commonRatios: Record<string, string> = {
    '1.00': '1:1',
    '1.33': '4:3',
    '1.50': '3:2',
    '1.78': '16:9',
    '2.33': '21:9',
  };

  const rounded = ratio.toFixed(2);
  return commonRatios[rounded] || rounded;
}

/**
 * Format ISO date to readable format (e.g., "Dec 20, 2024, 3:45 PM")
 */
export function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'UTC',
  });
}

/**
 * Truncate ID for display (e.g., "wlpr_01JFABC...")
 */
export function truncateId(id: string): string {
  if (id.length <= 15) {
    return id;
  }
  return `${id.slice(0, 12)}...`;
}
