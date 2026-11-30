import { useEffect, useId, useRef, useState } from 'react';
import { basicSetup } from 'codemirror';
import { EditorView } from '@codemirror/view';
import { json, jsonParseLinter } from '@codemirror/lang-json';
import { linter, lintGutter } from '@codemirror/lint';
import { StreamLanguage } from '@codemirror/language';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { configurationError, parseConfiguration } from './codeValidation';
import type { CodeLanguage } from './codeValidation';
import { schemaWarnings } from './schemaWarnings';
import { configurationExamples } from './configurationSchemas';
import { schemaCompletion } from './schemaCompletion';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Button } from '@/components/ui';

export interface ConfigurationEditorProps {
	value: string;
	onChange: (value: string) => void;
	label: string;
	language: CodeLanguage;
	schema?: Parameters<typeof schemaWarnings>[0];
	error?: string;
}

export default function ConfigurationEditor({
	value,
	onChange,
	label,
	language,
	schema,
	error,
}: ConfigurationEditorProps) {
	const feedbackId = useId();
	const host = useRef<HTMLDivElement>(null);
	const editor = useRef<EditorView | null>(null);
	const change = useRef(onChange);
	const currentValue = useRef(value);
	const [focused, setFocused] = useState(false);
	const [example, setExample] = useState('');
	const [replaceExample, setReplaceExample] = useState<string | null>(null);
	const examples = schema ? configurationExamples[schema] : [];
	const syntaxError = configurationError(value, language);
	const message = syntaxError ?? error;
	const warnings =
		!syntaxError && value && schema
			? schemaWarnings(schema, parseConfiguration(value, language))
			: [];

	useEffect(() => {
		change.current = onChange;
		currentValue.current = value;
		if (editor.current && editor.current.state.doc.toString() !== value) {
			editor.current.dispatch({
				changes: { from: 0, to: editor.current.state.doc.length, insert: value },
			});
		}
	}, [value, onChange]);

	useEffect(() => {
		if (!host.current) return;
		const view = new EditorView({
			parent: host.current,
			doc: currentValue.current,
			extensions: [
				basicSetup,
				language === 'json' ? json() : StreamLanguage.define(toml),
				EditorView.lineWrapping,
				...(language === 'json' && schema ? schemaCompletion(schema) : []),
				lintGutter(),
				...(language === 'json'
					? [
							linter((view) =>
								view.state.doc.length === 0
									? []
									: jsonParseLinter()(view).map((diagnostic) => ({
											...diagnostic,
											message: 'Invalid JSON syntax.',
										})),
							),
						]
					: []),
				EditorView.contentAttributes.of({
					'aria-label': label,
					'aria-describedby': feedbackId,
					role: 'textbox',
					'aria-multiline': 'true',
				}),
				EditorView.updateListener.of((update) => {
					if (update.docChanged && update.state.doc.toString() !== currentValue.current) {
						currentValue.current = update.state.doc.toString();
						change.current(currentValue.current);
					}
				}),
				EditorView.theme({
					'&': {
						fontSize: '12px',
						backgroundColor: 'var(--background)',
						color: 'var(--foreground)',
					},
					'.cm-scroller': { minHeight: '140px', maxHeight: '360px', overflow: 'auto' },
					'.cm-gutters': { backgroundColor: 'var(--muted)', color: 'var(--muted-foreground)' },
				}),
			],
		});
		editor.current = view;
		return () => {
			editor.current = null;
			view.destroy();
		};
	}, [language, label, feedbackId, schema]);

	useEffect(() => {
		editor.current?.contentDOM.setAttribute('aria-invalid', String(!!message));
	}, [message, language, label, feedbackId, schema]);

	return (
		<div className="flex min-w-0 flex-col gap-2">
			<div className="flex items-center justify-between">
				<button
					type="button"
					className="text-xs font-medium text-muted-foreground"
					onClick={() => editor.current?.focus()}
				>
					{label} ({language.toUpperCase()})
				</button>
				{language === 'json' && (
					<Button
						size="sm"
						variant="ghost"
						isDisabled={!value || !!syntaxError}
						onPress={() => onChange(JSON.stringify(parseConfiguration(value, language), null, 2))}
					>
						Format JSON
					</Button>
				)}
			</div>
			{examples.length > 0 && (
				<div className="flex flex-wrap items-end gap-2">
					<label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
						Example for {label}
						<select
							value={example}
							onChange={(event) => setExample(event.target.value)}
							className="h-8 rounded-md border border-input bg-background px-2 text-foreground"
						>
							<option value="">Choose an example…</option>
							{examples.map((item) => (
								<option key={item.label} value={item.label}>
									{item.label}
								</option>
							))}
						</select>
					</label>
					<Button
						size="sm"
						variant="ghost"
						isDisabled={!examples.some((item) => item.label === example)}
						onPress={() => {
							const selected = examples.find((item) => item.label === example);
							if (!selected) return;
							const text = JSON.stringify(selected.value, null, 2);
							if (value.trim()) setReplaceExample(text);
							else onChange(text);
						}}
					>
						Insert example
					</Button>
				</div>
			)}
			<ConfirmDialog
				isOpen={replaceExample !== null}
				title="Replace configuration?"
				description="This example will replace the current field. You can undo the replacement in the editor."
				confirmLabel="Replace with example"
				onClose={() => setReplaceExample(null)}
				onConfirm={() => {
					if (replaceExample !== null) onChange(replaceExample);
					setReplaceExample(null);
				}}
			/>
			<div
				ref={host}
				onFocus={() => setFocused(true)}
				onBlur={() => setFocused(false)}
				className={`overflow-hidden rounded-md border ${message ? 'border-destructive' : 'border-input'} ${focused ? 'ring-2 ring-ring' : ''}`}
			/>
			<div id={feedbackId}>
				{message && (
					<p role="alert" className="text-xs text-destructive">
						{message}
					</p>
				)}
				{warnings.length > 0 && (
					<div aria-live="polite" className="text-xs text-amber-700 dark:text-amber-400">
						<p>Schema warnings — saving is still allowed.</p>
						<ul className="list-disc pl-4">
							{warnings.map((warning) => (
								<li key={warning}>{warning}</li>
							))}
						</ul>
					</div>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				{language === 'json' && schema && 'Ctrl+Space shows suggestions. '}Validation runs locally.
				{schema && ' Schema warnings may reflect newer vendor settings.'}
			</p>
		</div>
	);
}
