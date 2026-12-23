import { CalendarClock } from 'lucide-react';
import { z } from 'zod';
import { Button } from '@/components/ui/Button';
import { ComboBox } from '@/components/ui/ComboBox';
import type { JobSchedule } from '@/types';

const DEFAULT_TIME = '09:00';
const frequency = z.enum(['manual', 'hourly', 'daily', 'weekdays', 'weekly', 'custom']);
const frequencies: Record<z.infer<typeof frequency>, string> = {
	manual: 'Manual only',
	hourly: 'Hourly',
	daily: 'Daily',
	weekdays: 'Weekdays',
	weekly: 'Weekly',
	custom: 'Custom cron',
};
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));
const zones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])].map((id) => ({
	id,
	textValue: id,
}));

const draftFields = z.object({
	mode: frequency,
	time: z.string(),
	weekday: z.string(),
	custom: z.string().optional(),
	timezone: z.string(),
});

type ScheduleDraft = z.infer<typeof draftFields>;

export const scheduleDraftSchema = draftFields.refine(
	(draft) => draft.mode === 'manual' || !!toJobSchedule(draft),
	'Complete the schedule',
);

function localTimeZone() {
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

function cronExpression({ mode, time, weekday, custom }: ScheduleDraft): string | undefined {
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

const control =
	'h-9 min-w-0 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground shadow-sm focus-visible:ring-2 focus-visible:ring-ring';
const fieldLabel = 'flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground';

export function JobScheduleEditor({
	value,
	onChange,
}: {
	value: ScheduleDraft;
	onChange: (next: ScheduleDraft) => void;
}) {
	const { mode, timezone, time, custom, weekday } = value;
	const change = (patch: Partial<ScheduleDraft>) => onChange({ ...value, ...patch });
	const scheduled = mode !== 'manual';
	const setTimezone = (timezone: string) => change({ timezone });
	const search = timezone.trim().toLowerCase().replaceAll(' ', '_');
	const options = scheduled ? zones.filter((zone) => zone.id.toLowerCase().includes(search)) : [];
	return (
		<div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
			<label className={fieldLabel}>
				Schedule
				<select
					className={control}
					value={mode}
					onChange={(e) => {
						const next = frequency.parse(e.target.value);
						const patch: Partial<ScheduleDraft> = { mode: next, time: time || DEFAULT_TIME };
						if (next === 'custom' && custom === undefined) {
							patch.custom = cronExpression(value) ?? '0 9 * * *';
						}
						change(patch);
					}}
				>
					{frequency.options.map((id) => (
						<option key={id} value={id}>
							{frequencies[id]}
						</option>
					))}
				</select>
			</label>
			{mode === 'weekly' && (
				<label className={fieldLabel}>
					Day
					<select
						className={control}
						value={weekday}
						onChange={(e) => change({ weekday: e.target.value })}
					>
						{weekdays.map((day, i) => (
							<option key={day} value={i}>
								{day}
							</option>
						))}
					</select>
				</label>
			)}
			{mode === 'hourly' ? (
				<label className={fieldLabel}>
					Minute past hour
					<select
						className={control}
						value={time.slice(3)}
						onChange={(e) => change({ time: `${time.slice(0, 2)}:${e.target.value}` })}
					>
						{minutes.map((m) => (
							<option key={m}>{m}</option>
						))}
					</select>
				</label>
			) : mode === 'custom' ? (
				<label className={fieldLabel}>
					Cron expression
					<input
						aria-label="Cron expression"
						className={`${control} font-mono`}
						value={custom ?? ''}
						onChange={(e) => change({ custom: e.target.value })}
						spellCheck={false}
					/>
				</label>
			) : (
				mode !== 'manual' && (
					<label className={fieldLabel}>
						Time
						<input
							aria-label="Time"
							type="time"
							className={control}
							value={time}
							onChange={(e) => change({ time: e.target.value })}
						/>
					</label>
				)
			)}
			{scheduled && (
				<ComboBox
					className={mode === 'weekly' ? 'col-span-2 min-w-0 sm:col-span-1' : 'col-span-2 min-w-0'}
					label="Time zone"
					retainSelection
					inputValue={timezone}
					onInputChange={setTimezone}
					onSelect={setTimezone}
					options={options}
					renderOption={(option) => option.id}
					placeholder="Search cities or zones"
					autoCapitalize="none"
					spellCheck={false}
				/>
			)}
			{mode === 'custom' && (
				<span className="col-span-full text-xs text-muted-foreground">
					Minute, hour, day of month, month, day of week
				</span>
			)}
			{scheduled && !cronExpression(value)?.trim() && (
				<span className="col-span-full text-xs text-destructive">
					{mode === 'custom' ? 'Cron expression is required' : 'Time is required'}
				</span>
			)}
			{scheduled && !timezone.trim() && (
				<span className="col-span-full text-xs text-destructive">Time zone is required</span>
			)}
		</div>
	);
}

function formatter(timeZone: string) {
	try {
		return {
			date: new Intl.DateTimeFormat(undefined, {
				timeZone,
				weekday: 'short',
				month: 'short',
				day: 'numeric',
				year: 'numeric',
			}),
			time: new Intl.DateTimeFormat(undefined, {
				timeZone,
				hour: '2-digit',
				minute: '2-digit',
				hourCycle: 'h23',
			}),
		};
	} catch {
		return null;
	}
}

export function SchedulePreview({
	timezone,
	occurrences,
	error,
	onRetry,
}: {
	timezone: string;
	occurrences?: string[];
	error: Error | null;
	onRetry?: () => void;
}) {
	const local = localTimeZone();
	const scheduled = formatter(timezone);
	const columns = [
		{ label: 'Schedule', zone: scheduled ? timezone : 'UTC', fmt: scheduled ?? formatter('UTC') },
		{ label: 'Local', zone: local, fmt: formatter(local) },
	];
	return (
		<div aria-live="polite" className="rounded-lg bg-muted/50 p-3 text-xs">
			<div className="flex items-center gap-2 font-medium">
				<CalendarClock className="size-4" />
				Upcoming times
			</div>
			{error ? (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<p className="min-w-0 break-words text-destructive">{error.message}</p>
					{onRetry && (
						<Button type="button" size="sm" onPress={onRetry}>
							Retry preview
						</Button>
					)}
				</div>
			) : !occurrences ? (
				<p className="mt-2">Checking schedule…</p>
			) : occurrences.length === 0 ? (
				<p className="mt-2">This schedule has no upcoming occurrences.</p>
			) : (
				<table className="mt-2 w-full table-fixed text-left tabular-nums">
					<thead className="text-muted-foreground">
						<tr>
							{columns.map(({ label, zone }) => (
								<th key={label} scope="col" className="break-words pb-1 align-bottom font-medium">
									<span className="max-sm:block">{label}</span>{' '}
									<span className="max-sm:hidden">· </span>
									{zone}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{occurrences.map((instant) => {
							const date = new Date(instant);
							return (
								<tr key={instant} className="border-t border-border/60">
									{columns.map(({ label, fmt }) => (
										<td key={label} className="py-1 pr-1">
											<time dateTime={instant}>
												{fmt?.date.format(date)}{' '}
												<span className="font-medium max-sm:block">{fmt?.time.format(date)}</span>
											</time>
										</td>
									))}
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
			<details className="mt-2 text-muted-foreground">
				<summary className="cursor-pointer">Clock changes and dispatch timing</summary>
				<p className="mt-2">
					Repeated times fire once. Missing times shift forward by the clock change.
				</p>
				<p className="mt-1">
					The reference Workers deployment checks every five minutes. Queue delays, overlap rules
					and catch-up can change which runs start and when.
				</p>
			</details>
		</div>
	);
}
