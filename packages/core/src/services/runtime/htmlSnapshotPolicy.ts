import { shellQuote } from './shell';

export const HTML_SNAPSHOT_POLICY_DIR = '/tmp/marimohub-html-snapshot-policy';
const name = 'marimohub_html_snapshot_policy';
const metadata = `${HTML_SNAPSHOT_POLICY_DIR}/${name}-1.dist-info`;

// marimo's editor can change auto_download during a session. Enforce the policy
// at the automatic export endpoint before marimo schedules its background write.
export const htmlSnapshotPolicyFiles = [
	{
		path: `${HTML_SNAPSHOT_POLICY_DIR}/__main__.py`,
		content: `import os
import sys

env = os.environ
if env.get("_MARIMO_APP_OVERLOAD_AUTO_DOWNLOAD") == "[html]":
    del env["_MARIMO_APP_OVERLOAD_AUTO_DOWNLOAD"]

name = "${name}"
allow = "MARIMO_SERVER_ASGI_MIDDLEWARE_ALLOWLIST"
deny = "MARIMO_SERVER_ASGI_MIDDLEWARE_DENYLIST"
if allow in env:
    env[allow] += "," + name
if deny in env:
    env[deny] = ",".join(item for item in env[deny].split(",") if item.strip().lower() != name)

directory = os.path.dirname(__file__)
env["PYTHONPATH"] = os.pathsep.join(filter(None, [directory, env.get("PYTHONPATH")]))
os.execv("/bin/sh", ["sh", "-c", sys.argv[1]])
`,
	},
	{
		path: `${HTML_SNAPSHOT_POLICY_DIR}/${name}.py`,
		content: `from starlette.middleware import Middleware
from starlette.responses import Response


class DisableHtmlSnapshots:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] == "http" and scope["method"] == "POST"
                and scope["path"].rstrip("/").endswith("/api/export/auto_export/html")):
            await Response(status_code=304)(scope, receive, send)
            return
        await self.app(scope, receive, send)


middleware = Middleware(DisableHtmlSnapshots)
`,
	},
	{
		path: `${metadata}/entry_points.txt`,
		content: `[marimo.server.asgi.middleware]\n${name} = ${name}:middleware\n`,
	},
	{
		path: `${metadata}/METADATA`,
		content: `Metadata-Version: 2.1\nName: ${name}\nVersion: 1\n`,
	},
];

export function disableHtmlAutoExport(directory: string, command: string): string {
	return `python3 -I ${shellQuote(directory)} ${shellQuote(command)}`;
}
