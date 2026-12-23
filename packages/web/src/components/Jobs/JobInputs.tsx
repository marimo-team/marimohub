import { useId, useState } from 'react';
import { Plus, Settings2, Trash2 } from 'lucide-react';
import { JOB_PARAMETER_KEY_PATTERN, MAX_JOB_PARAMETERS } from '@marimo-hub/core/job-parameters';
import { TextField } from '@/components/ui/TextField';
import { Button } from '@/components/ui/Button';
import { withEntry } from './jobInputValues';
import type { InputField, InputSchema, InputValues } from './jobInputValues';

const control =
	'w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11';
const textFieldClass = 'min-w-0 max-md:[&_input]:h-11';
const caption = 'flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground';

const bounds = [
	['min', 'Minimum'],
	['max', 'Maximum'],
] as const;

type Props = {
	schema: InputSchema;
	values: InputValues;
	onChange: (values: InputValues) => void;
	onSchemaChange?: (schema: InputSchema) => void;
	status?: 'ready' | 'unavailable' | 'unauthorized';
};

function ValueField({
	name,
	field,
	value,
	disabled,
	change,
}: {
	name: string;
	field: InputField;
	value: string | undefined;
	disabled: boolean;
	change: (value: string | undefined) => void;
}) {
	const id = useId();
	const options =
		field.type === 'choice'
			? field.choices
			: field.type === 'boolean'
				? ['true', 'false']
				: undefined;
	const label = field.label || name;
	const emptyAction = value === undefined ? 'Send empty' : 'Omit';
	const invalidChoice = options && value !== undefined && value !== '' && !options.includes(value);
	const invalidEmpty = value === '' && field.type !== 'string';
	const hints = [field.help];
	if (disabled) hints.push('Omit another value to set this input.');
	if (field.type === 'number') {
		for (const [key, title] of bounds) {
			if (field[key] !== undefined) hints.push(`${title} ${field[key]}`);
		}
	}
	const hint = hints.filter(Boolean).join(' · ');
	const props = {
		id,
		disabled,
		className: control,
		value: value ?? '',
		'aria-required': field.required,
		'aria-invalid': invalidEmpty || invalidChoice || undefined,
		'aria-describedby': hint ? `${id}-hint` : undefined,
	};
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="flex min-h-6 items-center justify-between gap-2">
				<label htmlFor={id} className="min-w-0 text-sm font-medium wrap-anywhere">
					{label}
					{field.required && (
						<span aria-hidden className="text-primary">
							{' '}
							*
						</span>
					)}
					{field.label && field.label !== name && (
						<>
							{' '}
							<code className="ml-1 text-xs font-normal text-muted-foreground">{name}</code>
						</>
					)}
				</label>
				{!field.required && (field.type === 'string' || value === '') && (
					<Button
						size="sm"
						variant="ghost"
						aria-label={`${emptyAction} ${label}`}
						isDisabled={disabled}
						onPress={() => change(value === undefined ? '' : undefined)}
					>
						{emptyAction}
					</Button>
				)}
			</div>
			{options ? (
				<select {...props} onChange={(e) => change(e.target.value || undefined)}>
					<option value="">{field.required ? 'Choose a value' : 'Not set'}</option>
					{invalidChoice && (
						<option value={value} disabled>
							{value} (no longer available)
						</option>
					)}
					{[...new Set(options.filter(Boolean))].map((option) => (
						<option key={option} value={option}>
							{option}
						</option>
					))}
				</select>
			) : field.type === 'number' ? (
				<input
					{...props}
					inputMode="decimal"
					placeholder={field.required ? 'Enter a number' : 'Not set'}
					onChange={(e) => change(e.target.value || undefined)}
				/>
			) : (
				<textarea
					{...props}
					rows={value?.includes('\n') ? 3 : 1}
					className={`${control} block`}
					placeholder={value === undefined ? 'Not set' : 'Empty string'}
					onChange={(e) => change(e.target.value)}
				/>
			)}
			{invalidEmpty && (
				<p className="text-xs text-destructive">An empty string is invalid for this type.</p>
			)}
			{hint && (
				<p id={`${id}-hint`} className="text-xs text-muted-foreground wrap-anywhere">
					{hint}
				</p>
			)}
		</div>
	);
}

