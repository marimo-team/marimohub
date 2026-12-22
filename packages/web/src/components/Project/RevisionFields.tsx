import type { components } from '@marimo-hub/client';
import type { CredentialChoices } from '@/api/integrationHistory';
import type { IntegrationKind } from '@/types';
import { SchemaForm, SECRET_MARK } from '@/components/form/schema-form';
import { referenceSecret } from '@/components/form/schema-form/model';

type Comparison = components['schemas']['IntegrationComparison'];

function SettingsDiff({ data, version }: { data: Comparison; version: number }) {
	const keys = [...new Set([...Object.keys(data.current), ...Object.keys(data.selected)])].filter(
		(key) => JSON.stringify(data.current[key]) !== JSON.stringify(data.selected[key]),
	);
	if (keys.length === 0) return <p>No non-secret settings changed.</p>;
	return (
		<div className="max-h-72 overflow-auto rounded-md border">
			<table className="w-full table-fixed text-left text-xs">
				<thead className="sticky top-0 bg-muted">
					<tr>
						<th className="p-2">Current · v{data.current_version}</th>
						<th className="p-2">Selected · v{version}</th>
					</tr>
				</thead>
				<tbody>
					{keys.map((key) => (
						<tr key={key} className="border-t align-top">
							{(['current', 'selected'] as const).map((side) => {
								const config = data[side];
								return (
									<td key={side} className="p-2">
										<strong className="wrap-anywhere">{key}</strong>
										<pre className="whitespace-pre-wrap wrap-anywhere">
											{Object.hasOwn(config, key) ? JSON.stringify(config[key], null, 2) : 'Absent'}
										</pre>
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

export function RevisionFields({
	data,
	version,
	choices,
	setChoices,
	kind,
}: {
	data: Comparison;
	version: number;
	choices: CredentialChoices;
	setChoices: (next: CredentialChoices) => void;
	kind: IntegrationKind;
}) {
	return (
		<>
			<SettingsDiff data={data} version={version} />
			{!data.requires_manual_auth && data.credentials.length > 0 && (
				<p>
					Choose how to handle each credential. You can keep a current value only when its settings
					are compatible.
				</p>
			)}
			{!data.requires_manual_auth &&
				data.credentials.map(({ path, can_keep, can_clear, remove_only }) => {
					const choice = choices[path];
					const update = (action: CredentialChoices[string]) =>
						setChoices({ ...choices, [path]: action });
					return (
						<div key={path} className="space-y-2 rounded-md border p-3">
							<label className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-mono text-xs wrap-anywhere">{path}</span>
								<select
									className="rounded-md border bg-background px-2 py-1"
									value={typeof choice === 'object' ? 'replace' : (choice ?? '')}
									onChange={(event) => {
										const next = event.target.value;
										update(next === 'keep' || next === 'clear' ? next : { value: '' });
									}}
								>
									<option disabled value="">
										Choose an action
									</option>
									{can_keep && <option value="keep">Keep current value</option>}
									{!remove_only && <option value="replace">Provide a new value</option>}
									{can_clear && (
										<option value="clear">
											{remove_only ? 'Remove current value' : 'Leave unset'}
										</option>
									)}
								</select>
							</label>
							{!can_keep && !remove_only && (
								<p className="text-xs text-muted-foreground">
									{can_clear
										? 'Provide a new value or leave this field unset.'
										: 'A new value is required. The current credential is missing or incompatible.'}
								</p>
							)}
							{typeof choice === 'object' && (
								<SchemaForm
									schema={{
										type: 'object',
										properties: { replacement: { type: 'string', [SECRET_MARK]: true } },
										required: ['replacement'],
									}}
									value={{ replacement: choice.value }}
									hints={{ replacement: { widget: 'password' } }}
									secretSources={kind.secret_sources}
									onChange={({ replacement }) =>
										update({
											value:
												typeof replacement === 'string'
													? replacement
													: (referenceSecret(replacement) ?? ''),
										})
									}
								/>
							)}
						</div>
					);
				})}
		</>
	);
}
