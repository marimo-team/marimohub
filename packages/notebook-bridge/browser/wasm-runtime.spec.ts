import { unzipSync } from 'fflate';
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const hub = process.env.HUB_WASM_TEST_URL;
test.skip(!hub, 'Set HUB_WASM_TEST_URL to a development Hub with browser runtime enabled');
const code = `# /// script
# dependencies = ["marimo"]
# ///
import marimo
app = marimo.App(width="medium")

@app.cell
def _():
    import marimo as mo
    return (mo,)

@app.cell
def _(mo):
    result = 28
    mo.md(f"Result: {result}")
    return

if __name__ == "__main__":
    app.run()
`;

async function replaceSource(request: APIRequestContext, url: string, source: string) {
	const detail = await request.get(url);
	const response = await request.patch(url, {
		headers: { 'If-Match': detail.headers().etag },
		data: { code: source },
	});
	expect(response.ok()).toBe(true);
}

async function disableAutosave(page: Page) {
	await page.route('**/?parentOrigin=*', async (route) => {
		const response = await route.fetch();
		const html = await response.text();
		expect(html).toContain('"autosave": "after_delay"');
		await route.fulfill({
			response,
			body: html.replace('"autosave": "after_delay"', '"autosave": "off"'),
		});
	});
}

async function downloadWorkspace(page: Page) {
	const download = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Download workspace' }).click();
	return unzipSync(await readFile(await (await download).path()));
}

const browserTest = test.extend<{
	notebook: { id: string; projectApi: string; api: string; editor: string; project: string };
}>({
	notebook: async ({ request }, runCase) => {
		const created = await request.post(`${hub}/api/v1/projects`, {
			data: { name: 'WASM browser test', description: '' },
		});
		expect(created.ok()).toBe(true);
		const { data: project } = await created.json();
		const projectApi = `${hub}/api/v1/projects/${project.id}`;
		try {
			const response = await request.post(`${projectApi}/notebooks`, {
				data: { title: 'Browser test', description: '', code },
			});
			expect(response.ok()).toBe(true);
			const { data: notebook } = await response.json();
			await runCase({
				id: notebook.id,
				projectApi,
				api: `${projectApi}/notebooks/${notebook.id}`,
				editor: `${hub}/projects/${project.id}/notebooks/${notebook.id}/browser`,
				project: `${hub}/projects/${project.id}`,
			});
		} finally {
			await request.delete(projectApi);
		}
	},
});

browserTest(
	'browser edits persist through Hub without a server session and conflicts remain recoverable',
	async ({ page, request, notebook }) => {
		const notebookUrl = notebook.api;
		const projectUrl = notebook.projectApi;
		await page.goto(notebook.project);
		await page.getByRole('button', { name: 'Notebook actions for Browser test' }).click();
		await page.getByRole('menuitem', { name: 'Edit in browser' }).click();
		await expect(page).toHaveURL(new RegExp(`/notebooks/${notebook.id}/browser$`));
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		await frame.getByRole('textbox').last().fill('result = 128\nmo.md(f"Result: {result}")');
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.getByRole('status')).toHaveText('Saved to Hub', { timeout: 30_000 });
		const saved = await (await request.get(`${notebookUrl}/content`)).json();
		expect(saved.data.code).toContain('result = 128');
		expect(saved.data.code).toContain('# dependencies = ["marimo"]');
		expect(saved.data.code).toContain('width="medium"');
		expect(
			await frame.locator('body').evaluate(() => localStorage.getItem('marimo:file')),
		).toBeNull();
		await page.reload();
		await expect(frame.getByText('Result: 128', { exact: true })).toBeVisible({ timeout: 90_000 });
		const sessionsResponse = await request.get(`${projectUrl}/sessions`);
		expect(sessionsResponse.ok()).toBe(true);
		const sessions = await sessionsResponse.json();
		expect(JSON.stringify(sessions.data)).not.toContain(notebook.id);
		await replaceSource(request, notebookUrl, `${saved.data.code}\n# external save\n`);
		await frame.getByRole('textbox').last().fill('result = 256\nmo.md(f"Result: {result}")');
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.getByRole('alert')).toContainText(/modified|precondition/i, {
			timeout: 30_000,
		});
		await expect(page.getByRole('button', { name: 'Save and stop' })).toBeDisabled();
		await expect(page.locator('iframe[title="Browser notebook"]')).toHaveCount(1);
		const download = page.waitForEvent('download');
		await page.getByRole('button', { name: 'Download Python' }).click();
		const recovered = await download;
		expect(recovered.suggestedFilename()).toBe('notebook.py');
		expect(await readFile(await recovered.path(), 'utf8')).toContain('result = 256');
		const current = await (await request.get(`${notebookUrl}/content`)).json();
		expect(current.data.code).toContain('external save');
		expect(current.data.code).not.toContain('result = 256');
		const leaving = page.waitForEvent('dialog', { timeout: 10000 });
		const reload = page.evaluate(() => location.reload());
		const warning = await leaving;
		await warning.dismiss();
		await reload;
		expect(warning.type()).toBe('beforeunload');
		await expect(page).toHaveURL(new RegExp(`/notebooks/${notebook.id}/browser$`));
	},
);

