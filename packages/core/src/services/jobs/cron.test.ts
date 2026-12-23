import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../errors';
import {
	isValidCron,
	isValidTimeZone,
	nextOccurrence,
	occurrenceKey,
	occurrenceKeyToInstant,
	parseCron,
	previousOccurrence,
	previewJobSchedule,
} from './cron';

const at = (iso: string) => Date.parse(iso);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function occurrences(cron: string, timezone: string, after: string, count: number): string[] {
	return previewJobSchedule({ cron, timezone }, at(after)).occurrences.slice(0, count);
}

describe('previewJobSchedule', () => {
	it.each([
		['30 2 * * *', 'Europe/Berlin', '2026-03-28T23:00Z', '2026-03-29T01:30Z'],
		['30 2 * * *', 'Europe/Berlin', '2026-10-24T23:00Z', '2026-10-25T00:30Z'],
		['0 0 31 * *', 'UTC', '2026-04-01T00:00Z', '2026-05-31T00:00Z'],
	])('matches scheduler for %s in %s after %s', (cron, timezone, start, first) => {
		const preview = previewJobSchedule({ cron, timezone }, at(start));
		expect(preview.occurrences).toHaveLength(5);
		expect(at(preview.occurrences[0])).toBe(at(first));
		for (const timestamp of preview.occurrences) {
			expect(previousOccurrence(parseCron(cron), timezone, at(timestamp), 3 * HOUR)).toBe(
				at(timestamp),
			);
		}
	});

	it.each([
		['Europe/Berlin', '30 2 * * *', '2026-03-29T01:30Z'],
		['America/New_York', '30 2 * * *', '2026-03-08T07:30Z'],
		['Europe/London', '30 1 * * *', '2026-03-29T01:30Z'],
		['Australia/Lord_Howe', '15 2 * * *', '2026-10-03T15:45Z'],
	])('keeps shifted times in short windows after the jump in %s', (timezone, cron, iso) => {
		const instant = at(iso);
		const window = 10 * 60_000;
		const schedule = parseCron(cron);
		expect(nextOccurrence(schedule, timezone, instant - window)).toBe(instant);
		expect(previousOccurrence(schedule, timezone, instant, window)).toBe(instant);
		expect(previousOccurrence(schedule, timezone, instant + window, window)).toBe(instant);
		expect(previousOccurrence(schedule, timezone, instant + window + 1, window)).toBeNull();
		expect(previewJobSchedule({ cron, timezone }, instant).occurrences[0]).not.toBe(
			new Date(instant).toISOString(),
		);
	});

	it('merges shifted occurrences with real times only inside the gap', () => {
		const timezone = 'Europe/Berlin';
		expect(occurrences('*/15 2,3 * * *', timezone, '2026-03-29T01:14:59Z', 5)).toEqual([
			'2026-03-29T01:15:00.000Z',
			'2026-03-29T01:30:00.000Z',
			'2026-03-29T01:45:00.000Z',
			'2026-03-30T00:00:00.000Z',
			'2026-03-30T00:15:00.000Z',
		]);
		expect(occurrences('15 3 * * *', timezone, '2026-03-29T01:16Z', 1)).toEqual([
			'2026-03-30T01:15:00.000Z',
		]);
	});

	it('does not replay earlier UTC instants inside the second fall-back hour', () => {
		const now = at('2026-10-25T01:10Z');
		const timezone = 'Europe/Berlin';
		const cron = '30 2 * * *';
		expect(previewJobSchedule({ cron, timezone }, now).occurrences[0]).toBe(
			'2026-10-26T01:30:00.000Z',
		);
		expect(previousOccurrence(parseCron(cron), timezone, now, 5 * 60_000)).toBeNull();
		expect(nextOccurrence(parseCron('* * * * *'), timezone, now)).toBe(at('2026-10-25T02:00Z'));
	});

	it.each([
		['30 1 * * *', '2026-04-04T14:29Z', ['2026-04-04T14:30Z', '2026-04-05T15:00Z']],
		['* * * * *', '2026-04-04T14:59Z', ['2026-04-04T15:30Z', '2026-04-04T15:31Z']],
		['* * * * *', '2026-04-04T15:02Z', ['2026-04-04T15:30Z', '2026-04-04T15:31Z']],
		['25,40 2 * * *', '2026-10-03T15:29Z', ['2026-10-03T15:40Z', '2026-10-03T15:55Z']],
		['25,40 2 * * *', '2026-10-03T15:30Z', ['2026-10-03T15:40Z', '2026-10-03T15:55Z']],
		['0,30 2 * * *', '2026-10-03T15:29Z', ['2026-10-03T15:30Z', '2026-10-04T15:00Z']],
		['0,25,30,40 2 * * *', '2026-10-03T15:40Z', ['2026-10-03T15:55Z', '2026-10-04T15:00Z']],
	] as const)('orders %s across the Lord Howe transition after %s', (cron, start, expected) => {
		const timezone = 'Australia/Lord_Howe';
		expect(occurrences(cron, timezone, start, expected.length).map(at)).toEqual(expected.map(at));
		for (const instant of expected.map(at)) {
			expect(previousOccurrence(parseCron(cron), timezone, instant, 10 * 60_000)).toBe(instant);
		}
	});

	it('shows every minute even when a Workers tick only considers the latest', () => {
		const start = at('2026-09-02T06:00Z');
		const cron = '* * * * *';
		const preview = previewJobSchedule({ cron, timezone: 'UTC' }, start);
		expect(preview.occurrences.map(at)).toEqual([1, 2, 3, 4, 5].map((i) => start + i * 60000));
		expect(previousOccurrence(parseCron(cron), 'UTC', start + 300000, 300000)).toBe(
			at(preview.occurrences[4]),
		);
	});

	it('distinguishes an impossible date from an invalid zone', () => {
		const cron = '0 0 31 2 *';
		expect(previewJobSchedule({ cron, timezone: 'UTC' }, 0).occurrences).toEqual([]);
		expect(() => previewJobSchedule({ cron, timezone: 'Mars/Olympus' }, 0)).toThrow(
			ValidationError,
		);
	});
});

