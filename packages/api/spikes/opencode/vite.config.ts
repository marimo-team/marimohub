import { defineConfig } from 'vite-plus';

export default defineConfig({
	test: { include: ['spikes/opencode/*.test.ts'], testTimeout: 60000 },
});