browserTest(
	'protects an unsaved edit when navigating back through project history',
	async ({ page, notebook }) => {
		await page.goto(notebook.project);
		const projectHistoryLength = await page.evaluate(() => history.length);
		await page.getByRole('button', { name: 'Notebook actions for Browser test' }).click();
		await page.getByRole('menuitem', { name: 'Edit in browser' }).click();
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		await page.route(notebook.api, (route) =>
			route.request().method() === 'PATCH' ? route.abort() : route.continue(),
		);
		await frame.getByRole('textbox').last().fill('result = 77');
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.getByRole('status')).toHaveText('Not saved');
		// marimo's saved code URLs add iframe entries to the joint browser history.
		const back = () =>
			page.evaluate((length) => history.go(length - history.length), projectHistoryLength);
		await back();
		await page.getByRole('button', { name: 'Cancel' }).click({ timeout: 10000 });
		await expect(page).toHaveURL(notebook.editor);
		await expect(frame.getByRole('textbox').last()).toContainText('result = 77');
		await back();
		await page.getByRole('button', { name: 'Leave without saving' }).click({ timeout: 10000 });
		await expect(page).toHaveURL(notebook.project);
	},
);

browserTest(
	'autosaves changes and stops only after the final edit reaches the Hub',
	async ({ page, request, notebook }) => {
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		const cell = frame.getByRole('textbox').last();
		const source = async () =>
			(await (await request.get(`${notebook.api}/content`)).json()).data.code;
		await cell.fill('result = 42\nmo.md(f"Result: {result}")');
		await expect.poll(source, { timeout: 30000 }).toContain('result = 42');
		await cell.fill('result = 84\nmo.md(f"Result: {result}")');
		await page.getByRole('button', { name: 'Save and stop' }).click();
		await expect(page.locator('iframe')).toHaveCount(0, { timeout: 30000 });
		expect(await source()).toContain('result = 84');
	},
);

for (const failure of [401, 403, 500, 'disconnect', 'lost-response', 'invalid-etag'] as const) {
	browserTest(
		`recovers edited source after ${failure} without replaying a save`,
		async ({ page, request, notebook }) => {
			let writes = 0;
			await page.route(notebook.api, async (route) => {
				if (route.request().method() !== 'PATCH') return route.continue();
				writes++;
				if (failure === 'lost-response' || failure === 'invalid-etag') {
					const committed = await route.fetch();
					expect(committed.ok()).toBe(true);
					if (failure === 'invalid-etag')
						await route.fulfill({
							response: committed,
							headers: { ...committed.headers(), etag: '*' },
						});
					else await route.abort('connectionclosed');
				} else if (failure === 'disconnect') await route.abort('connectionclosed');
				else
					await route.fulfill({
						status: failure,
						json: {
							success: false,
							error: { code: 'UNAVAILABLE', message: `Injected ${failure}` },
						},
					});
			});
			await page.goto(notebook.editor);
			const frame = page.frameLocator('iframe[title="Browser notebook"]');
			await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
			await frame.getByRole('textbox').last().fill('result = 512\nmo.md(f"Result: {result}")');
			await page.getByRole('button', { name: 'Save and stop' }).click();
			await expect(page.getByRole('alert')).toBeVisible({ timeout: 30_000 });
			await expect(page.getByRole('status')).toHaveText('Not saved');
			await expect(page.locator('iframe')).toHaveCount(1);
			await page.getByRole('button', { name: 'Back to project' }).click();
			await expect(page.getByRole('dialog')).toBeVisible();
			await page.getByRole('button', { name: 'Cancel' }).click();
			await expect(page).toHaveURL(notebook.editor);
			const downloading = page.waitForEvent('download');
			await page.getByRole('button', { name: 'Download Python' }).click();
			const recovered = await downloading;
			expect(await readFile(await recovered.path(), 'utf8')).toContain('result = 512');
			await page.getByRole('button', { name: 'Back to project' }).click();
			await page.getByRole('button', { name: 'Leave without saving' }).click();
			await expect(page).toHaveURL(notebook.project);
			expect(writes).toBe(1);
			const stored = await (await request.get(`${notebook.api}/content`)).json();
			expect(stored.data.code).toContain(
				failure === 'lost-response' || failure === 'invalid-etag' ? 'result = 512' : 'result = 28',
			);
		},
	);
}

