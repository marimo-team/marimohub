import { z } from 'zod';
import { sheetPreviewRange, SPREADSHEET_ID } from '../../../ports/databaseBrowser';
import { defineIntegration, envSegment } from '../sdk';
import { zSecret } from '../secretFields';
import { renderConnection, renderFile } from './common';

export const googleSheets = defineIntegration({
	kind: 'google_sheets',
	title: 'Google Sheets',
	description: 'Read one spreadsheet. Share it with the service account as a Viewer.',
	category: 'database',
	brand: { icon: 'googlesheets', color: '#34A853' },
	schemaVersion: 1,
	configSchema: z.strictObject({
		spreadsheet_id: z
			.string()
			.regex(SPREADSHEET_ID, 'Enter the spreadsheet ID only')
			.describe('The ID between /d/ and /edit in the spreadsheet URL'),
		credentials_json: zSecret().describe(
			'Service account JSON key. Share the spreadsheet with its client_email.',
		),
	}),
	requirements: ['google-api-python-client>=2', 'google-auth>=2'],
	uiHints: {
		spreadsheet_id: { group: 'Connection', order: 1 },
		credentials_json: { group: 'Authentication', order: 2, widget: 'textarea' },
	},
	databaseBrowse: {
		provider: 'google_sheets',
		available: () => ({ ok: true }),
		source: (config) => ({ provider: 'google_sheets', ...config }),
		snippet(instanceName, _namespace, table) {
			const prefix = `MARIMOHUB_GOOGLE_SHEETS_${envSegment(instanceName)}`;
			const range = sheetPreviewRange(table);
			return [
				'import json',
				'import os',
				'from google.oauth2.service_account import Credentials',
				'from googleapiclient.discovery import build',
				'',
				`with open(os.environ["${prefix}_CREDENTIALS_PATH"]) as _key_file:`,
				'    _key = json.load(_key_file)',
				'if _key.get("type") != "service_account":',
				'    raise ValueError("Expected a Google service account key")',
				'credentials = Credentials.from_service_account_info(',
				'    {**_key, "token_uri": "https://oauth2.googleapis.com/token"},',
				'    scopes=["https://www.googleapis.com/auth/spreadsheets.readonly"],',
				')',
				'sheets = build("sheets", "v4", credentials=credentials)',
				'values = sheets.spreadsheets().values().get(',
				`    spreadsheetId=os.environ["${prefix}_SPREADSHEET_ID"],`,
				`    range=${JSON.stringify(range)},`,
				'    valueRenderOption="FORMATTED_VALUE",',
				').execute().get("values", [])',
				'width = max(map(len, values), default=0)',
				'headers, *rows = [row + [""] * (width - len(row)) for row in values] or [[]]',
				'headers, rows',
			].join('\n');
		},
	},
	render({ config, instanceName }) {
		const files: { path: string; content: string }[] = [];
		const credentialsPath = renderFile(
			files,
			`google_sheets/credentials/${instanceName}-sa.json`,
			config.credentials_json,
		);
		return renderConnection({
			tool: 'GOOGLE_SHEETS',
			dir: 'google_sheets',
			instanceName,
			fields: { SPREADSHEET_ID: config.spreadsheet_id, CREDENTIALS_PATH: credentialsPath },
			files,
		});
	},
});
