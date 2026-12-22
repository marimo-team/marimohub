---
description: Install the mohub CLI, sign in, and run common commands.
---

# Command-line interface

Use `mohub` to manage marimohub projects, notebooks, sessions, and integrations.

## Install

Download the wheel for your platform from
[GitHub Releases](https://github.com/marimo-team/marimohub/releases). Install the
wheel with `uv`:

```bash
uv tool install ./marimohub_cli-*.whl
mohub --version
```

To try the wheel without an installation, run:

```bash
uv tool run --from ./marimohub_cli-*.whl mohub --version
```

If you do not use `uv`, download the standalone archive. Extract it and put
`mohub` (`mohub.exe` on Windows) on your `PATH`.

### GitHub Actions

Use [setup-marimohub-cli](https://github.com/marimo-team/setup-marimohub-cli)
to install `mohub`, then run CLI commands in subsequent steps:

```yaml
- uses: marimo-team/setup-marimohub-cli@15f7152034cdf6728c02be77d39526360ce60ec2 # v1.0.1
  with:
    version: latest
```

The example installs `latest`. For production, pin `version` to a specific release.
For publishing, choose [server-side sync or a checkout upload](./syncing.md#choose-a-ci-workflow).
The separate [PR preview action](./notebook-previews.md#automatic-pr-previews)
does not need this installer.

## Sign in

Create a profile for your server:

```bash
mohub profile set default --base-url https://hub.example.com
```

Run `mohub login`:

```bash
mohub login
```

The CLI opens the selected Hub in your browser. Review the account, token
lifetime, actions, and projects. The default lifetime is 30 days. This release
requests a full grant, but you can narrow it on the approval page. Then select
**Authorize CLI**.

The CLI exchanges the one-time approval code and stores the token in the
operating system credential store.

The CLI token does not carry your IdP groups, so
[IdP group](./auth.md#idp-groups) project access does not apply to it. External
OIDC access tokens carry the groups selected by the membership settings when
[group membership](./auth.md#group-membership) is configured.

If the browser does not open automatically, the CLI prints the loopback approval
URL. Open this URL on the same machine as the CLI.

For a remote or headless environment, use device login:

```bash
mohub login --device-code
```

The CLI prints a URL and an eight-letter code. It waits for approval for up to
ten minutes. Open the URL on any device and sign in.

WARNING: If the browser and terminal show different codes, do not approve the
request. An attacker can use a code that they send to you to access your account.

`--no-browser` is an alias for `--device-code`. Both login flows use PKCE and a
one-time approval code. The approved grant cannot exceed the CLI request. The
Hub never puts the personal access token in a browser URL.

You can also create the default profile and sign in in one command:

```bash
mohub --base-url https://hub.example.com login
```

Browser login requires an origin URL without a path prefix. Path-prefixed Hub
deployments can use the non-interactive token flow below.
Non-loopback server URLs must use HTTPS. Local loopback URLs can use HTTP.

For non-interactive automation, create an API token in the Hub and send it
through standard input:

```bash
printf '%s' "$MARIMOHUB_TOKEN" | mohub login --token-stdin
```

Make sure that the connection works:

```bash
mohub status
mohub me
```

`mohub` stores the server URL in its profile file. It stores the token in the
operating system credential store. On Linux systems without a Secret Service,
it uses a user-only credentials file instead.

## Use the CLI

```bash
mohub projects list --all
mohub projects list --all --tag-namespace research/vision
mohub notebooks list --pid <PROJECT_ID> --all
mohub notebooks create --pid <PROJECT_ID> --title analysis \
	--code 'import marimo as mo' --description 'Analysis notebook'
mohub sessions list --pid <PROJECT_ID> --all
```

Use `--help` to see commands and options:

```bash
mohub --help
mohub notebooks --help
mohub projects --help
```

The default output is JSON. Select another output format with `--output`:

```bash
mohub projects list --all --output table
mohub projects list --all --output csv
mohub projects list --all --output jsonl
```

Use `json`, `jsonl`, `raw`, or `csv` in scripts. These formats do not contain
terminal colors. Progress and update notices use standard error.

`mohub integrations inventory list --all` follows every page of the
[connection inventory](./integrations.md#connection-inventory). If any page
reports partial coverage, the CLI warns once on standard error in every output
format. Use `--project-id <PROJECT_ID>` to scan one project directly.

The CLI skips its daily release check when standard error is not a terminal, including in CI. Use
`--no-update-check` or `MARIMOHUB_NO_UPDATE_CHECK=true` to disable it explicitly.

## Generate deployment credentials

Generate a service-account credential without a login or a running hub:

```bash
mohub service-account generate \
  --account ci-deploy --key initial --output-dir ./ci-credentials
```

The command writes server configuration (`accounts.json`) and a client secret (`token`) to a new private directory.
It prints no secrets. Use `--config` to retain existing accounts and keys during rotation.
See [Service accounts](./service-accounts.md) for configuration, permissions, and rotation.

## Deploy notebooks from configuration

`mohub notebooks deploy` updates existing local-source notebooks from repository files. Before it
writes, the command compares each notebook, skips unchanged entries, and captures ETags to reject
concurrent updates.

For one `.py` file in the configuration directory, `marimohub.toml` needs two fields:

```toml
project_id = "proj-7h2k9qm4xz7rp3w8"
notebook_id = "nb-7h2k9qm4xz7rp3w8"
```

Alternatively, put these fields under `[tool.marimohub]` in `pyproject.toml`:

```toml
[tool.marimohub]
project_id = "proj-7h2k9qm4xz7rp3w8"
notebook_id = "nb-7h2k9qm4xz7rp3w8"
```

`path` and `readme_path` are relative to the configuration file. Without `path`, a single-notebook
configuration uses the only immediate `.py` file. Zero or multiple matches produce an error.

For multiple notebooks in `marimohub.toml`, use named tables:

```toml
project_id = "proj-7h2k9qm4xz7rp3w8"

[notebooks.revenue]
notebook_id = "nb-7h2k9qm4xz7rp3w8"
path = "notebooks/revenue.py"
base_image = "image-a:v1"
app_base_image = "image-b:v1"

[notebooks.inventory]
notebook_id = "nb-8h2k9qm4xz7rp3w8"
path = "notebooks/inventory.py"
```

In `pyproject.toml`, nest these tables under `[tool.marimohub]`. For example, use
`[tool.marimohub.notebooks.revenue]` instead of `[notebooks.revenue]`.

Each named table requires `path`. Omitted fields keep their remote values.
Optional metadata includes `title`, `description`, `tags`, and `readme_path`.
For `base_image`, `app_base_image`, and `compute_profile`, use a name to set the override
or `false` to clear it. For `app_base_image`, `"default"` also clears the override.
Titles and override names must be nonempty.

Preview or deploy notebooks:

```bash
mohub notebooks deploy --dry-run
mohub notebooks deploy
mohub notebooks deploy --notebook revenue
mohub notebooks deploy --notebook revenue --notebook inventory
```

Use `--message` to set the immutable version message for code changes. Otherwise, the message is
`Deploy <path>`.

The CLI resolves configuration in this order:

1. `--config PATH`.
2. `MARIMOHUB_CONFIG`.
3. The nearest ancestor with `marimohub.toml` or a `[tool.marimohub]` section.

At the same directory level, `marimohub.toml` takes precedence over `pyproject.toml`.

The command prints one aggregate result. Each entry includes its action and changed field names.
Actions are `planned`, `updated`, or `unchanged`. Output excludes notebook and readme text.

The configuration cannot contain server URLs or credentials. Each declaration must identify an
existing local-source notebook. This command does not create or delete notebooks, upload
dependencies, or update git-backed sources. For git-backed workspaces, use the
[source sync workflow](./syncing.md).

In CI, set the Hub URL and token through the environment. Replace `<CLI_VERSION>` with a CLI version
that contains this command.

```yaml
- uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
- uses: marimo-team/setup-marimohub-cli@15f7152034cdf6728c02be77d39526360ce60ec2 # v1.0.1
  with:
    version: '<CLI_VERSION>'
- name: Deploy notebooks
  env:
    MARIMOHUB_URL: ${{ vars.MARIMOHUB_URL }}
    MARIMOHUB_TOKEN: ${{ secrets.MARIMOHUB_TOKEN }}
  run: mohub notebooks deploy
```

## Push a checkout

`mohub notebooks push` uploads a checkout folder to a push-mode Git notebook with
`MARIMOHUB_SYNC_TOKEN`. For options, manifests, and CI examples, see
[Push with the CLI](./syncing.md#push-with-the-cli).

Push skips files with these names, in any letter case:

- `.env` and `.env.*`
- `.netrc` and `*.pem`
- `id_rsa`, `id_dsa`, `id_ecdsa`, and `id_ed25519`
- `gha-creds-*.json`

The command prints each skipped file to stderr. The JSON output lists them in
`skipped_credential_files`, also with `--dry-run`. To upload them, pass
`--include-credential-files`. Exclude other secrets with `.marimohubignore` rules.

With `--include-git`, push reads these Git configuration files and the files that they include:

- `.git/config` and `.git/config.worktree`
- The `config` and `config.worktree` of each submodule under `.git/modules`

Push refuses the upload if one of these files:

- Sets an `http.*.extraheader` or `credential.*` key.
- Has a URL with a password, or an HTTP(S) URL with a user name, in a key or a value.
  This includes remote URLs and `url.*.insteadOf` rules.
- Includes a file inside `.git`.

Push does not inspect other files in `.git`.

## Profiles

Use profiles to connect to more than one marimohub deployment:

```bash
mohub profile list
mohub profile set work --base-url https://work.example.com
mohub profile use work
```

Use `--profile <NAME>` to select a profile for one command.

## Shell completions

Generate a completion file for Bash, Elvish, Fish, Nushell, PowerShell, or Zsh:

```bash
mohub completions zsh > ~/.zfunc/_mohub
```

Standalone release archives also contain completion files and man pages.

## Upgrade

Standalone shell and PowerShell installations include `mohub-update`. Homebrew,
npm, and other package-manager installations use their package manager.

## Log out

Remove the token from your local credential store:

```bash
mohub logout
```

This command does not revoke the token. Revoke an exposed token from **API tokens**
in the web app.

For more information about token expiry and access, see [API tokens](./api-tokens.md).