browserTest(
	'can download a notebook that grew beyond the Hub bridge limit',
	async ({ page, notebook }) => {
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		await frame
			.getByRole('textbox')
			.last()
			.fill(`result = 28\nmo.md(f"Result: {result}")\n#${'x'.repeat(2_000_000)}`);
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.getByRole('alert')).toContainText('limit');
		const downloading = page.waitForEvent('download', { timeout: 10_000 });
		await page.getByRole('button', { name: 'Download Python' }).click();
		const recovered = await downloading;
		const contents = await readFile(await recovered.path(), 'utf8');
		expect(contents.length).toBeGreaterThan(2_000_000);
		expect(contents).toContain('result = 28');
	},
);

browserTest('can leave when the static runtime never starts', async ({ page, notebook }) => {
	await page.clock.install();
	await page.route('**/browser-runtime.js', (route) => route.abort());
	await page.goto(notebook.editor);
	await expect(page.locator('iframe')).toHaveAttribute('src', /parentOrigin/);
	await page.clock.fastForward(120_001);
	await expect(page.getByRole('alert')).toContainText('did not become ready');
	await expect(page.locator('iframe')).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Download Python' })).toBeDisabled();
	await page.getByRole('button', { name: 'Back to project' }).click();
	await expect(page).toHaveURL(notebook.project);
});

browserTest(
	'refuses a stale editor module that cannot recover live edits',
	async ({ page, notebook }) => {
		await page.route('**/marimo-state.js', async (route) => {
			const response = await route.fetch();
			const body = (await response.text()).replace('as getCellConfigs', 'as staleConfigs');
			await route.fulfill({ response, body });
		});
		await page.goto(notebook.editor);
		await expect(page.getByRole('alert')).toContainText('assets are out of sync', {
			timeout: 90_000,
		});
		await expect(page.locator('iframe')).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Save and stop' })).toBeDisabled();
	},
);

browserTest(
	'recovery reads live edits even when the editor cannot dispatch a save',
	async ({ page, request, notebook }) => {
		await disableAutosave(page);
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		await page.clock.install();
		await frame.getByRole('textbox').last().fill('result = 1024\nmo.md(f"Result: {result}")');
		await frame.locator('[data-testid="save-button"]').evaluate((button) => {
			button.addEventListener('click', (event) => event.stopImmediatePropagation(), {
				capture: true,
				once: true,
			});
		});
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await page.clock.fastForward(30_001);
		await expect(page.getByRole('alert')).toContainText('timed out');
		await frame.locator('[data-testid="save-button"]').evaluate((button) => button.remove());
		const downloading = page.waitForEvent('download', { timeout: 10_000 });
		await page.getByRole('button', { name: 'Download Python' }).click();
		const recovered = await downloading;
		expect(await readFile(await recovered.path(), 'utf8')).toContain('result = 1024');
		const archive = await downloadWorkspace(page);
		expect(new TextDecoder().decode(archive['notebook.py'])).toContain('result = 1024');
		const stored = await (await request.get(`${notebook.api}/content`)).json();
		expect(stored.data.code).toContain('result = 28');
		await expect(page.getByRole('status')).toHaveText('Not saved');
	},
);

browserTest(
	'a failed download does not block later Hub saves',
	async ({ page, request, notebook }) => {
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		await frame.locator('body').evaluate(() => {
			const click = HTMLAnchorElement.prototype.click;
			HTMLAnchorElement.prototype.click = function () {
				HTMLAnchorElement.prototype.click = click;
				throw new Error('Download blocked');
			};
		});
		await page.getByRole('button', { name: 'Download Python' }).click();
		await expect(page.getByRole('alert')).toContainText('Download blocked');
		await frame.getByRole('textbox').last().fill('result = 4096\nmo.md(f"Result: {result}")');
		await page.getByRole('button', { name: 'Save and stop' }).click();
		await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30_000 });
		const stored = await (await request.get(`${notebook.api}/content`)).json();
		expect(stored.data.code).toContain('result = 4096');
	},
);

