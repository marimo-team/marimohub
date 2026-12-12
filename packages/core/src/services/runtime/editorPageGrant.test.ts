import { describe, expect, it } from 'vitest';
import { NotebookId, ProjectId, SessionId, UserId } from '../../ids';
import { signHs256Token } from '../../internal/hs256';
import { mintAiSessionToken } from '../ai/aiSessionConfig';
import {
	EDITOR_PAGE_GRANT_TTL_SECONDS,
	editorPageGrantCookie,
	editorPageGrantFromCookies,
	signEditorPageGrant,
	verifyEditorPageGrant,
} from './editorPageGrant';

const SECRET = 'a-test-signing-secret-at-least-32-bytes-long!!';
const grant = {
	projectId: ProjectId.create(),
	notebookId: NotebookId.create(),
	sessionId: SessionId.create(),
	userId: UserId.parse('user_a'),
};
const NOW = 1_800_000_000_000;

describe('editor page grant', () => {
	it('round-trips its claims and reports its expiry', async () => {
		const token = await signEditorPageGrant(SECRET, grant, () => NOW);
		expect(await verifyEditorPageGrant(SECRET, token, () => NOW)).toEqual({
			...grant,
			expiresAt: NOW + EDITOR_PAGE_GRANT_TTL_SECONDS * 1000,
		});
	});

	it('expires with the start authorization when it ends before the grant TTL', async () => {
		const expiresAt = NOW + 3000;
		const token = await signEditorPageGrant(
			SECRET,
			{ ...grant, authorizationExpiresAt: new Date(expiresAt).toISOString() },
			() => NOW,
		);
		expect(await verifyEditorPageGrant(SECRET, token, () => expiresAt - 1)).toMatchObject({
			expiresAt,
		});
		expect(await verifyEditorPageGrant(SECRET, token, () => expiresAt)).toBeNull();
	});

	it('expires', async () => {
		const token = await signEditorPageGrant(SECRET, grant, () => NOW);
		const lifetime = EDITOR_PAGE_GRANT_TTL_SECONDS * 1000;
		expect(await verifyEditorPageGrant(SECRET, token, () => NOW + lifetime - 1)).not.toBeNull();
		expect(await verifyEditorPageGrant(SECRET, token, () => NOW + lifetime)).toBeNull();
	});

	it('rejects another secret and a changed payload', async () => {
		const token = await signEditorPageGrant(SECRET, grant, () => NOW);
		expect(await verifyEditorPageGrant(`${SECRET}x`, token, () => NOW)).toBeNull();
		const [header, , signature] = token.split('.');
		const other = await signEditorPageGrant(
			SECRET,
			{ ...grant, userId: UserId.parse('user_b') },
			() => NOW,
		);
		const forged = `${header}.${other.split('.')[1]}.${signature}`;
		expect(await verifyEditorPageGrant(SECRET, forged, () => NOW)).toBeNull();
	});

	it('rejects other tokens signed with the same secret', async () => {
		// The sandbox holds this token, and it carries the same claims.
		const aiToken = await mintAiSessionToken(SECRET, grant, { now: () => NOW });
		expect(await verifyEditorPageGrant(SECRET, aiToken, () => NOW)).toBeNull();
	});

	it.each([
		['a missing expiry', { exp: undefined }],
		['a malformed session id', { sub: 'not-a-session' }],
		['a malformed project id', { project_id: '../other' }],
		['a missing user', { user_id: undefined }],
	])('rejects %s', async (_name, override) => {
		const token = await signHs256Token(SECRET, {
			aud: 'editor-page',
			sub: grant.sessionId,
			project_id: grant.projectId,
			notebook_id: grant.notebookId,
			user_id: grant.userId,
			exp: NOW / 1000 + 60,
			...override,
		});
		expect(await verifyEditorPageGrant(SECRET, token, () => NOW)).toBeNull();
	});

	it.each(['', 'a.b', 'a.b.c', 'a.b.c.d'])('rejects the malformed token %j', async (token) => {
		expect(await verifyEditorPageGrant(SECRET, token, () => NOW)).toBeNull();
	});
});

describe('editor page grant cookie', () => {
	it('is limited to the session route and hidden from page scripts', () => {
		expect(editorPageGrantCookie('https://hub.example.com/hub/proxy/token/', 'abc')).toBe(
			'mhub_editor_page=abc; Path=/hub/proxy/token; Max-Age=60; HttpOnly; SameSite=Strict; Secure',
		);
	});

	it('omits Secure on an insecure origin, where the browser would drop the cookie', () => {
		expect(editorPageGrantCookie('http://localhost:3000/proxy/token/', 'abc')).not.toContain(
			'Secure',
		);
	});

	it.each([
		['mhub_editor_page=abc', 'abc'],
		['session=x; mhub_editor_page=a.b.c; theme=dark', 'a.b.c'],
		['mhub_editor_page=a=b', 'a=b'],
		['other_mhub_editor_page=abc', undefined],
		['', undefined],
		[null, undefined],
	])('reads the grant from the cookie header %j', (header, token) => {
		expect(editorPageGrantFromCookies(header)).toBe(token);
	});
});
