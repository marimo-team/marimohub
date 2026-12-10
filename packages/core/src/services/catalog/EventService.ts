import { iterateBucketPages } from './storage';
import type { Bucket } from '../../ports/bucket';
import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { Millis } from '../../duration';
import { BadRequestError } from '../../errors';
import { createEventId } from '../../ids';
import type { UserId } from '../../ids';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import { EventIdempotencyMarkerSchema, EventSchema, readStored } from '../../schema';
import type { Event } from '../../schema';
import { parseUtcDate } from '../../utcDate';
import { putIfAbsent } from './cas';

export const MAX_EVENT_RANGE_DAYS = 30;
const DAY_MS = Millis.days(1);

export interface EventListOptions {
	from: string;
	to: string;
	limit: number;
	cursor?: string;
	event?: string;
	actor?: string;
	projectId?: string;
}

export interface EventPage {
	items: Event[];
	nextCursor: string | null;
}

interface EventCursor {
	ts?: string;
	date: string;
	id: string;
}

function parseEventIdempotencyMarker(value: string, key: string) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (err) {
		throw new Error(`Invalid event idempotency marker at ${key}`, { cause: err });
	}
	const result = EventIdempotencyMarkerSchema.safeParse(parsed);
	if (!result.success) {
		throw new Error(`Invalid event idempotency marker at ${key}`, { cause: result.error });
	}
	return result.data;
}

function encodeCursor(cursor: EventCursor): string {
	return btoa(JSON.stringify([cursor.date, cursor.id, cursor.ts]));
}

function decodeCursor(value: string | undefined): EventCursor | null {
	if (!value) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(atob(value));
	} catch {
		throw new BadRequestError('Invalid event pagination cursor');
	}
	if (
		!Array.isArray(parsed) ||
		(parsed.length !== 2 && parsed.length !== 3) ||
		typeof parsed[0] !== 'string' ||
		parseUtcDate(parsed[0]) === null ||
		typeof parsed[1] !== 'string' ||
		parsed[1].length === 0
	) {
		throw new BadRequestError('Invalid event pagination cursor');
	}
	const [date, id, ts] = parsed;
	if (ts !== undefined && (typeof ts !== 'string' || !Number.isFinite(Date.parse(ts)))) {
		throw new BadRequestError('Invalid event pagination cursor');
	}
	return { date, id, ts };
}

