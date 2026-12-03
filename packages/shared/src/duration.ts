/**
 * SLA figures in the units of the calendar they run on.
 *
 * A target's minutes are working minutes on the calendar the clock resolved to,
 * so the same number means different things on different calendars: 1,080
 * minutes is "18h" on a 24x7 clock and "2 bd" (two business days) on the seeded
 * nine-hour business calendar. Everything that prints a target (the SLA policies
 * list, the drawer, the ticket's SLA card, the portal table, the timeline, the
 * assistant) goes through `formatTarget` with the day length of that calendar,
 * and everything that reads "2bd" typed by an administrator converts with the
 * same day length (`DurationInput`).
 */

export type WeeklyHours = Record<string, [string, string][]>;

/** The day length used when no calendar is known: the seeded Mon-Fri 09:00-18:00 business calendar. */
export const DEFAULT_WORKING_DAY_MINUTES = 540;

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function hm(text: string): number {
  const [h, m] = text.split(':').map((x) => parseInt(x, 10));
  return (h || 0) * 60 + (m || 0);
}

/**
 * The length of one working day on a calendar, in minutes: 1,440 on a 24x7
 * calendar, otherwise the longest weekday's total span (540 on the seeded
 * Mon-Fri 09:00-18:00 calendar, 720 on Extended Hours). A calendar with no
 * working time at all reads as 1,440, matching the engine, which falls back to
 * elapsed time on such a calendar. This is the unit "business day" is converted
 * with: a fulfilment class of 2 days is 2 × this many working minutes.
 */
export function workingDayMinutes(cal: { is24x7: boolean; hours?: WeeklyHours | null }): number {
  if (cal.is24x7) return 1440;
  let longest = 0;
  for (const key of DAY_KEYS) {
    const spans = cal.hours?.[key] ?? [];
    let total = 0;
    for (const [a, b] of spans) {
      const start = hm(a);
      let end = hm(b);
      if (end >= 1440 || (end === 0 && start > 0)) end = 1440;
      if (end > start) total += end - start;
    }
    if (total > longest) longest = total;
  }
  return longest > 0 ? Math.min(longest, 1440) : 1440;
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/**
 * One formatter for every SLA figure. A target's minutes are working minutes on
 * the calendar the clock resolved to, so the unit depends on that calendar:
 *   calendar time (24x7)         90 → "90 min", 240 → "4h", 1620 → "1d 3h", 2880 → "2 days"
 *   working time, 540-minute day 90 → "90 min", 240 → "4 bh", 1620 → "3 bd", 1080 → "2 bd", 600 → "1 bd 1 bh"
 * A figure under three hours that is not a whole number of hours stays in
 * minutes ("90 min", "150 min"), the way a desk says it. `dayMinutes` is
 * `workingDayMinutes` of that calendar (the ticket's calendar snapshot, the
 * policy's calendar in the administration list); `calendarTime` is the target's
 * 24x7 flag, which prints elapsed units whatever the day length.
 */
export function formatTarget(minutes: number, dayMinutes: number, calendarTime: boolean): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60 || (m < 180 && m % 60 !== 0)) return `${m} min`;
  if (calendarTime || dayMinutes >= 1440) {
    if (m < 1440) {
      const h = Math.floor(m / 60);
      const rem = m % 60;
      return rem ? `${h}h ${rem}m` : `${h}h`;
    }
    const d = Math.floor(m / 1440);
    const remH = Math.floor((m % 1440) / 60);
    const remM = m % 60;
    if (!remH && !remM) return plural(d, 'day');
    return remM ? `${d}d ${remH}h ${remM}m` : `${d}d ${remH}h`;
  }
  const day = dayMinutes > 0 ? dayMinutes : DEFAULT_WORKING_DAY_MINUTES;
  const parts: string[] = [];
  let rest = m;
  if (rest >= day) {
    const d = Math.floor(rest / day);
    parts.push(`${d} bd`);
    rest -= d * day;
  }
  if (rest >= 60) {
    const h = Math.floor(rest / 60);
    parts.push(`${h} bh`);
    rest -= h * 60;
  }
  if (rest > 0) parts.push(`${rest} min`);
  return parts.join(' ');
}

/** A fulfilment class as the engine reads it: hours and whole days from the option's metadata. */
export interface FulfilmentShape {
  hours: number;
  days: number;
}

/** The resolution target of a class in working minutes of a calendar whose day is `dayMinutes` long. */
export const fulfilmentClassMinutes = (cls: FulfilmentShape, dayMinutes: number) => Math.round(cls.hours * 60 + cls.days * dayMinutes);

/**
 * The class in words for a requester: "2 business days", "4 business hours",
 * "1 business day 4 business hours"; on a 24x7 clock, where a business day is a
 * calendar day, "2 days, 24x7" and "4 hours, 24x7".
 */
export function fulfilmentWords(cls: FulfilmentShape, calendarTime: boolean): string {
  const parts: string[] = [];
  if (cls.days > 0) parts.push(plural(cls.days, calendarTime ? 'day' : 'business day'));
  if (cls.hours > 0) parts.push(plural(cls.hours, calendarTime ? 'hour' : 'business hour'));
  if (!parts.length) return calendarTime ? 'no target, 24x7' : 'no target';
  return calendarTime ? `${parts.join(' ')}, 24x7` : parts.join(' ');
}
