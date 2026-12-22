import type { IntegrationKind } from '@/types';

// Local compute maps the integrations directory but leaves sandbox paths in URLs.
function connectionUri(kind: 'mysql' | 'sqlserver' | 'mongodb') {
	const uri = 'uri = os.environ[config["url_env"]]';
	if (kind === 'sqlserver') return uri;
	const [section, option] = kind === 'mysql' ? ['ssl', 'ssl_ca'] : ['tls', 'tlsCAFile'];
	return `${uri}
ca_path = config["${section}"].get("ca_path")
if ca_path:
    ca = path.with_name(f"{path.stem}-ca.pem")
    if ca.is_file():
        from urllib.parse import parse_qsl, urlencode
        base, _, query = uri.partition("?")
        params = dict(parse_qsl(query))
        params["${option}"] = str(ca)
        uri = base + "?" + urlencode(params)
    elif not Path(ca_path).is_file():
        raise FileNotFoundError("Set a valid CA path or upload a CA bundle in the integration.")`;
}

// SQLAlchemy can leave percent escapes in the database path. Use the original name.
function sqlEngine(kind: 'mysql' | 'sqlserver') {
	// PyMySQL encodes str passwords as Latin-1. Supply the original UTF-8 bytes.
	const engine =
		kind === 'mysql'
			? `password = os.environ[config["password_env"]].encode("utf-8")
return create_engine(url, connect_args={"password": password})`
			: 'return create_engine(url)';
	return {
		name: `create_${kind}_engine`,
		imports: 'from sqlalchemy import create_engine, make_url',
		body: `${connectionUri(kind)}
url = make_url(uri).set(database=config["database"])
${engine}`,
		result: 'engine',
	};
}

const recipes = {
	mysql: sqlEngine('mysql'),
	sqlserver: sqlEngine('sqlserver'),
	mongodb: {
		name: 'connect_mongodb',
		imports: 'from pymongo import MongoClient',
		body: `${connectionUri('mongodb')}
return MongoClient(uri, connect=False)`,
		result: 'client',
	},
	redshift: {
		name: 'connect_redshift',
		imports: 'import redshift_connector',
		body: `return redshift_connector.connect(
    host=config["host"],
    port=config["port"],
    database=config["database"],
    user=config["user"],
    password=os.environ[config["password_env"]],
    ssl=True,
    sslmode=config["ssl_mode"],
)`,
		result: 'connection',
	},
	snowflake: {
		name: 'connect_snowflake',
		imports: 'import snowflake.connector',
		body: `options = {
    key: config[key]
    for key in ("account", "user", "warehouse", "database", "schema", "role")
    if key in config
}
method = config["authenticator"]
if method == "password":
    options["password"] = os.environ[config["password_env"]]
elif method == "key_pair":
    options["private_key_file"] = str(path.with_name(Path(config["private_key_path"]).name))
    if "private_key_passphrase_env" in config:
        options["private_key_file_pwd"] = os.environ[config["private_key_passphrase_env"]]
elif method == "oauth":
    options["authenticator"] = "oauth"
    options["token"] = os.environ[config["token_env"]]
else:
    raise ValueError("Unsupported Snowflake authentication method")
return snowflake.connector.connect(**options)`,
		result: 'connection',
	},
};

export function hasDatabaseRecipe(kind: string): kind is keyof typeof recipes {
	return Object.hasOwn(recipes, kind);
}

export function databaseRecipe(
	kind: Pick<IntegrationKind, 'kind' | 'requirements'>,
	instanceName: string,
	resolvedRequirements?: string[],
) {
	if (!hasDatabaseRecipe(kind.kind)) return;
	const recipe = recipes[kind.kind];
	// The SQL Server kind lists mutually exclusive drivers. Never install the union.
	const requirements = kind.kind === 'sqlserver' ? (resolvedRequirements ?? []) : kind.requirements;
	const suffix = instanceName.replaceAll(/[^A-Za-z0-9_]/g, '_');
	const exportName = `${recipe.name}_${suffix}`;
	const usage = `${recipe.result}_${suffix} = ${exportName}()`;
	const descriptor = JSON.stringify(`${instanceName}.json`);
	return {
		description: `Run the example in a separate cell when you’re ready to connect. Opening the notebook runs no queries.${
			requirements.some((pkg) => pkg.startsWith('pyodbc'))
				? ' For pyodbc, the sandbox image also needs an ODBC driver manager (such as unixODBC) and the configured SQL Server driver.'
				: ''
		}`,
		requirements,
		exportName,
		snippet: [
			`# In another cell: ${usage}`,
			`def ${exportName}():`,
			'    import json',
			'    import os',
			'    from pathlib import Path',
			`    ${recipe.imports}`,
			'',
			'    root = os.environ.get("MARIMOHUB_INTEGRATIONS_DIR")',
			`    path = Path(root or ".") / "${kind.kind}" / ${descriptor}`,
			'    if not root or not path.is_file():',
			'        raise RuntimeError("Enable this integration and restart the sandbox.")',
			'    config = json.loads(path.read_text())',
			...recipe.body.split('\n').map((line) => `    ${line}`),
		].join('\n'),
	};
}