function previousDate(date: string): string {
	return new Date(Date.parse(`${date}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
}

function assertValidEventRange(from: string, to: string): void {
	const fromTime = parseUtcDate(from);
	if (fromTime === null) throw new BadRequestError(`Invalid UTC date: ${from}`);
	const toTime = parseUtcDate(to);
	if (toTime === null) throw new BadRequestError(`Invalid UTC date: ${to}`);
	if (fromTime > toTime) throw new BadRequestError('Event range start must not be after its end');
	if ((toTime - fromTime) / DAY_MS + 1 > MAX_EVENT_RANGE_DAYS) {
		throw new BadRequestError(`Event ranges cannot exceed ${MAX_EVENT_RANGE_DAYS} days`);
	}
}

function matches(event: Event, options: EventListOptions): boolean {
	if (options.event !== undefined && event.event !== options.event) return false;
	if (options.actor !== undefined && event.actor !== options.actor) return false;
	if (options.projectId !== undefined && event.project_id !== options.projectId) return false;
	return true;
}

export class EventService {
	constructor(private readonly bucket: Bucket) {}

	async append(
		event: { event: string; actor: UserId } & Record<string, unknown>,
		options: { id?: string; timestamp?: string; onlyIfAbsent?: boolean } = {},
	): Promise<void> {
		const now = options.timestamp ? new Date(options.timestamp) : new Date();
		const date = now.toISOString().slice(0, 10);
		const eventId = createEventId();

		const fullEvent = {
			id: eventId,
			...event,
			schema_version: 1 as const,
			ts: now.toISOString(),
		};

		// One immutable object per event. Object stores have no atomic append, so a
		// shared per-day file would lose events under concurrent writers (a
		// read-modify-write race). Per-event objects are write-safe with no locking.
		const body = JSON.stringify(fullEvent);
		if (!options.onlyIfAbsent) {
			await this.bucket.put(paths.event(date, eventId), body);
			return;
		}

		const idempotencyId = options.id ?? eventId;
		const markerKey = paths.eventIdempotency(date, idempotencyId);
		const candidate = JSON.stringify({ event_id: eventId, body });
		const created = await putIfAbsent(this.bucket, markerKey, candidate);
		const storedMarker = created ? null : await this.bucket.get(markerKey);
		if (!created && !storedMarker) {
			throw new Error(`Event idempotency marker disappeared at ${markerKey}`);
		}
		const storedBody = storedMarker ? await storedMarker.text() : candidate;
		const marker = parseEventIdempotencyMarker(storedBody, markerKey);
		await putIfAbsent(this.bucket, paths.event(date, marker.event_id), marker.body);
	}

	async getEvents(date: string): Promise<Event[]> {
		const prefix = paths.eventsForDate(date);
		const idempotencyPrefix = paths.eventIdempotencyForDate(date);
		const events: Event[] = [];

		// Keys are monotonic ULIDs, so prefix-listing returns events in append order.
		// Pages are sequential (cursor-driven), but the reads within a page run in
		// bounded-parallel; mapWithConcurrency preserves order, so append order holds.
		for await (const result of iterateBucketPages(this.bucket, { prefix })) {
			const page = await mapWithConcurrency(
				result.objects.filter((obj) => !obj.key.startsWith(idempotencyPrefix)),
				BUCKET_SCAN_CONCURRENCY,
				async (obj) => {
					const body = await this.bucket.get(obj.key);
					if (!body) return;
					// One corrupt/legacy event object must not make the whole day's audit
					// log unreadable — skip it (logged) rather than throwing.
					try {
						const event = await readStored(EventSchema, body, obj.key);
						const filename = obj.key.slice(prefix.length);
						return { ...event, id: filename.replace(/\.json$/, '') };
					} catch (err) {
						logOperationalError(
							'stored_object_skipped',
							{ operation: 'event.list', object: obj.key },
							err,
						);
						return;
					}
				},
			);
			for (const event of page) {
				if (event) events.push(event);
			}
		}

		return events;
	}

	async listEvents(options: EventListOptions): Promise<EventPage> {
		if (!Number.isInteger(options.limit) || options.limit <= 0) {
			throw new BadRequestError('Event page limit must be a positive integer');
		}
		assertValidEventRange(options.from, options.to);
		const cursor = decodeCursor(options.cursor);
		if (cursor && (cursor.date < options.from || cursor.date > options.to)) {
			throw new BadRequestError('Event pagination cursor is outside the requested date range');
		}

		const found: { event: Event; date: string }[] = [];
		let date = cursor?.date ?? options.to;

		while (date >= options.from && found.length <= options.limit) {
			const events = await this.getEvents(date);
			events.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) || b.id.localeCompare(a.id));
			const boundary =
				cursor?.date === date
					? (cursor.ts ?? events.find((event) => event.id === cursor.id)?.ts)
					: undefined;
			for (const event of events) {
				if (cursor?.date === date) {
					const delta = boundary ? Date.parse(event.ts) - Date.parse(boundary) : 0;
					if (delta > 0 || (delta === 0 && event.id.localeCompare(cursor.id) >= 0)) continue;
				}
				if (!matches(event, options)) continue;
				found.push({ event, date });
				if (found.length > options.limit) break;
			}
			date = previousDate(date);
		}

		const page = found.slice(0, options.limit);
		const last = page[page.length - 1];
		return {
			items: page.map(({ event }) => event),
			nextCursor:
				found.length > options.limit && last
					? encodeCursor({ date: last.date, id: last.event.id, ts: last.event.ts })
					: null,
		};
	}
}
