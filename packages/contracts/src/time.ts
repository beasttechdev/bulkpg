/**
 * Formats a UTC Date into the legacy PayIN space-separated IST timestamp:
 * "YYYY-MM-DD HH:mm:ss" in Asia/Kolkata (+05:30).
 */
export function formatIstTimestamp(date: Date): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '00';

  const hourRaw = get('hour');
  const hour = hourRaw === '24' ? '00' : hourRaw;

  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`;
}
