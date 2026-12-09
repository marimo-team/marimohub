import { isRecord } from '@marimo-hub/core/validation';
import { vi } from 'vitest';

export function captureLogEvents(event: string) {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	return {
		events: () =>
			log.mock.calls
				.filter(([line]) => typeof line === 'string' && line.startsWith('{'))
				.map(([line]): unknown => JSON.parse(line))
				.filter(isRecord)
				.filter((entry) => entry.event === event),
		restore: () => log.mockRestore(),
	};
}