for (const blank of ['', '  \n\t']) {
	browserTest(
		`isolates a blank launch (${blank.length} bytes) from saved browser source`,
		async ({ page, request, notebook }) => {
			await replaceSource(request, notebook.api, blank);
			await page.addInitScript((source) => {
				if (window !== window.parent) localStorage.setItem('marimo:file', JSON.stringify(source));
			}, code);
			await page.goto(notebook.editor);
			const frame = page.frameLocator('iframe[title="Browser notebook"]');
			await expect(frame.getByRole('textbox').first()).toBeVisible({ timeout: 90_000 });
			await expect(frame.getByRole('textbox')).toHaveCount(1);
			await expect(frame.getByText('Result: 28', { exact: true })).toHaveCount(0);
			await frame.getByRole('textbox').fill('fresh = 123');
			await page.getByRole('button', { name: 'Save and stop' }).click();
			await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30_000 });
			const saved = await (await request.get(`${notebook.api}/content`)).json();
			expect(saved.data.code).toContain('fresh = 123');
			expect(saved.data.code).not.toContain('result = 28');
		},
	);
}

browserTest(
	'keeps Notebook Settings in downloads and Hub saves',
	async ({ page, request, notebook }) => {
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		const setTitle = async (title: string) => {
			await frame.getByTestId('app-config-button').filter({ visible: true }).first().click();
			await frame.getByLabel('App title').fill(title);
			await page.keyboard.press('Escape');
		};
		await setTitle('Quarterly report');
		const downloading = page.waitForEvent('download', { timeout: 15000 });
		await page.getByRole('button', { name: 'Download Python' }).click();
		const file = await readFile(await (await downloading).path(), 'utf8');
		expect(file).toContain('app_title="Quarterly report"');
		await expect(page.getByRole('status')).toHaveText('Unsaved changes');
		await setTitle('Annual report');
		await page.getByRole('button', { name: 'Save and stop' }).click();
		await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30_000 });
		const saved = await (await request.get(`${notebook.api}/content`)).json();
		expect(saved.data.code).toContain('app_title="Annual report"');
		expect(saved.data.code).toContain('# dependencies = ["marimo"]');
		expect(saved.data.code).toContain('width="medium"');
	},
);

browserTest('marks undo dirty before the next autosave', async ({ page, notebook }) => {
	await page.goto(notebook.editor);
	const frame = page.frameLocator('iframe[title="Browser notebook"]');
	await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
	const cell = frame.getByRole('textbox').last();
	const saved = page.waitForResponse(
		(response) => response.url() === notebook.api && response.request().method() === 'PATCH',
	);
	await cell.fill('result = 22222');
	expect((await saved).ok()).toBe(true);
	await expect(page.getByRole('status')).toHaveText('Saved to Hub');
	await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
	await page.clock.pauseAt(new Date('2026-01-01T00:00:05Z'));
	await cell.press('ControlOrMeta+z');
	await expect(cell).toContainText('result = 28');
	await expect(page.getByRole('status')).toHaveText('Unsaved changes');
	const protectedTab = await page.evaluate(
		() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
	);
	expect(protectedTab).toBe(true);
});

