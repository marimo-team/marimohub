# Maintained sandbox image

The manifest tags `latest`, `py3.14-marimo<version>`, and `sha-<commit>` support
`linux/amd64` and `linux/arm64`, as do their `-vscode`, `-opencode`, and `-tools` variants.
The workflow builds each architecture as a single-architecture source tag,
`sha-<commit>[-variant]-<arch>` (for example `sha-<commit>-vscode-arm64`), and creates the
manifest tags from them. GHCR has no retention policy for source tags, so they accumulate with every publish.

For the Docker build command and optional targets, see [Build the maintained image](../../docs/sandbox-image.md#build-the-maintained-image).

To build and test the image from the repository root, run

```sh
examples/sandbox-image/acceptance-test.sh marimo-sandbox:local images/marimo-sandbox
```

CI checks the OpenCode server with `check-opencode.sh` (health deadline: `OPENCODE_HEALTH_DEADLINE`, default 60 s).
Test it with `python3 images/marimo-sandbox/test-opencode-check.py`; it needs `bash`, `curl`, and `jq`.

For a standalone image without bridge preinstallation, use
[`examples/sandbox-image`](../../examples/sandbox-image/README.md). That Dockerfile
needs no named context. Hub installs the bridge at launch.

See the [sandbox image guide](../../docs/sandbox-image.md) for the runtime contract.
