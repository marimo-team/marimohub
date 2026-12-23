import { z } from 'zod';
import type { JobSchedule } from '@/types';

export const DEFAULT_TIME = '09:00';
export const frequency = z.enum(['manual', 'hourly', 'daily', 'weekdays', 'weekly', 'custom']);
export const frequencies: Record<z.infer<typeof frequency>, string> = {
	manual: 'Manual only',
	hourly: 'Hourly',
	daily: 'Daily',
	weekdays: 'Weekdays',
	weekly: 'Weekly',
	custom: 'Custom cron',
};
const draftFields = z.object({
	mode: frequency,
	time: z.string(),
	weekday: z.string(),
	custom: z.string().optional(),
	timezone: z.string(),
});

export type ScheduleDraft = z.infer<typeof draftFields>;

export const scheduleDraftSchema = draftFields.refine(
	(draft) => draft.mode === 'manual' || !!toJobSchedule(draft),
	'Complete the schedule',
);

export function localTimeZone() {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function fromJobSchedule(schedule?: JobSchedule): ScheduleDraft {
	const draft: ScheduleDraft = {
		mode: schedule ? 'custom' : 'manual',
		time: DEFAULT_TIME,
		weekday: '1',
		custom: schedule?.cron,
		timezone: schedule?.timezone ?? localTimeZone(),
	};
	// Only recognize expressions that the controls can reproduce byte for byte.
	const match = /^(\d{1,2}) (\*|\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(draft.custom ?? '');
	if (!schedule || !match) return draft;
	const [, minute, hour, day] = match;
	if (Number(minute) > 59 || Number(hour) > 23) return draft;
	const guided: ScheduleDraft = {
		...draft,
		custom: undefined,
		mode: hour === '*' ? 'hourly' : day === '*' ? 'daily' : day === '1-5' ? 'weekdays' : 'weekly',
		time: `${hour === '*' ? DEFAULT_TIME.slice(0, 2) : hour.padStart(2, '0')}:${minute.padStart(2, '0')}`,
		weekday: day.length === 1 && day !== '*' ? day : '1',
	};
	return toJobSchedule(guided)?.cron === schedule.cron ? guided : draft;
}

export function cronExpression({ mode, time, weekday, custom }: ScheduleDraft): string | undefined {
	if (mode === 'manual') return;
	if (mode === 'custom') return custom;
	if (!time) return;
	const [hour, minute] = time.split(':');
	const day = mode === 'weekdays' ? '1-5' : mode === 'weekly' ? weekday : '*';
	return `${Number(minute)} ${mode === 'hourly' ? '*' : Number(hour)} * * ${day}`;
}

export function toJobSchedule(draft: ScheduleDraft): JobSchedule | undefined {
	const cron = cronExpression(draft);
	return cron?.trim() && draft.timezone.trim() ? { cron, timezone: draft.timezone } : undefined;
}
