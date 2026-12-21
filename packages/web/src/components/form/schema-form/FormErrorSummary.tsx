import { flushSync } from 'react-dom';
import type { RefObject } from 'react';

export function FormErrorSummary({
	errors,
	form,
	revealField,
}: {
	errors: Record<string, string>;
	revealField?: (path: string) => void;
	form: RefObject<HTMLFormElement | null>;
}) {
	if (Object.keys(errors).length === 0) return null;
	const focusField = (path: string) => {
		if (revealField) flushSync(() => revealField(path));
		const fields = form.current?.querySelectorAll<HTMLElement>('[data-schema-field]');
		const field = [...(fields ?? [])]
			.filter((element) => {
				const key = element.dataset.schemaField!;
				return path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`);
			})
			.sort((a, b) => b.dataset.schemaField!.length - a.dataset.schemaField!.length)[0];
		if (!field) return;
		for (let parent: HTMLElement | null = field; parent; parent = parent.parentElement) {
			if (parent instanceof HTMLDetailsElement) parent.open = true;
		}
		field.scrollIntoView?.({ block: 'nearest' });
		const control =
			field.querySelector<HTMLElement>(
				'input:not([type="hidden"]), textarea, select, [contenteditable="true"]',
			) ?? field.querySelector<HTMLElement>('button');
		control?.focus();
	};
	return (
		<div role="alert" className="rounded-md border border-destructive/30 p-3 text-sm">
			<p className="font-medium">Fix these fields before continuing:</p>
			<ul className="mt-1 list-disc pl-5">
				{Object.entries(errors).map(([path, message]) => (
					<li key={path}>
						<button
							type="button"
							className="text-left text-destructive underline underline-offset-2"
							onClick={() => focusField(path)}
						>
							{path === '__name' ? 'Name' : path.replaceAll('_', ' ')}: {message}
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}
