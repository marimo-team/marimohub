import { createElement } from 'react';
import { createBrowserRouter } from 'react-router-dom';
import App from './App';
import { RootRouteError } from './components/RootRouteError';
import { appBasePath } from './lib/basePath';
import type { InitialRoutes } from './lib/initialRoute';

export function createAppRouter(initialRoutes: InitialRoutes = {}) {
	return createBrowserRouter(
		[
			{
				path: '*',
				element: createElement(App, { initialRoutes }),
				ErrorBoundary: RootRouteError,
			},
		],
		{ basename: appBasePath() },
	);
}
