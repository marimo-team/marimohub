import { useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/Button';
import { FormDialog } from '@/components/ui/FormDialog';
import { formatJobParameters } from '@/lib/jobs';
import { JobInputs } from './JobInputs';
import { parameterText, parseJobInputs } from './jobInputValues';
import type { InputValues } from './jobInputValues';
import { errorMessage } from '@/lib/errors';
import type { Job, JobRun } from '@/types';
import type { RunInputs } from '@/api/hooks';

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const tagsSchema = z.record(key, z.string().max(256));
const metadataSchema = z.record(key, z.union([z.string().max(2048), z.number(), z.boolean()]));

function parseMap<T extends object>(label: string, text: string, schema: z.ZodType<T>) {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`${label} must be a JSON object.`);
	}
	const result = schema.safeParse(value);
	if (!result.success)
		throw new Error(
			`Check ${label.toLowerCase()} keys and values. Use short keys starting with a letter and flat values.`,
		);
	if (
		Object.keys(result.data).length > 32 ||
		new TextEncoder().encode(JSON.stringify(result.data)).length > 8192
	) {
		throw new Error(`${label} must fit in 32 entries and 8192 bytes.`);
	}
	return result.data;
}

function InputArea({
	label,
	value,
	onChange,
	placeholder,
	disabled,
	rows = 2,
}: {
	label: string;
	value: string;
	onChange: (text: string) => void;
	placeholder: string;
	disabled?: boolean;
	rows?: number;
}) {
	return (
		<label className="block font-medium">
			{label}
			<textarea
				aria-label={label}
				className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-ring disabled:opacity-60"
				rows={rows}
				spellCheck={false}
				value={value}
				placeholder={placeholder}
				disabled={disabled}
				onChange={(e) => onChange(e.target.value)}
			/>
		</label>
	);
}

interface Props {
	job: Job;
	previous?: JobRun;
	version?: string | null;
	pending: boolean;
	refreshing: boolean;
	retryRefresh?: () => void;
	onClose: () => void;
	onRun: (inputs: RunInputs) => Promise<void>;
}

export function RunInputsDialog({
	job,
	previous,
	version,
	pending,
	refreshing,
	retryRefresh,
	onClose,
	onRun,
}: Props) {
	const defaults = formatJobParameters(job.parameters);
	const [editedParameters, setEditedParameters] = useState<string | InputValues>();

	const parameters = editedParameters ?? (previous ? previous.parameters : job.parameters) ?? {};
	const schema = job.parameter_schema;
	const typed = schema && typeof parameters !== 'string';
	const [useDefaults, setUseDefaults] = useState(false);
	const [tags, setTags] = useState('');
	const [metadata, setMetadata] = useState('');
	const [error, setError] = useState('');
	function setParameters(value: string | InputValues) {
		setEditedParameters(value);
		setError('');
	}
	const submit = async () => {
		if (pending || refreshing || retryRefresh) return;
		setError('');
		try {
			const inputs: RunInputs = {};
			if (!useDefaults) inputs.parameters = parseJobInputs(schema, parameters);
			if (tags.trim()) inputs.tags = parseMap('Tags', tags, tagsSchema);
			if (metadata.trim()) inputs.metadata = parseMap('Metadata', metadata, metadataSchema);
			await onRun(inputs);
		} catch (err) {
			setError(errorMessage(err));
		}
	};
	return (
		<FormDialog
			isOpen
			title={previous ? 'Run again' : 'Run with inputs'}
			width="lg"
			onClose={onClose}
			onSubmit={() => void submit()}
			isPending={pending}
			submitDisabled={refreshing || !!retryRefresh}
			submitLabel="Queue run"
			pendingLabel="Queuing…"
		>
			<fieldset
				disabled={pending}
				className="min-w-0 space-y-2 text-xs sm:space-y-4 [overflow-wrap:anywhere]"
			>
				<div className="space-y-1">
					<p className="text-sm font-medium">{job.name || job.id}</p>
					<p>Uses current saved source and job settings. Edits apply only to this run.</p>
					{previous && (
						<p className="text-muted-foreground">
							Previous version · {previous.source_version_id ?? 'Unavailable'}
							<br />
							Current version · {refreshing ? 'Checking…' : (version ?? 'Unavailable')}
						</p>
					)}
				</div>
				{previous && (
					<div className="grid gap-3 sm:grid-cols-2">
						<div>
							Previous parameters
							<pre className="mt-1 whitespace-pre-wrap rounded-md bg-muted p-2">
								{previous.parameters
									? formatJobParameters(previous.parameters) || 'None'
									: 'Unavailable or empty'}
							</pre>
						</div>
						<div>
							Current defaults
							<pre className="mt-1 whitespace-pre-wrap rounded-md bg-muted p-2">
								{defaults || 'None'}
							</pre>
						</div>
					</div>
				)}
				<div>
					<label className="flex items-center gap-2">
						<input
							aria-label="Use current defaults at submission"
							type="checkbox"
							checked={useDefaults}
							onChange={(e) => {
								setUseDefaults(e.target.checked);
								setError('');
							}}
						/>
						Use current defaults at submission
					</label>
					<div className="mt-3 space-y-2">
						{useDefaults && typed && !previous && (
							<pre className="whitespace-pre-wrap rounded-md bg-muted p-2">
								{defaults || 'None'}
							</pre>
						)}
						{typed && !useDefaults && (
							<JobInputs schema={schema} values={parameters} onChange={setParameters} />
						)}
						{!typed && (
							<InputArea
								label="Parameters"
								rows={3}
								disabled={useDefaults}
								value={useDefaults ? defaults : parameterText(parameters)}
								onChange={setParameters}
								placeholder="region=eu"
							/>
						)}
						<p className="text-muted-foreground">
							{useDefaults
								? 'The run will use the latest saved defaults.'
								: typed
									? 'These inputs replace all defaults for this run.'
									: 'Enter one key=value per line. This replaces all defaults. Leave blank for no parameters.'}
						</p>
					</div>
				</div>
				<div>
					{previous?.tags && (
						<Button
							size="sm"
							variant="ghost"
							className="float-right"
							onPress={() => setTags(JSON.stringify(previous.tags, null, 2))}
						>
							Copy previous tags
						</Button>
					)}
					<InputArea
						label="Tags (optional JSON)"
						value={tags}
						onChange={setTags}
						placeholder='{"region":"eu"}'
					/>
					<p className="text-muted-foreground">
						Use string values. Tags cannot change after submission.
					</p>
				</div>
				<details>
					<summary className="mb-2 cursor-pointer font-medium">Advanced · Initial metadata</summary>
					<InputArea
						label="Metadata (optional JSON)"
						value={metadata}
						onChange={setMetadata}
						placeholder='{"sample":true,"batch":2}'
					/>
					Use strings, numbers or booleans. Computed results are never copied.
				</details>
				<p className="rounded-md bg-muted p-2 sm:p-3">
					Keep secrets out of these fields.{' '}
					{job.consumer_history === 'shared'
						? 'Other users with shared history can see tags, metadata and completed parameters.'
						: 'You and editors can see inputs. Sharing history can expose them to others.'}
				</p>
				{retryRefresh && (
					<div role="alert" className="flex flex-wrap items-center justify-between gap-2">
						Could not verify access.
						<Button size="sm" isDisabled={refreshing} onPress={retryRefresh}>
							Retry refresh
						</Button>
					</div>
				)}
				{error && (
					<p role="alert" className="text-destructive">
						{error}
					</p>
				)}
			</fieldset>
		</FormDialog>
	);
}
