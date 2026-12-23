import { Button } from '@/components/ui/Button';
import { formatJobParameters } from '@/lib/jobs';
import { JobInputs } from './JobInputs';
import { parseJobInputs } from './jobInputValues';
import type { ParameterDraft } from './jobInputValues';

export function InputArea({
	label,
	onChange,
	rows = 2,
	...props
}: {
	label?: string;
	value: string;
	onChange: (text: string) => void;
	placeholder: string;
	disabled?: boolean;
	rows?: number;
	onBlur?: () => void;
}) {
	const input = (
		<textarea
			{...props}
			aria-label={label ?? 'Parameters'}
			className={
				label
					? 'mt-1 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-ring disabled:opacity-60'
					: 'block w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
			}
			rows={rows}
			spellCheck={false}
			onChange={(e) => onChange(e.target.value)}
		/>
	);
	if (!label) return input;
	return (
		<label className="block font-medium">
			{label}
			{input}
		</label>
	);
}

interface Props {
	value: ParameterDraft;
	onChange: (value: ParameterDraft) => void;
}

export function ParameterEditor({
	value: { schema, parameters },
	onChange,
	definition,
	disabled,
}: Props & { definition?: { onBlur: () => void }; disabled?: boolean }) {
	if (schema)
		return (
			<JobInputs
				schema={schema}
				values={parameters}
				onChange={(next) => onChange({ schema, parameters: next })}
				onSchemaChange={definition ? (next) => onChange({ schema: next, parameters }) : undefined}
			/>
		);
	return (
		<InputArea
			label={definition ? undefined : 'Parameters'}
			rows={definition ? 2 : 3}
			disabled={disabled}
			value={parameters}
			onChange={(text) => onChange({ parameters: text })}
			onBlur={definition?.onBlur}
			placeholder={definition ? 'region=eu-west-1\nlimit=100' : 'region=eu'}
		/>
	);
}

export function DefaultParameters({
	value,
	onChange,
	onBlur,
	error,
}: Props & {
	onBlur: () => void;
	error?: string;
}) {
	const { schema, parameters } = value;
	return (
		<div className="min-w-0 space-y-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-sm font-medium">Default parameters</span>
				{schema ? (
					<Button
						size="sm"
						variant="ghost"
						onPress={() => onChange({ parameters: formatJobParameters(parameters) })}
					>
						Remove input rules
					</Button>
				) : (
					<Button
						size="sm"
						isDisabled={!!error}
						onPress={() => {
							const values = parseJobInputs(undefined, parameters);
							const fields = Object.fromEntries(
								Object.keys(values).map((name) => [name, { type: 'string' as const }]),
							);
							onChange({ schema: { fields }, parameters: values });
						}}
					>
						Define typed inputs
					</Button>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				Job and run history readers can see these values. Don’t enter secrets.
			</p>
			<ParameterEditor value={value} onChange={onChange} definition={{ onBlur }} />
			{!schema && (
				<p className="text-xs text-muted-foreground">
					One <code>key=value</code> per line. Use JSON quotes to preserve whitespace.
				</p>
			)}
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
		</div>
	);
}
