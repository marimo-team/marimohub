export function resolveImageOverride(
	choice: string | undefined,
	images: readonly string[],
	onUnavailable: (choice: string) => void,
): string | undefined {
	if (!choice || choice === 'default') return undefined;
	if (images.includes(choice)) return choice;
	onUnavailable(choice);
	return undefined;
}

/** An empty image list delegates the default to the compute adapter. */
export function resolveBaseImage(
	baseImage: string | undefined,
	images: readonly string[],
	warn: (message: string) => void = console.warn,
): string | undefined {
	const fallback = images[0];
	const selected = resolveImageOverride(baseImage, images, (choice) => {
		warn(
			fallback
				? `base image "${choice}" is no longer in the configured image list; falling back to the default "${fallback}"`
				: 'No configured images remain; falling back to the compute adapter default',
		);
	});
	return selected ?? fallback;
}
