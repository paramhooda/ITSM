import { DEFAULT_WORKING_DAY_MINUTES, formatTarget } from '@itsm/shared';

/**
 * An SLA target in the units of the calendar it runs on: "4 bh" and "2 bd" for
 * working minutes on a business calendar (the day length is the calendar's
 * `dayMinutes`), "4h" and "2 days" on calendar time. One wrapper around the
 * shared `formatTarget` so the policies list, the drawer, the SLA card, the
 * portal table and the header line never print 1,620 working minutes as "27h".
 */
export function targetText(minutes: number | null | undefined, dayMinutes: number | null | undefined, calendarTime: boolean | null | undefined): string {
  if (minutes === null || minutes === undefined || isNaN(minutes)) return '—';
  return formatTarget(minutes, dayMinutes ?? DEFAULT_WORKING_DAY_MINUTES, !!calendarTime);
}

/** The tooltip behind a figure: what the minutes are and on which clock. */
export function targetTitle(minutes: number, dayMinutes: number | null | undefined, calendarTime: boolean | null | undefined): string {
  if (calendarTime) return `${minutes} minutes on a 24x7 clock`;
  const day = dayMinutes ?? DEFAULT_WORKING_DAY_MINUTES;
  return day >= 1440 ? `${minutes} minutes on a 24x7 calendar` : `${minutes} working minutes on a ${Math.round((day / 60) * 10) / 10}-hour business day`;
}

export function TargetText({ minutes, dayMinutes, calendarTime, className }: { minutes: number | null | undefined; dayMinutes: number | null | undefined; calendarTime: boolean | null | undefined; className?: string }) {
  if (minutes === null || minutes === undefined || isNaN(minutes)) return <span className={className}>—</span>;
  return (
    <span className={className} title={targetTitle(minutes, dayMinutes, calendarTime)}>
      {targetText(minutes, dayMinutes, calendarTime)}
    </span>
  );
}