function Toggle({
	label,
	checked,
	onChange,
}: {
	label: string;
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<label className="flex items-center gap-2">
			<input
				type="checkbox"
				className="accent-primary"
				aria-label={label}
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
			/>
			{label}
		</label>
	);
}

function RuleText({
	label,
	value,
	rows,
	onChange,
}: {
	label: string;
	value: string;
	rows: number;
	onChange: (value: string) => void;
}) {
	return (
		<label className={`${caption} col-span-2`}>
			{label}
			<textarea
				className={control}
				aria-label={label}
				value={value}
				rows={rows}
				onChange={(e) => onChange(e.target.value)}
			/>
		</label>
	);
}

function FieldSettings({
	name,
	field,
	change,
	remove,
}: {
	name: string;
	field: InputField;
	change: (field: InputField) => void;
	remove: () => void;
}) {
	const { label, help, required } = field;
	function changeType(type: string) {
		const base = { label, help, required };
		if (type === 'choice') change({ ...base, type, choices: [] });
		if (type === 'string' || type === 'number' || type === 'boolean') change({ ...base, type });
	}
	return (
		<details className="text-sm">
			<summary
				aria-label={`Input settings for ${name}`}
				className="max-md:min-h-11 flex cursor-pointer items-center gap-1.5 py-1 text-xs font-medium text-primary"
			>
				<Settings2 size={14} /> Input settings
			</summary>
			<div className="mt-2 grid grid-cols-2 gap-3 border-t pt-3">
				<label className={caption}>
					Type
					<select
						className={control}
						value={field.type}
						onChange={(e) => changeType(e.target.value)}
					>
						<option value="string">Text</option>
						<option value="choice">Choice</option>
						<option value="number">Number</option>
						<option value="boolean">Boolean</option>
					</select>
				</label>
				<TextField
					className={textFieldClass}
					label="Label"
					value={label ?? ''}
					placeholder={name}
					onChange={(value) => change({ ...field, label: value || undefined })}
				/>
				<RuleText
					label="Help text"
					rows={2}
					value={help ?? ''}
					onChange={(value) => change({ ...field, help: value || undefined })}
				/>
				{field.type === 'number' &&
					bounds.map(([bound, title]) => (
						<label className={caption} key={bound}>
							{title}
							<input
								className={control}
								aria-label={title}
								type="number"
								step="any"
								value={field[bound] ?? ''}
								onChange={(e) =>
									change({
										...field,
										[bound]: e.target.value === '' ? undefined : e.target.valueAsNumber,
									})
								}
							/>
						</label>
					))}
				{field.type === 'choice' && (
					<RuleText
						label="Choices, one per line"
						rows={Math.min(8, Math.max(3, field.choices.length))}
						value={field.choices.join('\n')}
						onChange={(value) => change({ ...field, choices: value.split('\n') })}
					/>
				)}
				<div className="col-span-2 flex flex-wrap items-center justify-between gap-2 text-xs">
					<Toggle
						label="Required"
						checked={required ?? false}
						onChange={(checked) => change({ ...field, required: checked })}
					/>
					<Button
						size="sm"
						variant="ghost"
						aria-label={`Remove definition for ${name}`}
						onPress={remove}
					>
						<Trash2 size={14} />
						Remove rule
					</Button>
				</div>
			</div>
		</details>
	);
}