browserTest(
	'hydrates before autorun and saves Python-only workspace changes across launches',
	async ({ page, request, notebook }) => {
		const file = (path: string) =>
			`${notebook.api}/workspace/files?${new URLSearchParams({ path })}`;
		for (const [path, data] of [
			['helper.py', 'value = 41'],
			['data/input.bin', 'abc'],
			['obsolete.txt', 'delete me'],
		]) {
			expect((await request.put(file(path), { data: Buffer.from(data) })).ok()).toBe(true);
		}
		const source = code.replace(
			'    result = 28',
			`    import helper
    from pathlib import Path
    Path("empty").mkdir(exist_ok=True)
    Path("obsolete.txt").unlink(missing_ok=True)
    Path("data/input.bin").write_bytes(b"\\x00\\xff" + Path("data/input.bin").read_bytes())
    Path("output.txt").write_text(str(helper.value))
    import os
    os.chdir("data")
    result = helper.value + 1`,
		);
		await replaceSource(request, notebook.api, source);
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 42', { exact: true })).toBeVisible({ timeout: 90000 });
		await expect
			.poll(async () => (await request.get(file('output.txt'))).status(), { timeout: 15000 })
			.toBe(200);
		await expect(page.getByRole('status')).toHaveText('Saved to Hub');
		expect(await (await request.get(file('data/input.bin'))).body()).toEqual(
			Buffer.from([0, 255, 97, 98, 99]),
		);
		expect((await request.get(file('obsolete.txt'))).status()).toBe(404);
		const files = await downloadWorkspace(page);
		expect([...files['data/input.bin']]).toEqual([0, 255, 97, 98, 99]);
		expect(files['empty/']).toBeDefined();
		expect(files['notebook.py']).toBeDefined();
		await page.getByRole('button', { name: 'Save and stop' }).click();
		await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30000 });
		await page.reload();
		await expect(frame.getByText('Result: 42', { exact: true })).toBeVisible({ timeout: 90000 });
		await page.getByRole('button', { name: 'Save and stop' }).click();
		await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30000 });
		expect(await (await request.get(file('data/input.bin'))).body()).toEqual(
			Buffer.from([0, 255, 0, 255, 97, 98, 99]),
		);
	},
);

for (const failure of ['conflict', 'lost response']) {
	browserTest(
		`recovers a workspace after a ${failure} without replaying the write`,
		async ({ page, request, notebook }) => {
			const path = `${notebook.api}/workspace/files?path=data.txt`;
			const write = (text: string) => request.put(path, { data: Buffer.from(text) });
			expect((await write('initial')).ok()).toBe(true);
			const source = code.replace(
				'    result = 28',
				'    from pathlib import Path\n    Path("data.txt").write_text("local")\n    result = 28',
			);
			await replaceSource(request, notebook.api, source);
			let writes = 0;
			await page.route(`${notebook.api}/workspace/sync`, async (route) => {
				writes++;
				if (failure === 'lost response') {
					const committed = await route.fetch();
					expect(committed.ok()).toBe(true);
					await route.abort('connectionclosed');
					return;
				}
				expect((await write('other editor')).ok()).toBe(true);
				await route.continue();
			});
			await page.goto(notebook.editor);
			const frame = page.frameLocator('iframe[title="Browser notebook"]');
			await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90000 });
			await expect(page.getByRole('status')).toHaveText('Not saved', { timeout: 20000 });
			await expect(page.getByRole('button', { name: 'Save and stop' })).toBeDisabled();
			if (failure === 'conflict')
				await expect(page.getByRole('alert')).toContainText('Workspace changed');
			expect(await (await request.get(path)).text()).toBe(
				failure === 'conflict' ? 'other editor' : 'local',
			);
			const local = await downloadWorkspace(page);
			expect(new TextDecoder().decode(local['data.txt'])).toBe('local');
			expect(new TextDecoder().decode(local['notebook.py'])).toContain('write_text("local")');
			await page.getByRole('button', { name: 'Back to project' }).click();
			await expect(page.getByRole('dialog')).toBeVisible();
			expect(writes).toBe(1);
		},
	);
}

browserTest(
	'autosaves edits made while Python holds the worker past the RPC timeout',
	async ({ page, request, notebook }) => {
		const source = code.replace(
			'    result = 28',
			`    import asyncio
    import js
    import time
    def _busy():
        js.console.log("worker-busy")
        end = time.monotonic() + 28
        while time.monotonic() < end:
            pass
    asyncio.get_running_loop().call_later(1, _busy)
    result = 28`,
		);
		await replaceSource(request, notebook.api, source);
		const busy = page.waitForEvent('console', {
			predicate: (message) => message.text() === 'worker-busy',
			timeout: 90_000,
		});
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await busy;
		await frame.getByRole('textbox').last().fill('result = 512');
		await expect(page.getByRole('status')).toHaveText('Unsaved changes');
		await expect(page.getByRole('status')).toHaveText('Saved to Hub', { timeout: 40_000 });
		const saved = await (await request.get(`${notebook.api}/content`)).json();
		expect(saved.data.code).toContain('result = 512');
	},
);

