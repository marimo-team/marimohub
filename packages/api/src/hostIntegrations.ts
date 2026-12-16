import type { MarimoConfigContributor, SessionId } from '@marimo-hub/core';

type Config = ReturnType<MarimoConfigContributor>;
type EditorConfig = (id: SessionId) => Config | Promise<Config>;

/** Trusted in-process contributions. Keep personal settings under editor. */
export interface HostIntegration {
	css?: string;
	env?: Readonly<Record<string, string>>;
	/** Only for new persistent editors without isolation. */
	editor?: {
		env?: Readonly<Record<string, string>>;
		config?: EditorConfig;
	};
}

// Preserve registration order even when preference reads complete out of order.
// Leave reads lazy until provisioning starts alongside the sandbox boot.
export function composeHostIntegrations(
	integrations: readonly HostIntegration[],
	includeEditorDefaults: boolean,
) {
	const css: string[] = [];
	const configs: EditorConfig[] = [];
	const env: Record<string, string> = {};
	Object.setPrototypeOf(env, null);
	for (const integration of integrations) {
		if (integration.css) css.push(integration.css);
		const editor = includeEditorDefaults ? integration.editor : undefined;
		Object.assign(env, integration.env, editor?.env);
		if (editor?.config) configs.push(editor.config);
	}
	return { css: css.join('\n'), env, configs };
}
