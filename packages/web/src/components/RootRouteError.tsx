import { Button } from './ui/Button';

export function RootRouteError() {
	return (
		<div
			role="alert"
			className="flex min-h-dvh flex-col items-center justify-center gap-3 p-8 text-center"
		>
			<h1 className="text-xl font-semibold">Unable to load this page</h1>
			<p className="text-sm text-muted-foreground">Reload the page to try again.</p>
			<Button onPress={() => window.location.reload()}>Reload page</Button>
		</div>
	);
}
