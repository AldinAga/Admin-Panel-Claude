import { Logger } from '@nestjs/common';
import { DomainError } from '../common/errors';

const logger = new Logger('UpdateWindow');
const warnedZones = new Set<string>(); // once per zone per process: this runs on every heartbeat

// Same shape as the CHECK on release_target.window_start/window_end, checked
// here first so a bad value is a 422 and never a constraint 500.
const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

const MIN_WINDOW_MINUTES = 10;
const windowInvalid = (message: string) => new DomainError('window_invalid', message, 422);
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// Update window (Ruling 2, D17): local HH:MM in an IANA zone, [start, end),
// wrapping midnight when start > end. Both null means any time.
export function assertWindow(start: string | null, end: string | null, tz: string): void {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
  } catch {
    throw windowInvalid(`Vremenska zona "${tz}" nije poznata.`);
  }
  if (start === null && end === null) return;
  if (start === null || end === null) throw windowInvalid('Prozor za ažuriranje mora imati i početak i kraj, ili nijedno.');
  if (!HHMM.test(start) || !HHMM.test(end)) throw windowInvalid('Početak i kraj prozora moraju biti u obliku HH:MM.');
  if (start === end) throw windowInvalid('Početak i kraj prozora ne smeju biti isti.');
  // A beat comes every 5 minutes; a shorter window can be missed every night.
  if ((minutesOf(end) - minutesOf(start) + 1440) % 1440 < MIN_WINDOW_MINUTES) {
    throw windowInvalid(`Prozor za ažuriranje mora trajati najmanje ${MIN_WINDOW_MINUTES} minuta.`);
  }
}

export function inWindow(now: Date, start: string | null, end: string | null, tz: string): boolean {
  if (start === null || end === null) return true;
  // h23, not hour12:false: the latter can render midnight as 24:00.
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    // A stored zone the runtime no longer knows: withhold the target rather than answer 500 on every beat.
    if (!warnedZones.has(tz)) {
      warnedZones.add(tz);
      logger.warn(`Update window zone "${tz}" is unknown to this runtime; no target is offered for it.`);
    }
    return false;
  }
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const m = part('hour') * 60 + part('minute');
  const s = minutesOf(start);
  const e = minutesOf(end);
  return s < e ? m >= s && m < e : m >= s || m < e;
}
