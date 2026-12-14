import { testTasks, vitestTaskCache } from '@marimo-hub/vite-config';
import { defaultExclude, defineConfig } from 'vite-plus';

const siteOutput = '.vitepress/dist/**';
const sourceInputs = [{ auto: true as const }, `!${siteOutput}`];
export default defineConfig({
	test: { pool: 'threads', exclude: [...defaultExclude, siteOutput] },
	run: {
		tasks: {
			'test:vitest': {
				...testTasks['test:vitest'],
				cache: { ...vitestTaskCache, input: [...vitestTaskCache.input, `!${siteOutput}`] },
			},
			'typecheck:docs': { command: 'tsrs --noEmit', cache: { input: sourceInputs } },
			'build:docs': {
				command: 'vitepress build',
				cache: { input: sourceInputs, output: [siteOutput] },
			},
		},
	},
});
