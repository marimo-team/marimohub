import { isDataKind } from '@marimo-hub/core/ports/integrations';
import type { IntegrationBrowseCapability, IntegrationEntry, IntegrationKind } from '@/types';
import { databaseRecipe, hasDatabaseRecipe } from './databaseRecipes';
import { supportsObjectBrowse, supportsTableBrowse } from './integrationBrowse';

export interface IntegrationNotebookInfo {
	description: string;
	snippet: string;
	requirements?: string[];
	exportName?: string;
}

const NOTEBOOK_INFO_BUILDERS: Record<string, (entry: IntegrationEntry) => IntegrationNotebookInfo> =
	{
		pyspark(entry) {
			return {
				description:
					'PySpark connects from the notebook process over Spark Connect. The hub cannot inspect its catalogs without opening a Spark session, so tables are available through PySpark rather than the server-side browser.',
				snippet: [
					'import json',
					'import os',
					'from pathlib import Path',
					'from pyspark.sql import SparkSession',
					'',
					`descriptor_path = Path(os.environ["MARIMOHUB_INTEGRATIONS_DIR"]).joinpath("pyspark", ${JSON.stringify(`${entry.name}.json`)})`,
					'descriptor = json.loads(descriptor_path.read_text())',
					'builder = SparkSession.builder.remote(os.environ[descriptor["remote_env"]])',
					'if app_name := descriptor.get("app_name"):',
					'    builder = builder.appName(app_name)',
					'for key, value in descriptor["spark_config"].items():',
					'    builder = builder.config(key, value)',
					'spark = builder.getOrCreate()',
					'spark',
				].join('\n'),
			};
		},
	};

export function integrationNotebookInfo(
	entry: IntegrationEntry,
	kind: IntegrationKind | undefined,
	surfaces?: IntegrationBrowseCapability['surfaces'],
): IntegrationNotebookInfo | undefined {
	if (kind === undefined) return undefined;
	if (surfaces?.personal_sign_in && (kind.kind === 'pyspark' || kind.kind === 'iceberg_rest')) {
		const variable = kind.kind === 'pyspark' ? 'spark' : 'catalog';
		return {
			description:
				'Run this cell in an exclusive editor. Follow its sign-in instructions in the editor terminal, then run the cell again.',
			snippet: [
				'from marimohub.personal_oauth import connect',
				`${variable} = connect(${JSON.stringify(kind.kind)}, ${JSON.stringify(entry.name)})`,
				variable,
			].join('\n'),
		};
	}
	return (
		databaseRecipe(kind, entry.name, surfaces?.notebook_requirements) ??
		NOTEBOOK_INFO_BUILDERS[kind.kind]?.(entry)
	);
}

type DataPageKind = Pick<IntegrationKind, 'kind'> & Partial<IntegrationKind>;

export function supportsIntegrationDataPage(kind: DataPageKind | undefined): boolean {
	if (!kind) return false;
	const support = kind.data_support;
	if (support) return isDataKind({ data_support: support });
	return (
		!!kind.supports_sql ||
		supportsTableBrowse(kind) ||
		supportsObjectBrowse(kind) ||
		hasDatabaseRecipe(kind.kind) ||
		Object.hasOwn(NOTEBOOK_INFO_BUILDERS, kind.kind) ||
		(kind.category !== undefined &&
			['database', 'catalog', 'engine', 'storage'].includes(kind.category))
	);
}
