import { roleAtLeast } from '@marimo-hub/core';
import type { CredentialKind, Role, Session } from '@marimo-hub/core';
import type { SandboxExposureMode } from '@marimo-hub/core/ports/sandbox-exposure';
import type { SandboxConfig } from './context';
import { authMethodFor } from './shared';

export function personalOAuthForEditor(
	policy: SandboxConfig['personalOAuth'],
	session: Pick<
		Session,
		'mode' | 'origin' | 'editor_sandbox_sharing' | 'restricted_viewer_credentials'
	>,
	role: Role | null,
	credential: CredentialKind,
	exposure: SandboxExposureMode,
	kernelAuth: boolean,
) {
	if (
		!policy?.profiles.length ||
		session.mode !== 'edit' ||
		session.origin?.type === 'preview' ||
		session.editor_sandbox_sharing !== 'exclusive' ||
		session.restricted_viewer_credentials !== false ||
		!roleAtLeast(role, 'editor') ||
		authMethodFor(credential) !== 'session' ||
		(exposure === 'subdomain' && !kernelAuth && !policy.ownerIngress)
	)
		return;
	return policy.profiles;
}
