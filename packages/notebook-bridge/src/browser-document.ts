export async function watchBrowserDocument(onChange: () => void) {
	const {
		store,
		notebook,
		orderedCells,
		getCellConfigs,
		getSerializedLayout,
		layout,
		appConfig,
		lastSaved,
		equal,
	} = await import('./marimo-state.js');
	if (typeof getCellConfigs !== 'function' || typeof getSerializedLayout !== 'function')
		throw new Error(
			'Browser editor assets are out of sync. Redeploy the complete browser runtime.',
		);
	// Worker initialization can precede marimo installing the initial cells.
	if (!store.get(lastSaved)) {
		await new Promise<void>((resolve) => {
			const unsubscribe = store.sub(lastSaved, () => {
				if (!store.get(lastSaved)) return;
				unsubscribe();
				resolve();
			});
		});
	}

	// Output, execution state and selection share the notebook atom with source.
	const readState = () => {
		const { selectedLayout, layoutData } = store.get(layout);
		return {
			cells: orderedCells(store.get(notebook)).map(({ code, name, config }) => ({
				code,
				name,
				config,
			})),
			selectedLayout,
			layoutData,
			config: store.get(appConfig),
		};
	};
	let previous = readState();
	const changed = () => {
		const next = readState();
		if (equal(previous, next)) return;
		previous = next;
		onChange();
	};
	store.sub(notebook, changed);
	store.sub(layout, changed);
	store.sub(appConfig, changed);
	return {
		config: () => previous.config,
		snapshot() {
			const state = store.get(notebook);
			const cells = orderedCells(state);
			if (cells.length === 0) throw new Error('Notebook is not ready for recovery');
			return {
				cellIds: cells.map((cell) => cell.id),
				codes: cells.map((cell) => cell.code),
				names: cells.map((cell) => cell.name),
				configs: getCellConfigs(state),
				layout: getSerializedLayout(),
				persist: true,
			};
		},
	};
}