function AddKey({ keys, add }: { keys: string[]; add: (key: string) => void }) {
	const [key, setKey] = useState('');
	const errorId = useId();
	const error =
		key && !JOB_PARAMETER_KEY_PATTERN.test(key)
			? 'Start with a letter. Use up to 64 letters, digits, underscores or hyphens.'
			: keys.includes(key)
				? 'This key already exists.'
				: undefined;
	function addKey() {
		if (!key || error) return;
		add(key);
		setKey('');
	}
	return (
		<div>
			<div className="flex items-end gap-2">
				<TextField
					className={`${textFieldClass} grow`}
					label="Parameter key"
					value={key}
					onChange={setKey}
					placeholder="e.g. region"
					isInvalid={!!error}
					aria-describedby={error ? errorId : undefined}
					onKeyDown={(event) => {
						if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
						event.preventDefault();
						addKey();
					}}
				/>
				<Button className="h-9" isDisabled={!key || !!error} onPress={addKey}>
					<Plus size={14} />
					Add input
				</Button>
			</div>
			{error && (
				<p id={errorId} role="alert" className="mt-1 text-xs text-destructive">
					{error}
				</p>
			)}
		</div>
	);
}

export function JobInputs({ schema, values, onChange, onSchemaChange, status = 'ready' }: Props) {
	if (status !== 'ready')
		return (
			<output className="text-sm text-muted-foreground">
				{status === 'unauthorized'
					? 'You don’t have permission to use these inputs.'
					: 'Job inputs are unavailable.'}
			</output>
		);
	const fieldKeys = Object.keys(schema.fields);
	const valueKeys = Object.keys(values);
	const keys = [...new Set([...fieldKeys, ...valueKeys])];
	const canAddRule = !!onSchemaChange && fieldKeys.length < MAX_JOB_PARAMETERS;
	const valuesFull = valueKeys.length >= MAX_JOB_PARAMETERS;
	const canAddValue = !valuesFull && schema.unknown_keys !== 'reject';
	function setValue(key: string, value: string | undefined) {
		onChange(withEntry(values, key, value));
	}
	function setRule(key: string, field?: InputField) {
		onSchemaChange?.({ ...schema, fields: withEntry(schema.fields, key, field) });
	}
	return (
		<div className="min-w-0 space-y-4 text-sm">
			<p className="text-xs leading-5 text-muted-foreground">
				Anyone who can read the job or run history may see these values. Don’t enter secrets.
			</p>
			{keys.map((key) => {
				const defined = Object.hasOwn(schema.fields, key);
				const supplied = Object.hasOwn(values, key);
				const field: InputField = defined ? schema.fields[key] : { type: 'string' };
				const unknown = !defined && schema.unknown_keys === 'reject';
				return (
					<div
						key={key}
						className={onSchemaChange ? 'space-y-2 rounded-lg border bg-card p-3' : 'space-y-1'}
					>
						<ValueField
							field={field}
							name={key}
							value={supplied ? values[key] : undefined}
							disabled={valuesFull && !supplied}
							change={(value) => setValue(key, value)}
						/>
						{unknown && (
							<p className="text-xs text-destructive">
								This key isn’t allowed. Omit it{canAddRule ? ' or add a rule' : ''}.
							</p>
						)}
						{onSchemaChange && defined && (
							<FieldSettings
								name={key}
								field={field}
								change={(next) => setRule(key, next)}
								remove={() => setRule(key)}
							/>
						)}
						{canAddRule && !defined && (
							<Button variant="ghost" size="sm" onPress={() => setRule(key, field)}>
								Add rule
							</Button>
						)}
					</div>
				);
			})}
			{(canAddRule || canAddValue) && (
				<AddKey
					keys={keys}
					add={(key) => (canAddRule ? setRule(key, { type: 'string' }) : setValue(key, ''))}
				/>
			)}
			{onSchemaChange && (
				<Toggle
					label="Reject keys without a rule"
					checked={schema.unknown_keys === 'reject'}
					onChange={(reject) =>
						onSchemaChange({ ...schema, unknown_keys: reject ? 'reject' : 'allow' })
					}
				/>
			)}
		</div>
	);
}