describe('parseCron', () => {
	it('normalizes whitespace and keeps the five fields', () => {
		expect(parseCron('  */15   9-17 1,15 jan-mar mon-fri ').expression).toBe(
			'*/15 9-17 1,15 jan-mar mon-fri',
		);
	});

	it('expands steps, ranges, lists, and names', () => {
		expect(occurrences('*/15 9-17 1,15 jan-mar mon-fri', 'UTC', '2026-01-01T00:00:00Z', 3)).toEqual(
			['2026-01-01T09:00:00.000Z', '2026-01-01T09:15:00.000Z', '2026-01-01T09:30:00.000Z'],
		);
		expect(occurrences('0 9 * JAN,dec SUN', 'UTC', '2026-09-02T00:00:00Z', 1)).toEqual([
			'2026-12-06T09:00:00.000Z',
		]);
	});

	it('treats day-of-week 7 as Sunday', () => {
		expect(occurrences('0 0 * * 7', 'UTC', '2026-09-02T00:00:00Z', 1)).toEqual([
			'2026-09-06T00:00:00.000Z',
		]);
	});

	it('steps over the whole field for `*/n` and dedupes overlapping lists', () => {
		expect(occurrences('*/30 */12 * * *', 'UTC', '2026-09-02T00:00:00Z', 3)).toEqual([
			'2026-09-02T00:30:00.000Z',
			'2026-09-02T12:00:00.000Z',
			'2026-09-02T12:30:00.000Z',
		]);
		expect(occurrences('0,0,30-30 * * * *', 'UTC', '2026-09-02T00:00:00Z', 2)).toEqual([
			'2026-09-02T00:30:00.000Z',
			'2026-09-02T01:00:00.000Z',
		]);
	});

	it.each([
		['* * * *', 'expected 5 fields'],
		['0 0 0 * * *', 'expected 5 fields'],
		['Jan 1 2030 12:34 GMT', 'one-time'],
		['@daily', 'expected 5 fields'],
		['60 * * * *', 'minute'],
		['* 24 * * *', 'hour'],
		['0 0 32 * *', 'day'],
		['0 0 * 13 *', 'month'],
		['0 0 * * 8', 'dayOfWeek'],
		['*/0 * * * *', 'stepping'],
		['5-1 * * * *', 'larger than'],
		['a * * * *', 'illegal characters'],
		['1,,2 * * * *', 'empty'],
		['1//2 * * * *', 'stepping'],
	])('rejects %s', (expression, detail) => {
		expect(() => parseCron(expression)).toThrow(ValidationError);
		expect(() => parseCron(expression)).toThrow(detail);
		expect(isValidCron(expression)).toBe(false);
	});
});

