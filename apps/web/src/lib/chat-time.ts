/**
 * Chat timestamps in the reader's own time zone. Messages are stored as UTC instants, so a seller in Bali writing at
 * 15:00 WITA shows as 10:00 to a buyer in Moscow; "today" and "yesterday" are decided on the reader's calendar too.
 * These helpers run in the browser only (the chat loads its messages client-side), where the time zone is the device's.
 */

/** The reader's IANA time zone, e.g. "Asia/Makassar" or "Europe/Moscow"; UTC when the browser does not say. */
export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const dayKeyFormatters = new Map<string, Intl.DateTimeFormat>();

/** "2026-12-02": the calendar day of `date` in `timeZone`. Used to group messages and to compare days. */
export function dayKey(date: Date, timeZone: string): string {
  let formatter = dayKeyFormatters.get(timeZone);
  if (!formatter) {
    // en-CA formats as YYYY-MM-DD.
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dayKeyFormatters.set(timeZone, formatter);
  }
  return formatter.format(date);
}

/** How many calendar days `date` lies before `now` in `timeZone`: 0 = today, 1 = yesterday. */
export function daysAgo(date: Date, now: Date, timeZone: string): number {
  const toUtcMidnight = (key: string) => Date.parse(`${key}T00:00:00Z`);
  return Math.round((toUtcMidnight(dayKey(now, timeZone)) - toUtcMidnight(dayKey(date, timeZone))) / 86_400_000);
}
