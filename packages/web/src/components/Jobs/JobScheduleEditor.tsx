import { CalendarClock } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ComboBox } from '@/components/ui/ComboBox';
import {
	DEFAULT_TIME,
	frequency,
	frequencies,
	localTimeZone,
	cronExpression,
} from './scheduleDraft';
import type { ScheduleDraft } from './scheduleDraft';

const weekdays = Object.entries([
	'Sunday',
	'Monday',
	'Tuesday',
	'Wednesday',
	'Thursday',
	'Friday',
	'Saturday',
]);
const minutes = Array.from({ length: 60 }, (_, i): [string, string] => {
	const minute = String(i).padStart(2, '0');
	return [minute, minute];
});
const zones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])].map((id) => ({
	id,
	textValue: id,
}));

const control =
	'h-9 min-w-0 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground shadow-sm focus-visible:ring-2 focus-visible:ring-ring';
const fieldLabel = 'flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground';

function selectField(
	label: string,
	selected: string,
	options: [string, string][],
	onChange: (value: string) => void,
) {
	return (
		<label className={fieldLabel}>
			{label}
			<select className={control} value={selected} onChange={(e) => onChange(e.target.value)}>
				{options.map(([id, text]) => (
					<option key={id} value={id}>
						{text}
					</option>
				))}
			</select>
		</label>
	);
}

export function JobScheduleEditor({
	value,
	onChange,
}: {
	value: ScheduleDraft;
	onChange: (next: ScheduleDraft) => void;
}) {
	const { mode, timezone } = value;
	const scheduled = mode !== 'manual';
	const change = (patch: Partial<ScheduleDraft>) => onChange({ ...value, ...patch });
	const setTimezone = (timezone: string) => change({ timezone });
	const search = timezone.trim().toLowerCase().replaceAll(' ', '_');
	const options = scheduled ? zones.filter((zone) => zone.id.toLowerCase().includes(search)) : [];
	return (
		<div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
			{renderFrequency(value, change)}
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
				renderTimes(timezone, occurrences)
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

function renderFrequency(value: ScheduleDraft, change: (patch: Partial<ScheduleDraft>) => void) {
	const { mode, time, custom, weekday } = value;
	const label = mode === 'custom' ? 'Cron expression' : 'Time';
	return (
		<>
			{selectField('Schedule', mode, Object.entries(frequencies), (id) => {
				const next = frequency.parse(id);
				const patch: Partial<ScheduleDraft> = { mode: next, time: time || DEFAULT_TIME };
				if (next === 'custom' && custom === undefined) {
					patch.custom = cronExpression(value) ?? '0 9 * * *';
				}
				change(patch);
			})}
			{mode === 'weekly' && selectField('Day', weekday, weekdays, (weekday) => change({ weekday }))}
			{mode === 'hourly'
				? selectField('Minute past hour', time.slice(3), minutes, (minute) =>
						change({ time: `${time.slice(0, 2)}:${minute}` }),
					)
				: mode !== 'manual' && (
						<label className={fieldLabel}>
							{label}
							<input
								aria-label={label}
								type={mode === 'custom' ? 'text' : 'time'}
								className={mode === 'custom' ? `${control} font-mono` : control}
								value={mode === 'custom' ? (custom ?? '') : time}
								onChange={(e) =>
									change(mode === 'custom' ? { custom: e.target.value } : { time: e.target.value })
								}
								spellCheck={false}
							/>
						</label>
					)}
		</>
	);
}

function renderTimes(timezone: string, occurrences: string[]) {
	const local = localTimeZone();
	const scheduled = formatter(timezone);
	const columns = [
		{ label: 'Schedule', zone: scheduled ? timezone : 'UTC', fmt: scheduled ?? formatter('UTC') },
		{ label: 'Local', zone: local, fmt: formatter(local) },
	];
	return (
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
	);
}