describe('isValidTimeZone', () => {
	it('accepts IANA names and rejects garbage or padding', () => {
		expect(isValidTimeZone('UTC')).toBe(true);
		expect(isValidTimeZone('Europe/Berlin')).toBe(true);
		expect(isValidTimeZone('Etc/GMT+1')).toBe(true);
		expect(isValidTimeZone('+02:00')).toBe(false);
		expect(isValidTimeZone('-0400')).toBe(false);
		expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
		expect(isValidTimeZone(' UTC')).toBe(false);
		expect(isValidTimeZone('')).toBe(false);
	});
});

describe('previousOccurrence', () => {
	const daily6 = parseCron('0 6 * * *');

	it('keeps cached zones separate and supports out-of-order evaluations', () => {
		const instant = at('2026-09-02T06:30:00Z');
		expect(previousOccurrence(daily6, 'UTC', instant, DAY)).toBe(at('2026-09-02T06:00:00Z'));
		expect(previousOccurrence(daily6, 'Europe/Berlin', instant, DAY)).toBe(
			at('2026-09-02T04:00:00Z'),
		);
		expect(previousOccurrence(daily6, 'UTC', instant - DAY, DAY)).toBe(at('2026-09-01T06:00:00Z'));
		expect(previousOccurrence(daily6, 'UTC', instant, DAY)).toBe(at('2026-09-02T06:00:00Z'));
	});

	it('finds the latest occurrence at or before `at` within the window', () => {
		expect(previousOccurrence(daily6, 'Europe/Berlin', at('2026-09-02T04:30:00Z'), HOUR)).toBe(
			at('2026-09-02T04:00:00Z'),
		);
	});

	it('includes an occurrence exactly at `at` and exactly at the window floor', () => {
		expect(previousOccurrence(daily6, 'UTC', at('2026-09-02T06:00:00Z'), 10 * 60_000)).toBe(
			at('2026-09-02T06:00:00Z'),
		);
		expect(previousOccurrence(daily6, 'UTC', at('2026-09-02T06:10:00Z'), 10 * 60_000)).toBe(
			at('2026-09-02T06:00:00Z'),
		);
	});

	it('returns null when the latest occurrence is older than the window', () => {
		expect(
			previousOccurrence(daily6, 'Europe/Berlin', at('2026-09-02T04:30:00Z'), 10 * 60_000),
		).toBeNull();
		expect(previousOccurrence(daily6, 'UTC', at('2026-09-02T06:00:30Z'), 0)).toBeNull();
	});

	it('does not round a millisecond window floor down to the previous second', () => {
		expect(
			previousOccurrence(daily6, 'UTC', at('2026-09-02T06:10:00.500Z'), 10 * 60_000),
		).toBeNull();
	});

	it('fires a wall time lost to the spring-forward gap once the clock catches up', () => {
		// Berlin springs 02:00 → 03:00 on 2026-03-29; 02:30 CET does not exist and
		// runs at 03:30 CEST (01:30Z) instead of being dropped for the day.
		const halfPastTwo = parseCron('30 2 * * *');
		expect(previousOccurrence(halfPastTwo, 'Europe/Berlin', at('2026-03-29T02:00:00Z'), DAY)).toBe(
			at('2026-03-29T01:30:00Z'),
		);
	});

	it('resolves the repeated fall-back hour to one instant', () => {
		// Berlin repeats 02:00–03:00 on 2026-10-25; 02:30 local exists twice.
		const halfPastTwo = parseCron('30 2 * * *');
		expect(
			previousOccurrence(halfPastTwo, 'Europe/Berlin', at('2026-10-25T02:00:00Z'), 3 * HOUR),
		).toBe(at('2026-10-25T00:30:00Z'));
		expect(occurrences('30 2 * * *', 'Europe/Berlin', '2026-10-24T23:00:00Z', 2)).toEqual([
			'2026-10-25T00:30:00.000Z',
			'2026-10-26T01:30:00.000Z',
		]);
	});

	it('honors Vixie OR semantics when both day fields are restricted', () => {
		// The 13th (a Sunday) and any Friday.
		const schedule = parseCron('0 0 13 * fri');
		expect(previousOccurrence(schedule, 'UTC', at('2026-09-13T12:00:00Z'), DAY)).toBe(
			at('2026-09-13T00:00:00Z'),
		);
		expect(previousOccurrence(schedule, 'UTC', at('2026-09-11T12:00:00Z'), DAY)).toBe(
			at('2026-09-11T00:00:00Z'),
		);
		expect(previousOccurrence(schedule, 'UTC', at('2026-09-10T12:00:00Z'), DAY)).toBeNull();
	});

	it('fires at most the latest occurrence after a long gap', () => {
		const everyMinute = parseCron('* * * * *');
		expect(previousOccurrence(everyMinute, 'UTC', at('2026-09-05T10:00:30Z'), 3 * DAY)).toBe(
			at('2026-09-05T10:00:00Z'),
		);
	});

	it('evaluates the weekday in the schedule’s zone, not UTC', () => {
		// Tuesday 00:00 in Auckland (UTC+12) is Monday 12:00Z.
		const tuesdayMidnight = parseCron('0 0 * * tue');
		expect(
			previousOccurrence(tuesdayMidnight, 'Pacific/Auckland', at('2026-09-07T13:00:00Z'), 2 * HOUR),
		).toBe(at('2026-09-07T12:00:00Z'));
	});
});

