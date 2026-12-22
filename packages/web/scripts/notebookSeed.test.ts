import { execFileSync } from 'node:child_process';
import { createProjectId, createSessionId, defaultRegistry, UserId } from '@marimo-hub/core';
import { describe, expect, it } from 'vitest';
import { databaseRecipe } from '@/lib/databaseRecipes';
import { seededNotebookCode } from '@/components/DataBrowser/notebookSeed';

const registry = defaultRegistry();
const name = 'team "east"\\prod';
const password = 'fixture-secret@:/éπ';
const sql = { host: 'db.example.org', database: 'Sales "West"', username: 'reader', password };

function runRecipe(kind: string, config: object, assertions: string, realDriver = false) {
	const definition = registry.get(kind);
	const descriptor = registry.describe(kind);
	const parsed = definition.configSchema.parse(config);
	const rendered = definition.render({
		config: parsed,
		instanceName: name,
		projectId: createProjectId(),
		principal: { userId: UserId.parse('user-1'), email: 'ada@example.com' },
		workload: { kind: 'session', id: createSessionId() },
	});

	const resolved = definition.resolveRequirements?.(parsed);
	const recipe = databaseRecipe(descriptor, name, resolved)!;
	const code = seededNotebookCode({ ...recipe, heading: name, title: 'Test' });
	expect(code).toMatch(/^# \/\/\/ script\n/);
	expect(code).toContain(
		`# dependencies = ${JSON.stringify(resolved ?? descriptor.requirements)}\n# ///`,
	);
	expect(code).not.toContain('fixture-secret');
	expect(code).not.toContain('db.example.org');

	// The cell must define its function before any driver or credentials are available.
	const program = `
import ast, json, os, sys, tempfile, unittest
from urllib.parse import parse_qs, urlsplit
from pathlib import Path
from unittest.mock import Mock

data = json.load(sys.stdin)
tree = ast.parse(data["code"])
cell = [node for node in tree.body if isinstance(node, ast.FunctionDef)][-1]
cell.decorator_list = []
exec(compile(ast.Module(body=[cell], type_ignores=[]), "starter.py", "exec"))
connect, = _()
assert connect.__name__ == data["exportName"]

driver = Mock()
if not data["realDriver"]:
    sys.modules.update(dict.fromkeys(["sqlalchemy", "pymongo", "snowflake", "redshift_connector"], driver))
    sys.modules["snowflake.connector"] = driver.connector
check = unittest.TestCase()
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    os.environ.clear()
    with check.assertRaisesRegex(RuntimeError, "restart"):
        connect()
    os.environ["MARIMOHUB_INTEGRATIONS_DIR"] = tmp
    with check.assertRaisesRegex(RuntimeError, "restart"):
        connect()
    for file in data["files"]:
        path = root / file["path"]
        path.parent.mkdir(exist_ok=True)
        path.write_text(file["content"])
    descriptor = root / data["path"]
    config = json.loads(descriptor.read_text())
    if any(key.endswith("_env") for key in config):
        with check.assertRaises(KeyError):
            connect()
    if "authenticator" in config:
        descriptor.write_text(json.dumps(dict(config, authenticator="unknown")))
        with check.assertRaisesRegex(ValueError, "Unsupported"):
            connect()
        descriptor.write_text(json.dumps(config))
    assert not driver.mock_calls
    os.environ.update(data["env"])
    ${assertions.trim().replaceAll('\n', '\n    ')}
`;
	const args = realDriver
		? [
				'run',
				'--isolated',
				'--no-project',
				...recipe.requirements.flatMap((pkg) => ['--with', pkg]),
				'python',
			]
		: [];
	execFileSync(realDriver ? 'uv' : 'python3', [...args, '-I', '-c', program], {
		input: JSON.stringify({
			realDriver,
			code,
			exportName: recipe.exportName,
			files: rendered.files,
			path: `${kind}/${name}.json`,
			env: rendered.env,
		}),
	});
}

function withCa(kind: string, trust: { ca_path: string } | { ca_bundle: string }) {
	return kind === 'mysql'
		? { ...sql, ssl: { mode: 'verify_identity', ...trust } }
		: { host: sql.host, tls: { mode: 'enabled', ...trust } };
}

describe('database notebook starters', () => {
	it.each([
		[{ method: 'password', password }, { password }],
		[
			{ method: 'oauth', token: password },
			{ authenticator: 'oauth', token: password },
		],
		[{ method: 'key_pair', private_key: password }, {}],
		[
			{ method: 'key_pair', private_key: password, private_key_passphrase: password },
			{ private_key_file_pwd: password },
		],
	] as const)('connects to Snowflake using $method (%#)', (auth, expected) => {
		runRecipe(
			'snowflake',
			{ account: 'org-test', user: 'reader', warehouse: 'WH', role: 'DATA', auth },
			`
result = connect()
args = dict(account="org-test", user="reader", warehouse="WH", role="DATA", **${JSON.stringify(expected)})
if "${auth.method}" == "key_pair":
    args["private_key_file"] = str(descriptor.with_name(Path(config["private_key_path"]).name))
    assert Path(args["private_key_file"]).read_text() == ${JSON.stringify(password)}
driver.connector.connect.assert_called_once_with(**args)
assert result is driver.connector.connect.return_value
`,
		);
	});

	it.each([
		['mysql', withCa('mysql', { ca_path: import.meta.filename })],
		['mysql', { ...sql, ssl: { mode: 'disabled' } }],
		['sqlserver', sql],
		['sqlserver', { ...sql, driver: { name: 'pymssql' } }],
	] as const)('creates a lazy %s engine from the rendered URL (%#)', (kind, config) => {
		runRecipe(
			kind,
			config,
			`
result = connect()
url = os.environ[config["url_env"]]
driver.make_url.assert_called_once_with(url)
driver.make_url.return_value.set.assert_called_once_with(database=${JSON.stringify(sql.database)})
options = {}
if "${kind}" == "mysql":
    options["connect_args"] = {"password": ${JSON.stringify(password)}.encode("utf-8")}
driver.create_engine.assert_called_once_with(driver.make_url.return_value.set.return_value, **options)
assert result is driver.create_engine.return_value
`,
		);
	});

	const driverTest = it.runIf(process.env.MARIMOHUB_UV_INTEGRATION === '1');
	driverTest(
		'initializes PyMySQL with UTF-8 password bytes and RSA support in a fresh environment',
		() => {
			runRecipe(
				'mysql',
				{ ...sql, ssl: { mode: 'disabled' } },
				`
import pymysql, pymysql._auth
from sqlalchemy import event
assert pymysql._auth._have_cryptography
engine = connect()
assert engine.url.database == ${JSON.stringify(sql.database)}
@event.listens_for(engine, "do_connect")
def check_driver(dialect, record, args, kwargs):
    connection = pymysql.connect(*args, **kwargs, defer_connect=True)
    assert connection.password == ${JSON.stringify(password)}.encode("utf-8")
    raise StopIteration
with check.assertRaises(StopIteration):
    engine.raw_connection()
`,
				true,
			);
		},
		60_000,
	);

	driverTest(
		'creates a real pymssql engine without installing pyodbc',
		() => {
			runRecipe(
				'sqlserver',
				{ ...sql, driver: { name: 'pymssql' } },
				`
from importlib.util import find_spec
assert find_spec("pyodbc") is None
engine = connect()
assert engine.driver == "pymssql"
assert engine.url.database == ${JSON.stringify(sql.database)}
engine.dispose()
`,
				true,
			);
		},
		60_000,
	);

	it.each([{ method: 'none' }, { method: 'password', username: 'reader', password }])(
		'creates a lazy MongoDB client with $method auth',
		(auth) => {
			runRecipe(
				'mongodb',
				{ host: sql.host, auth },
				`
result = connect()
url = os.environ[config["url_env"]]
driver.MongoClient.assert_called_once_with(url, connect=False)
assert result is driver.MongoClient.return_value
`,
			);
		},
	);

	it.each(['mysql', 'mongodb'])('uses the sandbox copy of a bundled %s CA', (kind) => {
		runRecipe(
			kind,
			withCa(kind, { ca_bundle: 'test certificate' }),
			`
connect()
uri = (driver.make_url if "${kind}" == "mysql" else driver.MongoClient).call_args.args[0]
query = parse_qs(urlsplit(uri).query)
assert Path(query["${kind === 'mysql' ? 'ssl_ca' : 'tlsCAFile'}"][0]).read_text() == "test certificate"
`,
		);
	});

	it.each(['mysql', 'mongodb'])('fails closed for a missing %s CA', (kind) => {
		runRecipe(
			kind,
			withCa(kind, { ca_path: '/missing/test-ca.pem' }),
			`
with check.assertRaisesRegex(FileNotFoundError, "CA bundle"):
    connect()
assert not driver.mock_calls
`,
		);
	});

	it('preserves Redshift SSL verification and runtime credentials', () => {
		runRecipe(
			'redshift',
			{ ...sql, ssl_mode: 'verify-full' },
			`
result = connect()
driver.connect.assert_called_once_with(host="db.example.org", port=5439, user="reader",
    password=${JSON.stringify(password)}, database=${JSON.stringify(sql.database)}, ssl=True, sslmode="verify-full")
assert result is driver.connect.return_value
`,
		);
	});

	it('leaves plain snippets without script metadata', () => {
		expect(
			seededNotebookCode({ title: 'Test', heading: 'Test', description: '', snippet: 'pass' }),
		).toMatch(/^import marimo/);
	});
});

it('waits for an explicit load_rows call before connecting to Databricks', () => {
	const definition = registry.get('databricks');
	const config = definition.configSchema.parse({
		host: 'fixture.example.test',
		http_path: '/sql/1.0/warehouses/123abc',
		auth: { method: 'personal_access_token', token: password },
	});
	const rendered = definition.render({
		config,
		instanceName: 'analytics',
		projectId: createProjectId(),
		principal: { userId: UserId.parse('user-1') },
		workload: { kind: 'session', id: createSessionId() },
	});
	const code = seededNotebookCode({
		title: 'Orders',
		heading: 'Orders',
		description: '',
		snippet: definition.browse!.snippet('analytics', ['main', 'sales'], 'orders'),
		requirements: definition.resolveRequirements?.(config),
	});
	expect(code).not.toContain(password);
	execFileSync(
		'python3',
		[
			'-I',
			'-c',
			`
import ast, json, os, sys, tempfile
from pathlib import Path
from unittest.mock import MagicMock

data = json.load(sys.stdin)
cell = [n for n in ast.parse(data["code"]).body if isinstance(n, ast.FunctionDef)][-1]
assert isinstance(cell.body[-1], ast.Return)
body = ast.Module(body=cell.body[:-1], type_ignores=[])
driver = MagicMock()
sys.modules["databricks"] = driver
with tempfile.TemporaryDirectory() as tmp:
    os.environ.clear()
    os.environ.update(data["env"], MARIMOHUB_INTEGRATIONS_DIR=tmp)
    for file in data["files"]:
        path = Path(tmp) / file["path"]
        path.parent.mkdir(exist_ok=True)
        path.write_text(file["content"])
    exec(compile(body, "orders.py", "exec"))
    assert callable(load_rows)
    assert not driver.mock_calls
    rows = load_rows()
    driver.sql.connect.assert_called_once_with(server_hostname="fixture.example.test", http_path="/sql/1.0/warehouses/123abc", access_token=data["password"])
    cursor = driver.sql.connect.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
    assert rows is cursor.fetchall.return_value
    cursor.execute.assert_called_once_with("SELECT * FROM \`main\`.\`sales\`.\`orders\` LIMIT 100")
`,
		],
		{ input: JSON.stringify({ code, env: rendered.env, files: rendered.files, password }) },
	);
});
