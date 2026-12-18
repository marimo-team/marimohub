export async function watchBrowserDocument(onChange: () => void) {
	const { store, notebook, orderedCells, layout, appConfig, lastSaved, equal } =
		await import('./marimo-state.js');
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
	const snapshot = () => {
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
	let previous = snapshot();
	const changed = () => {
		const next = snapshot();
		if (equal(previous, next)) return;
		previous = next;
		onChange();
	};
	store.sub(notebook, changed);
	store.sub(layout, changed);
	store.sub(appConfig, changed);
	return () => previous.config;
}
