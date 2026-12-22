import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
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
