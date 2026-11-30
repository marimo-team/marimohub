import { jsonLanguage } from '@codemirror/lang-json';
import { snippetCompletion } from '@codemirror/autocomplete';
import type { CompletionSource } from '@codemirror/autocomplete';
import { getLanguageService, TextDocument } from 'vscode-json-languageservice';
import type { JSONSchema } from 'vscode-json-languageservice';
import { configurationSchemas, models } from './configurationSchemas';
import type { ConfigurationSchema } from './configurationSchemas';

const localSchemas = new Map<string, object>(
	[...Object.values(configurationSchemas), models].map((schema) => [schema.$id, schema]),
);

export function schemaCompletion(schema: ConfigurationSchema) {
	const service = getLanguageService({
		schemaRequestService: async (uri) => {
			const local = localSchemas.get(uri);
			if (!local) throw new Error('Only bundled configuration schemas are available');
			return JSON.stringify(local);
		},
	});
	service.configure({
		schemas: [
			{
				uri: configurationSchemas[schema].$id,
				fileMatch: ['*'],
				schema: configurationSchemas[schema] as JSONSchema,
			},
		],
	});
	const complete: CompletionSource = async (context) => {
		const document = TextDocument.create(
			'file:///configuration.json',
			'json',
			0,
			context.state.doc.toString(),
		);
		const parsed = service.parseJSONDocument(document);
		// The integration kind chooses the schema; a pasted $schema must not override it.
		if (parsed.root?.type === 'object') {
			const properties = parsed.root.properties;
			properties.splice(
				0,
				properties.length,
				...properties.filter((property) => property.keyNode.value !== '$schema'),
			);
		}
		const result = await service.doComplete(document, document.positionAt(context.pos), parsed);
		if (context.aborted || !result?.items.length) return null;
		const edit = result.items[0].textEdit;
		const range = edit && ('range' in edit ? edit.range : edit.replace);
		return {
			from: range ? document.offsetAt(range.start) : context.pos,
			to: range ? document.offsetAt(range.end) : context.pos,
			options: result.items.map((item) => {
				const text = item.textEdit?.newText ?? item.insertText ?? item.label;
				const template = text.replaceAll(/(?<!\\)\$(\d+)/g, '${$1}');
				return item.insertTextFormat === 2
					? snippetCompletion(template, { label: item.label, detail: item.detail })
					: { label: item.label, detail: item.detail, apply: text };
			}),
		};
	};
	return [jsonLanguage.data.of({ autocomplete: complete })];
}