describe('nextOccurrence', () => {
	it('finds the next matching weekday', () => {
		expect(nextOccurrence(parseCron('0 9 * * mon'), 'UTC', at('2026-09-02T10:00:00Z'))).toBe(
			at('2026-09-07T09:00:00Z'),
		);
	});

	it('is strictly after `after`', () => {
		expect(nextOccurrence(parseCron('0 6 * * *'), 'UTC', at('2026-09-02T06:00:00Z'))).toBe(
			at('2026-09-03T06:00:00Z'),
		);
	});

	it('rolls across a year boundary and only fires on a real leap day', () => {
		expect(nextOccurrence(parseCron('0 0 1 1 *'), 'UTC', at('2026-12-31T23:59:00Z'))).toBe(
			at('2027-01-01T00:00:00Z'),
		);
		expect(nextOccurrence(parseCron('0 0 29 2 *'), 'UTC', at('2026-03-01T00:00:00Z'))).toBe(
			at('2028-02-29T00:00:00Z'),
		);
	});

	it('returns null for a schedule that never matches', () => {
		expect(nextOccurrence(parseCron('0 0 31 2 *'), 'UTC', at('2026-09-02T06:00:00Z'))).toBeNull();
		expect(
			previousOccurrence(parseCron('0 0 31 2 *'), 'UTC', at('2026-09-02T06:00:00Z'), DAY),
		).toBeNull();
	});
});

describe('occurrenceKey', () => {
	it('is the UTC minute, truncates seconds, and round-trips', () => {
		const instant = at('2026-09-02T06:00:00Z');
		expect(occurrenceKey(instant)).toBe('20260902T0600Z');
		expect(occurrenceKey(at('2026-09-02T06:00:59.999Z'))).toBe('20260902T0600Z');
		expect(occurrenceKeyToInstant('20260902T0600Z')).toBe(instant);
	});

	it('rejects malformed keys', () => {
		expect(occurrenceKeyToInstant('nope')).toBeNull();
		expect(occurrenceKeyToInstant('20260902T06Z')).toBeNull();
		expect(occurrenceKeyToInstant('')).toBeNull();
	});

	it.each([
		'20260230T0600Z',
		'20261301T0600Z',
		'20260931T0600Z',
		'20260902T2400Z',
		'20260902T0660Z',
	])('rejects the impossible UTC minute %s', (key) => {
		expect(occurrenceKeyToInstant(key)).toBeNull();
	});
});
