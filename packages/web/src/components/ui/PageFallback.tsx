export function PageFallback() {
	return (
		<output
			aria-label="Loading"
			className="flex flex-1 flex-col items-center justify-center transition-opacity delay-300 starting:opacity-0"
		>
			<span className="size-8 animate-spin rounded-full border-[3px] border-border border-t-primary" />
		</output>
	);
}
