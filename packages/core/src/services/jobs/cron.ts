// Croner accepts seconds and nicknames by default. Jobs use five fields and
// evaluate without a callback so constructing a schedule never starts a timer.
import type { JobSchedule } from '../../schema';
import { Cron, CronDate } from 'croner';
import { BoundedLruMap } from '../../cache';
import { ValidationError } from '../../errors';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const compiledCrons = new BoundedLruMap<string, Cron>(1000);

export interface CronSchedule {
	readonly expression: string;
}

function invalid(expression: string, detail: string): ValidationError {
	return new ValidationError(`Invalid cron expression "${expression}": ${detail}`);
}

export function parseCron(expression: string): CronSchedule {
	const schedule = parseStoredCron(expression);
	if (cronFor(schedule).getOnce()) {
		throw invalid(expression, 'expected a recurring cron expression, not a one-time date');
	}
	return schedule;
}

// Older jobs could contain five-token dates that Croner interprets as one-time runs.
export function parseStoredCron(expression: string): CronSchedule {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) {
		throw invalid(
			expression,
			`expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
		);
	}
	const normalized = fields.join(' ');
	try {
		cronFor({ expression: normalized });
	} catch (err) {
		throw invalid(
			expression,
			err instanceof Error ? err.message.replace(/^CronPattern: /, '') : 'unparseable',
		);
	}
	return { expression: normalized };
}

export function isValidCron(expression: string): boolean {
	try {
		parseCron(expression);
		return true;
	} catch {
		return false;
	}
}

export function isValidTimeZone(timeZone: string): boolean {
	// Intl also accepts numeric offsets on some runtimes, but jobs require an IANA zone.
	if (timeZone.trim() !== timeZone || timeZone === '' || /^[+-]/.test(timeZone)) return false;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone });
		return true;
	} catch {
		return false;
	}
}

export function validateJobSchedule(schedule: JobSchedule): CronSchedule {
	const parsed = parseCron(schedule.cron);
	if (!isValidTimeZone(schedule.timezone)) {
		throw new ValidationError(
			`Unknown time zone "${schedule.timezone}"; use an IANA name such as UTC or Europe/Berlin`,
		);
	}
	return parsed;
}

function cronFor(schedule: CronSchedule, timeZone?: string): Cron {
	const key = `${schedule.expression}\0${timeZone ?? ''}`;
	let cron = compiledCrons.get(key);
	if (!cron) {
		cron = new Cron(schedule.expression, timeZone ? { timezone: timeZone } : { utcOffset: 0 });
		compiledCrons.set(key, cron);
	}
	return cron;
}

// Catch-up considers only the latest occurrence in the inclusive window.
export function previousOccurrence(
	schedule: CronSchedule,
	timeZone: string,
	atMs: number,
	windowMs: number,
): number | null {
	let cursor = atMs - windowMs - 1;
	let latest: number | null = null;
	for (;;) {
		const next = nextOccurrence(schedule, timeZone, cursor);
		if (next === null || next > atMs) return latest;
		latest = next;
		cursor = next;
	}
}

function offsetAt(instant: number, zone: string): number {
	const { year, month, day, hour, minute, second, ms } = new CronDate(new Date(instant), zone);
	return Date.UTC(year, month, day, hour, minute, second, ms) - instant;
}

function transition(zone: string, before: number, start: number, end: number): number {
	let lo = start;
	let hi = end;
	while (hi - lo > 1) {
		const mid = Math.floor((lo + hi) / 2);
		if (offsetAt(mid, zone) === before) lo = mid;
		else hi = mid;
	}
	return hi;
}

export function nextOccurrence(
	schedule: CronSchedule,
	zone: string,
	afterMs: number,
): number | null {
	const cron = cronFor(schedule);
	if (cron.getOnce()) {
		return cronFor(schedule, zone).nextRun(new Date(afterMs))?.getTime() ?? null;
	}

	if (zone === 'UTC') return cron.nextRun(new Date(afterMs))?.getTime() ?? null;

	// Match wall times on a UTC calendar. Croner's zone conversion can reorder
	// or skip matches when a transition splits an hour.
	const nextWall = (wall: number) => cron.nextRun(new Date(wall))?.getTime() ?? Infinity;
	const offset = offsetAt(afterMs, zone);
	const previous = offsetAt(afterMs - DAY, zone);
	const change = offset - previous;
	let cursor = afterMs + offset;
	let shifted = Infinity;
	const start = afterMs - Math.abs(change);
	if (change !== 0 && offsetAt(start, zone) === previous) {
		const at = transition(zone, previous, start, afterMs);
		if (change < 0) {
			// The first pass already covered the repeated wall times.
			cursor = at + previous - 1;
		} else {
			const missing = nextWall(afterMs + previous);
			if (missing < at + offset) shifted = missing - previous;
		}
	}

	const next = Math.min(shifted, resolveWallTime(zone, nextWall(cursor), nextWall));
	return Number.isFinite(next) ? next : null;
}

function resolveWallTime(zone: string, wall: number, nextWall: (after: number) => number): number {
	if (!Number.isFinite(wall)) return Infinity;
	// Start with the earlier offset so a repeated time fires on its first pass.
	const before = offsetAt(wall - DAY, zone);
	const first = wall - before;
	const after = offsetAt(first, zone);
	if (before === after) return first;

	const adjusted = wall - after;
	if (offsetAt(adjusted, zone) === after) return adjusted;

	// A missing wall time shifts forward. A real match just after the jump
	// can fire sooner, so consider both even when the cursor precedes the jump.
	const at = transition(zone, before, adjusted, first);
	return Math.min(first, nextWall(at + after - 1) - after);
}

export const JOB_PREVIEW_LIMIT = 5;

export function previewJobSchedule(schedule: JobSchedule, atMs: number) {
	const parsed = validateJobSchedule(schedule);
	const occurrences: string[] = [];
	let cursor = atMs;
	while (occurrences.length < JOB_PREVIEW_LIMIT) {
		const next = nextOccurrence(parsed, schedule.timezone, cursor);
		if (next === null) break;
		occurrences.push(new Date(next).toISOString());
		cursor = next;
	}
	return { evaluated_at: new Date(atMs).toISOString(), occurrences };
}

// Replicas must claim the same UTC minute even when their clocks disagree.
export function occurrenceKey(instantMs: number): string {
	return `${new Date(instantMs).toISOString().slice(0, 16).replaceAll(/[-:]/g, '')}Z`;
}

export function occurrenceKeyToInstant(key: string): number | null {
	const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/.exec(key);
	if (!match) return null;
	const [, y, mo, d, h, mi] = match;
	const instant = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
	return occurrenceKey(instant) === key ? instant : null;
}