browserTest(
	'detects a same-size overwrite with restored timestamps after a busy cell',
	async ({ page, request, notebook }) => {
		const path = `${notebook.api}/workspace/files?path=data.txt`;
		expect((await request.put(path, { data: Buffer.from('before') })).ok()).toBe(true);
		const source = code.replace(
			'    result = 28',
			`    import os
    import time
    from pathlib import Path
    data = Path("data.txt")
    stamp = data.stat()
    end = time.monotonic() + 2.2
    while time.monotonic() < end:
        pass
    data.write_text("after!")
    os.utime(data, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
    result = 28`,
		);
		await replaceSource(request, notebook.api, source);
		await page.goto(notebook.editor);
		const frame = page.frameLocator('iframe[title="Browser notebook"]');
		await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
		await expect
			.poll(async () => (await request.get(path)).text(), { timeout: 15_000 })
			.toBe('after!');
		await page.getByRole('button', { name: 'Save and stop' }).click();
		await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30_000 });
	},
);

browserTest(
	'recovers a Python output larger than the per-file sync limit in the ZIP',
	async ({ page, request, notebook }) => {
		const source = code.replace(
			'    result = 28',
			`    from pathlib import Path
    Path("output.bin").write_bytes(bytes(25 * 1024 * 1024) + b"!")
    result = 28`,
		);
		await replaceSource(request, notebook.api, source);
		await page.goto(notebook.editor);
		await expect(page.getByRole('status')).toHaveText('Not saved', { timeout: 90_000 });
		await expect(page.getByRole('alert')).toContainText('file limits');
		const files = await downloadWorkspace(page);
		expect(files['output.bin'].length).toBe(25 * 1024 * 1024 + 1);
		expect(files['output.bin'].at(-1)).toBe(33);
		expect((await request.get(`${notebook.api}/workspace/files?path=output.bin`)).status()).toBe(
			404,
		);
	},
);

for (const [action, type, entry, layoutPath] of [
	['Save and stop', 'slides', 'notebook.py', 'layouts/notebook.slides.json'],
	['Save and stop', 'grid', 'src/report.py', 'src/layouts/report.grid.json'],
	['Download workspace', 'slides', 'src/my app.py', 'src/layouts/my app.slides.json'],
] as const) {
	browserTest(
		`${action} includes the current ${type} layout for ${entry}`,
		async ({ page, request, notebook }) => {
			const layoutUrl = `${notebook.api}/workspace/files?${new URLSearchParams({ path: layoutPath })}`;
			if (entry !== 'notebook.py') {
				await page.route(`${notebook.api}/content?editor=browser`, async (route) => {
					const response = await route.fetch();
					const json = await response.json();
					json.data.workspace.entry = entry;
					await route.fulfill({ response, json });
				});
			}
			if (action === 'Download workspace') await disableAutosave(page);
			if (action === 'Save and stop') {
				const data = Buffer.from(JSON.stringify({ type, data: {} }));
				expect((await request.put(layoutUrl, { data })).ok()).toBe(true);
			}
			await page.goto(notebook.editor);
			const frame = page.frameLocator('iframe[title="Browser notebook"]');
			await expect(frame.getByText('Result: 28', { exact: true })).toBeVisible({ timeout: 90_000 });
			await frame.locator('body').evaluate(async (_, selectedLayout) => {
				const { store, layout } = await import(new URL('marimo-state.js', location.href).href);
				store.set(layout, {
					selectedLayout,
					layoutData: { slides: { cells: new Map(), deck: { theme: 'dark' } } },
				});
			}, type);
			const reference = layoutPath.replace(/^src\//, '');
			const expected =
				type === 'grid'
					? { type, data: { columns: 24 } }
					: { type, data: { deck: { theme: 'dark' } } };
			if (action === 'Download workspace') {
				const files = await downloadWorkspace(page);
				const decoder = new TextDecoder();
				expect(decoder.decode(files[entry])).toContain(reference);
				expect(files[layoutPath]).toBeDefined();
				expect(JSON.parse(decoder.decode(files[layoutPath]))).toMatchObject(expected);
				expect((await request.get(layoutUrl)).status()).toBe(404);
			} else {
				await page.getByRole('button', { name: action }).click();
				await expect(page.getByRole('status')).toHaveText('Stopped', { timeout: 30_000 });
				const source = await (await request.get(`${notebook.api}/content`)).json();
				expect(source.data.code).toContain(reference);
				expect(await (await request.get(layoutUrl)).json()).toMatchObject(expected);
			}
		},
	);
}
