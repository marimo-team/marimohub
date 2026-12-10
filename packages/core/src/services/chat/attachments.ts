import { z } from 'zod';
import { detectRasterImage } from '../../rasterImage';
import { ValidationError } from '../../errors';

export const CHAT_FILE_BYTES = 1536 * 1024;
export const CHAT_FILE_COUNT = 4;
export const chatFileFormats = [
	{ mediaType: 'image/png', extensions: ['png'], label: 'PNG' },
	{ mediaType: 'image/jpeg', extensions: ['jpg', 'jpeg'], label: 'JPEG' },
	{ mediaType: 'image/webp', extensions: ['webp'], label: 'WebP' },
	{ mediaType: 'text/csv', extensions: ['csv'], label: 'CSV' },
	{ mediaType: 'application/json', extensions: ['json'], label: 'JSON' },
	{ mediaType: 'application/vnd.apache.parquet', extensions: ['parquet'], label: 'Parquet' },
	{
		mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
		extensions: ['xlsx'],
		label: 'Excel',
	},
	{ mediaType: 'application/vnd.ms-excel', extensions: ['xls'], label: 'Excel' },
] as const;

export const ChatMediaTypeSchema = z.enum(chatFileFormats.map((format) => format.mediaType));
export const ChatFileNameSchema = z
	.string()
	.max(180)
	.refine((name) => !/[/\\\p{Cc}]/u.test(name), 'Invalid attachment filename')
	.trim()
	.min(1);

const FileFields = z.object({
	name: ChatFileNameSchema,
	mediaType: ChatMediaTypeSchema,
});
export const ChatAttachmentSchema = FileFields.extend({
	id: z.uuid(),
	size: z.number().int().positive().max(CHAT_FILE_BYTES),
});
export const ChatUploadSchema = FileFields.extend({
	data: z
		.base64()
		.min(4)
		.max((CHAT_FILE_BYTES * 4) / 3),
});
export const ChatUploadsSchema = z.array(ChatUploadSchema).max(CHAT_FILE_COUNT);
export type ChatUpload = z.infer<typeof ChatUploadSchema>;
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

export function decodeChatFile(file: ChatUpload) {
	const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
	if (
		file.mediaType.startsWith('image/') &&
		detectRasterImage(bytes) !== file.mediaType.slice('image/'.length)
	) {
		throw new ValidationError('The image contents do not match the selected image format');
	}
	return bytes;
}
