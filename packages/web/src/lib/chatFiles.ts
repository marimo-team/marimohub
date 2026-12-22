import {
	CHAT_FILE_BYTES,
	CHAT_FILE_COUNT,
	ChatFileNameSchema,
	chatFileFormats,
} from '@marimo-hub/core/chat/attachments';
import type { ChatSkillPin } from '@/api/conversations';
import type { ChatUpload } from '@marimo-hub/core/chat/attachments';

import { formatBytes } from './formatBytes';

export type DraftFile = { key: string; size: number; upload: ChatUpload };
export type ChatDraft = {
	model?: string;
	skills: ChatSkillPin[];
	text: string;
	attachments: DraftFile[];
};
export const emptyDraft: ChatDraft = { text: '', attachments: [], skills: [] };
export const attachmentLimitMessage = `Attach up to ${CHAT_FILE_COUNT} files, ${formatBytes(CHAT_FILE_BYTES)} each.`;
export const fileAccept = chatFileFormats
	.flatMap((format) => format.extensions.map((ext) => `.${ext}`))
	.join(',');
const supportedFormats = new Intl.ListFormat('en', { type: 'disjunction' }).format(
	new Set(chatFileFormats.map((format) => format.label)),
);

export function uploadDataUrl(file: ChatUpload) {
	return `data:${file.mediaType};base64,${file.data}`;
}

export async function readChatFile(file: File): Promise<DraftFile> {
	const extension = file.name.split('.').at(-1)?.toLowerCase();
	const mediaType = (
		chatFileFormats.find((format) => format.mediaType === file.type) ??
		chatFileFormats.find((format) => format.extensions.some((ext) => ext === extension))
	)?.mediaType;
	if (!mediaType) throw new Error(`Choose a ${supportedFormats} file.`);
	if (file.size === 0 || file.size > CHAT_FILE_BYTES)
		throw new Error(
			`${file.name} must be a nonempty file of ${formatBytes(CHAT_FILE_BYTES)} or less.`,
		);
	const name = ChatFileNameSchema.safeParse(file.name);
	if (!name.success)
		throw new Error('Choose a shorter filename without path separators or control characters.');
	const data = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () =>
			typeof reader.result === 'string'
				? resolve(reader.result.slice(reader.result.indexOf(',') + 1))
				: reject(new Error('Could not read attachment'));
		reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
		reader.readAsDataURL(file);
	});
	return {
		key: crypto.randomUUID(),
		size: file.size,
		upload: { name: name.data, mediaType, data },
	};
}
