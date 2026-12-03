import { useEffect, useState } from 'react';
import { DEFAULT_WORKING_DAY_MINUTES, formatTarget } from '@itsm/shared';
import { cn } from '@/lib/utils';

/**
 * Parses "4h", "2d", "30m", "1d 4h 30m", "90" (minutes) into minutes, and the
 * business units an SLA target is written in: "4bh" (business hours, 60 minutes
 * each) and "2bd" (business days, `dayMinutes` each: 540 on the seeded nine-hour
 * calendar, 720 on Extended Hours, 1,440 on 24x7). Returns null when empty, NaN
 * when invalid.
 */
export function parseDuration(text: string, dayMinutes = DEFAULT_WORKING_DAY_MINUTES): number | null {
  const s = text.trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
  const re = /(\d+(?:\.\d+)?)\s*(bd|bh|business\s*days?|business\s*hours?|d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|w|week|weeks)\b/g;
  let total = 0;
  let matched = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const n = Number(m[1]);
    const unit = m[2].replace(/\s+/g, '');
    const business = unit.startsWith('b');
    const u = business ? unit.replace(/^business/, 'b')[1] : unit[0];
    total += business ? (u === 'd' ? n * dayMinutes : n * 60) : u === 'w' ? n * 7 * 1440 : u === 'd' ? n * 1440 : u === 'h' ? n * 60 : n;
    matched += m[0];
  }
  if (!matched || matched.replace(/\s/g, '') !== s.replace(/\s/g, '')) return NaN;
  return Math.round(total);
}

/** Formats minutes compactly in elapsed units: 30m, 4h, 1d 4h, 2d. For working minutes on a business calendar use `formatTarget`. */
export function formatDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || isNaN(minutes)) return '';
  const m = Math.max(0, Math.round(minutes));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (mm || !parts.length) parts.push(`${mm}m`);
  return parts.join(' ');
}

export interface DurationInputProps {
  value: number | null;
  onChange: (minutes: number | null) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  title?: string;
  width?: number;
  /**
   * How the stored minutes read. `elapsed` (the default) shows "4h" and "2d" and
   * is right for a 24x7 clock. `working` is for a target measured in working
   * minutes on a business calendar: the box shows the minutes as stored (the
   * unit the engine counts in) and a hint beside it reads them in business
   * units ("≈ 2 bd"), converted with `dayMinutes`; typing "2bd" yields 1,080 on
   * the nine-hour calendar and 1,440 on Extended Hours.
   */
  units?: 'elapsed' | 'working';
  /** The working day of the calendar the target runs on; 540 when unknown. */
  dayMinutes?: number;
}

/** Text input for durations in minutes; accepts 4h / 2d / 30m / 1d 4h / 2bd / 4bh / plain minutes. */
export function DurationInput({ value, onChange, placeholder = 'e.g. 4h', className, disabled, size = 'md', title, width, units = 'elapsed', dayMinutes = DEFAULT_WORKING_DAY_MINUTES }: DurationInputProps) {
  const working = units === 'working';
  const show = (v: number | null) => (v === null || v === undefined || isNaN(v) ? '' : working ? String(Math.round(v)) : formatDuration(v));
  const [text, setText] = useState(show(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setText(show(value));
    setInvalid(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, working]);
  const commit = () => {
    const parsed = parseDuration(text, dayMinutes);
    if (parsed !== null && isNaN(parsed)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== value) onChange(parsed);
    setText(show(parsed));
  };
  const input = (
    <input
      type="text"
      title={title ?? (invalid ? (working ? 'Enter a duration like 4h, 2bd, 4bh or minutes' : 'Enter a duration like 4h, 2d or 30m') : working ? 'Working minutes on the calendar; type 2bd or 4bh to convert' : undefined)}
      value={text}
      disabled={disabled}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      }}
      style={width ? { width, flex: 'none' } : undefined}
      className={cn('input', size === 'sm' && 'py-1 px-2 text-[12.5px] h-7', invalid && 'border-red-500 focus:border-red-500', className)}
    />
  );
  if (!working) return input;
  // The hint reads the stored minutes in the calendar's business units, so "1080" on a nine-hour calendar reads "≈ 2 bd".
  const hint = value !== null && value !== undefined && !isNaN(value) && value >= 60 ? `≈ ${formatTarget(value, dayMinutes, false)}` : null;
  return (
    <span className="inline-flex items-center gap-1 min-w-0">
      {input}
      {hint && <span className="text-[11px] text-subtle whitespace-nowrap tnum" data-testid="duration-hint">{hint}</span>}
    </span>
  );
}
