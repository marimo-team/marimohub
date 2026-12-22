import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitepress';
import type { Plugin } from 'vitepress';
import llmstxt from 'vitepress-plugin-llms';
import { assertBuiltAssets } from './buildAssets';

const REPO = 'https://github.com/marimo-team/marimohub';
const SITE = 'https://marimohub.docs.marimo.io';
const OPENAPI_PATH = fileURLToPath(new URL('../../../packages/api/openapi.yaml', import.meta.url));

const openApiArtifact: Plugin = {
	name: 'marimohub-openapi-artifact',
	apply: 'build' as const,
	generateBundle() {
		this.emitFile({
			type: 'asset',
			fileName: 'openapi.yaml',
			source: readFileSync(OPENAPI_PATH, 'utf8'),
		});
	},
};

// Content lives in the repo-root docs/ folder; this package is just the site tooling.
export default defineConfig({
	title: 'marimohub',
	description:
		'Self-hostable, provider-agnostic platform for storing and running marimo notebooks.',
	srcDir: '../../docs',
	cleanUrls: true,
	lastUpdated: true,
	sitemap: { hostname: SITE },
	transformPageData({ relativePath, title, description, frontmatter }, { siteConfig }) {
		if (relativePath !== 'integrations.md' && !relativePath.startsWith('integrations/')) return;
		const url = new URL(relativePath.replace(/\.md$/, ''), SITE).href;
		// VitePress updates frontmatter head tags on client-side navigation.
		frontmatter.head = [
			...(frontmatter.head ?? []),
			['link', { rel: 'canonical', href: url }],
			['meta', { property: 'og:url', content: url }],
			['meta', { property: 'og:title', content: `${title} | ${siteConfig.site.title}` }],
			['meta', { property: 'og:description', content: description }],
		];
	},
	// A successful VitePress render can still reference omitted hydration chunks.
	buildEnd: ({ outDir, site }) => assertBuiltAssets(outDir, site.base),

	vite: {
		plugins: [
			openApiArtifact,
			// Emits llms.txt, llms-full.txt, and a raw-markdown twin next to every page.
			llmstxt({
				domain: SITE,
				// Keep the home page twin (it has real content below the hero), but drop
				// it from llms.txt where its missing h1 would list it as "Untitled".
				excludeIndexPage: false,
				ignoreFilesPerOutput: { llmsTxt: ['index.md'] },
				// Mirrors srcExclude: setup/** and partials/** are @include-d into pages.
				ignoreFiles: ['README.md', 'setup/**', 'partials/**'],
			}),
		],
	},

	head: [
		['link', { rel: 'icon', type: 'image/png', href: '/marimo-logo.png' }],
		['meta', { name: 'theme-color', content: '#14b8a6' }],
		['meta', { property: 'og:title', content: 'marimohub' }],
		[
			'meta',
			{
				property: 'og:description',
				content: 'Self-hostable, provider-agnostic platform for marimo notebooks.',
			},
		],
		[
			'script',
			{
				async: 'true',
				src: 'https://widget.kapa.ai/kapa-widget.bundle.js',
				'data-website-id': 'a8d33c2e-7970-4f77-a09b-ea606a0f41c7',
				'data-project-name': 'marimohub',
				'data-project-color': '#0d9488',
				'data-project-logo': '/marimo-logo.png',
				// Follow the site's dark-mode toggle (VitePress sets .dark on <html>).
				'data-color-scheme-selector': '.dark',
				'data-font-family': "'Inter', ui-sans-serif, system-ui, sans-serif",
				// Match --vp-c-bg / --vp-c-bg-soft so the modal blends with the site.
				'data-surface-color-dark': '#1b1b1f',
				'data-surface-elevated-color-dark': '#202127',
				'data-example-questions':
					'How do I deploy marimohub with Helm?,What storage backends are supported?,How do I configure authentication?,How do sandboxes run notebooks?',
				'data-chat-disclaimer':
					'Answers are AI-generated from the [marimohub docs](https://marimohub.docs.marimo.io) and may contain mistakes — verify anything important.',
				'data-kapa-branding-hidden': 'true',
			},
		],
	],

	// README.md is the GitHub folder index; index.md is the site home.
	// setup/** are body-only partials pulled into the port pages via @include and
	// rendered in the wizard — not standalone pages.
	srcExclude: ['README.md', 'setup/**', 'partials/**'],
	rewrites: {
		'deploying/README.md': 'deploying/index.md',
	},

	themeConfig: {
		nav: [
			{
				text: 'Start',
				link: '/getting-started',
				activeMatch: '^/(getting-started|feature-gallery|deployment-options|testing-locally)',
			},
			{
				text: 'Configure',
				activeMatch:
					'^/(auth|service-accounts|storage|compute|browser-runtime|marimo-assets|editor-sessions|surfaces|theming|sandbox-image|apps|thumbnails|jobs|ai|environment-and-access|integration-iac|integration-secrets|integrations|data-browser|support|notifications|project-alerts|organizing-projects|importing-notebooks|syncing|notebook-previews|workload-identity-federation)',
				items: [
					{ text: 'Storage', link: '/storage' },
					{ text: 'Compute', link: '/compute' },
					{ text: 'Browser compute', link: '/browser-runtime' },
					{ text: 'Shared marimo assets', link: '/marimo-assets' },
					{ text: 'Editor sessions', link: '/editor-sessions' },
					{ text: 'Persistence and recovery', link: '/persistence' },
					{ text: 'Session surfaces', link: '/surfaces' },
					{ text: 'Theming', link: '/theming' },
					{ text: 'Auth', link: '/auth' },
					{ text: 'Service accounts', link: '/service-accounts' },
					{ text: 'Sandbox image', link: '/sandbox-image' },
					{ text: 'Notebook apps', link: '/apps' },
					{ text: 'Notebook thumbnails', link: '/thumbnails' },
					{ text: 'Notebook jobs', link: '/jobs' },
					{ text: 'Managed AI', link: '/ai' },
					{ text: 'Environment & cloud access', link: '/environment-and-access' },
					{ text: 'Integrations', link: '/integrations' },
					{ text: 'Object uploads', link: '/data-browser' },
					{ text: 'Notifications', link: '/notifications' },
					{ text: 'Support', link: '/support' },
					{ text: 'Project alerts', link: '/project-alerts' },
					{ text: 'Organizing projects', link: '/organizing-projects' },
					{ text: 'Integration secret sources', link: '/integration-secrets' },
					{ text: 'Integrations as code', link: '/integration-iac' },
					{ text: 'Import notebooks from a folder', link: '/importing-notebooks' },
					{ text: 'Syncing from external sources', link: '/syncing' },
					{ text: 'Notebook previews', link: '/notebook-previews' },
					{ text: 'Workload Identity Federation', link: '/workload-identity-federation' },
				],
			},
			{ text: 'Deploy', link: '/deploying/', activeMatch: '^/deploying/' },
			{
				text: 'Operate',
				activeMatch: '^/(security|operations|app-pools|warm-pools|troubleshooting)',
				items: [
					{ text: 'Security', link: '/security' },
					{ text: 'Operations', link: '/operations' },
					{ text: 'App pools', link: '/app-pools' },
					{ text: 'Warm sandbox pools', link: '/warm-pools' },
					{ text: 'Troubleshooting', link: '/troubleshooting' },
				],
			},
			{
				text: 'Reference',
				activeMatch:
					'^/(configuration|api|api-tokens|mcp|host-protocol|search|cli|architecture|agent-guide)',
				items: [
					{ text: 'Configuration', link: '/configuration' },
					{ text: 'API & client', link: '/api' },
					{ text: 'API tokens', link: '/api-tokens' },
					{ text: 'MCP server', link: '/mcp' },
					{ text: 'Host protocol', link: '/host-protocol' },
					{ text: 'Search', link: '/search' },
					{ text: 'CLI', link: '/cli' },
					{ text: 'How it works', link: '/architecture' },
					{ text: 'Agent guide', link: '/agent-guide' },
				],
			},
			{ text: 'Contribute', link: '/contributing/docs-style' },
		],

		sidebar: [
			{
				text: 'Start',
				items: [
					{ text: 'Overview', link: '/' },
					{ text: 'Feature gallery', link: '/feature-gallery' },
					{ text: 'Getting started', link: '/getting-started' },
					{ text: 'Testing locally', link: '/testing-locally' },
					{ text: 'Deployment options', link: '/deployment-options' },
				],
			},
			{
				text: 'Configure',
				items: [
					{ text: 'Storage', link: '/storage' },
					{ text: 'Compute', link: '/compute' },
					{ text: 'Browser compute', link: '/browser-runtime' },
					{ text: 'Shared marimo assets', link: '/marimo-assets' },
					{ text: 'Editor sessions', link: '/editor-sessions' },
					{ text: 'Persistence and recovery', link: '/persistence' },
					{ text: 'Session surfaces', link: '/surfaces' },
					{ text: 'Theming', link: '/theming' },
					{ text: 'Auth', link: '/auth' },
					{ text: 'Service accounts', link: '/service-accounts' },
					{ text: 'Sandbox image', link: '/sandbox-image' },
					{ text: 'Notebook apps', link: '/apps' },
					{ text: 'Notebook thumbnails', link: '/thumbnails' },
					{ text: 'Notebook jobs', link: '/jobs' },
					{ text: 'Managed AI', link: '/ai' },
					{ text: 'Environment & cloud access', link: '/environment-and-access' },
					{
						text: 'Integrations',
						link: '/integrations',
						collapsed: true,
						items: [
							{
								text: 'Databases and warehouses',
								collapsed: true,
								items: [
									{ text: 'PostgreSQL', link: '/integrations/postgres' },
									{ text: 'MySQL', link: '/integrations/mysql' },
									{ text: 'Microsoft SQL Server', link: '/integrations/sqlserver' },
									{ text: 'MongoDB', link: '/integrations/mongodb' },
									{ text: 'ClickHouse', link: '/integrations/clickhouse' },
									{ text: 'Snowflake', link: '/integrations/snowflake' },
									{ text: 'Google BigQuery', link: '/integrations/bigquery' },
									{ text: 'Amazon Redshift', link: '/integrations/redshift' },
									{ text: 'MotherDuck', link: '/integrations/motherduck' },
									{ text: 'Google Sheets', link: '/integrations/google-sheets' },
								],
							},
							{
								text: 'SQL and compute',
								collapsed: true,
								items: [
									{ text: 'Databricks SQL', link: '/integrations/databricks' },
									{ text: 'Amazon Athena', link: '/integrations/athena' },
									{ text: 'Trino', link: '/integrations/trino' },
									{ text: 'PySpark (Spark Connect)', link: '/integrations/pyspark' },
									{ text: 'Remote DuckDB', link: '/integrations/duckdb-http' },
									{ text: 'DuckLake', link: '/integrations/ducklake' },
								],
							},
							{
								text: 'Object storage',
								collapsed: true,
								items: [
									{ text: 'Amazon S3', link: '/integrations/s3' },
									{ text: 'Google Cloud Storage', link: '/integrations/gcs' },
									{ text: 'Azure Blob Storage', link: '/integrations/azure-blob' },
								],
							},
							{
								text: 'Apache Iceberg',
								collapsed: true,
								items: [
									{ text: 'Iceberg REST', link: '/integrations/iceberg-rest' },
									{ text: 'Iceberg SQL', link: '/integrations/iceberg-sql' },
									{ text: 'Iceberg Hive', link: '/integrations/iceberg-hive' },
									{ text: 'Iceberg AWS Glue', link: '/integrations/iceberg-glue' },
									{ text: 'Iceberg DynamoDB', link: '/integrations/iceberg-dynamodb' },
									{ text: 'Iceberg BigQuery Metastore', link: '/integrations/iceberg-bigquery' },
								],
							},
							{
								text: 'Python packages',
								collapsed: true,
								items: [
									{ text: 'Python package index', link: '/integrations/python-package-index' },
									{ text: 'JFrog Artifactory', link: '/integrations/jfrog-artifactory' },
									{ text: 'Azure Artifacts', link: '/integrations/azure-artifacts' },
									{ text: 'GitLab Package Registry', link: '/integrations/gitlab-packages' },
									{ text: 'AWS CodeArtifact', link: '/integrations/aws-codeartifact' },
								],
							},
							{
								text: 'Machine learning and agents',
								collapsed: true,
								items: [
									{ text: 'Hugging Face', link: '/integrations/huggingface' },
									{ text: 'Weights & Biases', link: '/integrations/wandb' },
									{ text: 'MCP server', link: '/integrations/mcp-server' },
									{ text: 'Agent context', link: '/integrations/agent-context' },
								],
							},
							{
								text: 'Runtime and appearance',
								collapsed: true,
								items: [
									{ text: 'Environment variables', link: '/integrations/custom-env' },
									{ text: 'Startup script', link: '/integrations/startup-script' },
									{ text: 'Custom CSS', link: '/integrations/custom-css' },
									{ text: 'HTML head', link: '/integrations/html-head' },
									{ text: 'marimo Studio', link: '/integrations/marimo-studio' },
								],
							},
							{
								text: 'Observability',
								collapsed: true,
								items: [
									{ text: 'OpenTelemetry logs', link: '/integrations/otlp-logs' },
									{ text: 'OpenTelemetry traces', link: '/integrations/otlp-traces' },
								],
							},
						],
					},
					{ text: 'Object uploads', link: '/data-browser' },
					{ text: 'Notifications', link: '/notifications' },
					{ text: 'Support', link: '/support' },
					{ text: 'Project alerts', link: '/project-alerts' },
					{ text: 'Organizing projects', link: '/organizing-projects' },
					{ text: 'Integration secret sources', link: '/integration-secrets' },
					{ text: 'Integrations as code', link: '/integration-iac' },
					{ text: 'Import notebooks from a folder', link: '/importing-notebooks' },
					{ text: 'Syncing from external sources', link: '/syncing' },
					{ text: 'Notebook previews', link: '/notebook-previews' },
					{ text: 'Workload Identity Federation', link: '/workload-identity-federation' },
				],
			},
			{
				text: 'Deploying',
				link: '/deploying/',
				collapsed: false,
				items: [
					{ text: 'Helm', link: '/deploying/helm' },
					{ text: 'Single instance', link: '/deploying/single-instance' },
					{ text: 'CoreWeave (CKS)', link: '/deploying/cks' },
					{ text: 'Kubernetes', link: '/deploying/kubernetes' },
					{ text: 'GCP', link: '/deploying/gcp' },
					{ text: 'AWS', link: '/deploying/aws' },
					{ text: 'Azure', link: '/deploying/azure' },
					{ text: 'Cloudflare', link: '/deploying/cloudflare' },
					{ text: 'Asset caching', link: '/deploying/asset-caching' },
				],
			},
			{
				text: 'Operating',
				items: [
					{ text: 'Security', link: '/security' },
					{ text: 'Operations', link: '/operations' },
					{ text: 'App pools', link: '/app-pools' },
					{ text: 'Warm sandbox pools', link: '/warm-pools' },
					{ text: 'Troubleshooting', link: '/troubleshooting' },
				],
			},
			{
				text: 'Reference',
				items: [
					{ text: 'Configuration', link: '/configuration' },
					{ text: 'API & client', link: '/api' },
					{ text: 'API tokens', link: '/api-tokens' },
					{ text: 'MCP server', link: '/mcp' },
					{ text: 'Host protocol', link: '/host-protocol' },
					{ text: 'Search', link: '/search' },
					{ text: 'CLI', link: '/cli' },
					{ text: 'How it works', link: '/architecture' },
					{ text: 'Agent guide', link: '/agent-guide' },
				],
			},
			{
				text: 'Contribute',
				items: [{ text: 'Documentation style', link: '/contributing/docs-style' }],
			},
		],

		outline: { level: [2, 3], label: 'On this page' },

		editLink: {
			pattern: `${REPO}/edit/main/docs/:path`,
			text: 'Edit this page on GitHub',
		},

		search: { provider: 'local' },

		socialLinks: [{ icon: 'github', link: REPO }],

		footer: {
			message: 'Provider-agnostic. Deploy anywhere.',
			copyright: 'Copyright © marimo',
		},
	},
});
