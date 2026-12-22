import { describe, expect, it } from 'vitest';
import { act, screen } from '@testing-library/react';
import { deferred } from '@/test/deferred';
import { jsonOk, setupUser } from '@/test/render';
import {
	createdNotebook,
	icebergKind,
	IID,
	lakeEntry,
	PID,
	setup,
} from './DataBrowserPage.testWorld';

describe('Open in Notebook from a table', () => {
	it('respects Back navigation while creating a notebook from the selected table', async () => {
		const user = setupUser();
		const gate = deferred<void>();
		const data = `/projects/${PID}/data`;
		setup([data, `${data}/${IID}?ns=sales&table=orders`], { notebookGate: gate.promise });
		await user.click(await screen.findByRole('button', { name: 'Open in Notebook' }));
		await screen.findByRole('button', { name: 'Creating Notebook…' });
		await user.click(screen.getByTestId('history-back'));
		expect(screen.getByTestId('location').textContent).toBe(data);
		await act(async () => gate.resolve());
		expect(screen.getByTestId('location').textContent).toBe(data);
	});

	it.each([
		['snowflake', 'load_table'],
		['databricks', 'load_rows'],
	])('exports the %s table helper without calling it', async (kind, name) => {
		const user = setupUser();
		const snippet = `# May consume credits\ndef ${name}():\n    return []\n\n# rows = ${name}()`;
		const fetchImpl = setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`, {
			entry: { ...lakeEntry, kind },
			kind: { ...icebergKind, kind },
			catalogResponse: (url) =>
				url.pathname.endsWith('/schema') ? jsonOk({ columns: [], snippet }) : undefined,
		});
		await user.click(await screen.findByRole('button', { name: 'Open in Notebook' }));
		const { code } = await createdNotebook(fetchImpl);
		expect(code).toContain(`    # rows = ${name}()\n    return (${name},)`);
	});
});
