#!/usr/bin/env bash
#
# Acceptance tests for a marimohub sandbox image (the per-kernel container set as
# MARIMOHUB_COMPUTE_IMAGE). Builds the image at CONTEXT and asserts the contract
# from docs/sandbox-image.md: the right tools are present, a marimo kernel starts
# and serves on 2718 via the real launch flow, the warm uv cache makes startup a
# cache hit, `--convert` opens non-marimo files, and a bare `docker run` works.
#
# The launch flow mirrors the active strategy in
# packages/core/src/services/runtime/marimoLaunch.ts (`uv-sync-edit`): checked
# `uv sync`, followed by `uv run --no-sync marimo --quiet edit`.
#
# Usage:  acceptance-test.sh [IMAGE_TAG] [CONTEXT_DIR]
#   IMAGE_TAG    tag to build/test          (default: marimo-sandbox:acceptance)
#   CONTEXT_DIR  Dockerfile build context   (default: this script's dir)
# Env:  SKIP_BUILD=1  test an already-built tag instead of rebuilding.
#
# Requires: docker, curl. Exits non-zero on the first failed assertion.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGE="${1:-marimo-sandbox:acceptance}"
CONTEXT="${2:-$HERE}"
KERNEL_TOKEN="mhub_kernel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
WRONG_KERNEL_TOKEN="mhub_kernel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
KERNEL_TOKEN_FILE="/tmp/.marimohub-kernel-token"

# --- tiny test harness -------------------------------------------------------
PASS=0
fail() {
	echo "  ✗ FAIL: $*" >&2
	exit 1
}
ok() {
	echo "  ✓ $*"
	PASS=$((PASS + 1))
}

# Track containers so we always clean up, even on failure.
CONTAINERS=()
cleanup() {
	for c in "${CONTAINERS[@]:-}"; do
		[ -n "$c" ] && docker rm -f "$c" >/dev/null 2>&1 || true
	done
}
trap cleanup EXIT

run_detached() { # echoes container id; $@ = args after image
	local cid
	cid="$(docker run -d "$@")"
	CONTAINERS+=("$cid")
	echo "$cid"
}

# Poll the kernel's published port (mirrors the provisioner's waitForPort). With
# a token, probe the authenticated connection endpoint directly. Without one,
# follow the root redirect and require a final 200. Allow 90s for startup.
wait_http_200() { # $1 = host port; $2 = optional bearer token
	local port="$1" token="${2:-}" code deadline=$((SECONDS + 90))
	while [ "$SECONDS" -lt "$deadline" ]; do
		if [ -n "$token" ]; then
			code="$(curl --connect-timeout 2 --max-time 5 -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "http://127.0.0.1:${port}/api/status/connections" 2>/dev/null || true)"
		else
			code="$(curl --connect-timeout 2 --max-time 5 -sSL -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/" 2>/dev/null || true)"
		fi
		[ "$code" = "200" ] && return 0
		sleep 1
	done
	return 1
}

read_kernel_token() { # $1 = container id
	local cid="$1" token
	for _ in $(seq 1 30); do
		token="$(docker exec "$cid" sh -lc "cat '$KERNEL_TOKEN_FILE'" 2>/dev/null || true)"
		if [ -n "$token" ]; then
			echo "$token"
			return 0
		fi
		sleep 1
	done
	return 1
}

# Lay out /workspace the way the provisioner does: a marimo notebook
# (deps NOT inline — marimohub stores them in pyproject.toml) plus a pyproject
# that declares them.
provision_notebook() { # $1 = container id
	# `-i` keeps stdin open so the heredoc reaches `cat` inside the container;
	# without it docker exec discards stdin and writes an empty file.
	docker exec -i "$1" sh -lc 'cd /workspace && cat > notebook.py' <<'PY'
import marimo

app = marimo.App()


@app.cell
def _():
    import polars as pl

    pl.DataFrame({"a": [1, 2, 3]})
    return


if __name__ == "__main__":
    app.run()
PY
	# Only the user's libraries — marimo is pre-installed in the image's env.
	docker exec -i "$1" sh -lc 'cd /workspace && cat > pyproject.toml' <<'TOML'
[project]
name = "nb"
version = "0.1.0"
requires-python = ">=3.13"
dependencies = ["polars", "narwhals"]
TOML
}

provision_python312_notebook() { # $1 = container id; $2 = image marimo version
	local marimo_version="$2"
	docker exec -i "$1" sh -lc 'cd /workspace && cat > notebook.py' <<PY
# /// script
# requires-python = "==3.12.*"
# dependencies = ["click", "marimo!=${marimo_version}"]
# ///

import marimo
PY
	docker exec -i "$1" sh -lc 'cd /workspace && cat > pyproject.toml' <<'TOML'
[project]
name = "python-312-notebook"
version = "0.1.0"
requires-python = "==3.12.*"
dependencies = ["requests"]
TOML
}

# Start marimo via the active `uv-sync-edit` launch flow (mirrors marimoLaunch.ts),
# detached, logging to /tmp/m.log.
launch_kernel() { # $1 = container id
	docker exec "$1" sh -lc "printf '%s' '$KERNEL_TOKEN' > '$KERNEL_TOKEN_FILE'"
	docker exec "$1" sh -lc '
		cd /workspace
		[ ! -s pyproject.toml ] || uv sync --inexact --no-install-package marimo --no-compile-bytecode
	'
	docker exec -d "$1" sh -lc '
		cd /workspace
		uv run --no-sync marimo --quiet edit notebook.py \
			--convert --headless --token --token-password-file /tmp/.marimohub-kernel-token \
			--host 0.0.0.0 --port 2718 >/tmp/m.log 2>&1
	'
}

# --- build -------------------------------------------------------------------
if [ "${SKIP_BUILD:-0}" != "1" ]; then
	echo "==> Building $IMAGE from $CONTEXT"
	# Required by images/marimo-sandbox; unused by the standalone example.
	docker build --build-context "sandbox_agent=$HERE/../../packages/compute-fargate/agent" --build-context "notebook_bridge=$HERE/../../packages/notebook-bridge" -t "$IMAGE" "$CONTEXT"
fi

# --- 1. contract: tools + writable non-root workdir --------------------------
echo "==> 1. Image contract"
docker run --rm "$IMAGE" sh -lc '
	set -e
	command -v uv >/dev/null   || { echo "uv missing"; exit 1; }
	command -v git >/dev/null  || { echo "git missing"; exit 1; }
	command -v base64 >/dev/null || { echo "base64 missing"; exit 1; }
	test -w /workspace || { echo "/workspace not writable"; exit 1; }
	[ "$(id -u)" != "0" ] || { echo "running as root"; exit 1; }
' || fail "image contract not satisfied (uv/git/coreutils/writable non-root workdir)"
ok "uv + git + coreutils present; /workspace writable; non-root"

# --- 2. pre-installed env: marimo + base libs ready with no install ----------
echo "==> 2. Pre-installed env (fast startup)"
# marimo + base libs must already be importable from the env (not just cached), so
# the base case starts with no build.
docker run --rm "$IMAGE" sh -lc 'cd /workspace && uv run --no-sync python -c "import marimo, polars, narwhals"' \
	|| fail "image does not pre-install marimo + base libraries into the project env"
ok "marimo + base libs pre-installed (importable, no build → fast base-case startup)"
cid="$(run_detached "$IMAGE" sleep infinity)"
provision_notebook "$cid"
# The launch setup step (`uv sync --inexact`) must add the notebook's deps without
# removing the pre-installed base, and download little — the base is already there.
docker exec "$cid" sh -lc 'cd /workspace && uv sync --inexact >/tmp/sync.log 2>&1' \
	|| { docker exec "$cid" sh -lc 'tail -10 /tmp/sync.log'; fail "uv sync --inexact failed"; }
docker exec "$cid" sh -lc 'cd /workspace && uv run --no-sync python -c "import marimo, polars"' \
	|| fail "marimo or base lib missing after uv sync --inexact (base was removed?)"
dl="$(docker exec "$cid" sh -lc 'grep -ic "Downloading" /tmp/sync.log || true')"
[ "${dl:-99}" -le 5 ] || fail "uv sync --inexact downloaded $dl wheels (expected ≤5; base is pre-installed)"
ok "uv sync --inexact keeps the base and adds notebook deps (downloaded $dl)"
docker rm -f "$cid" >/dev/null 2>&1

# --- 2b. marimo is pinned to the image's baked version -----------------------
echo "==> 2b. Pinned marimo (no auto-upgrade)"
mv="$(docker run --rm "$IMAGE" sh -lc 'printf %s "$MARIMO_VERSION"')"
[ -n "$mv" ] || fail "image does not set MARIMO_VERSION — marimo is not pinned"
got="$(docker run --rm "$IMAGE" sh -lc 'cd /workspace && uv run --no-sync python -c "import marimo; print(marimo.__version__)" 2>/dev/null | tail -1')"
[ "$got" = "$mv" ] || fail "pre-installed marimo is ${got:-none}, expected pinned $mv"
ok "marimo pinned to $mv (pre-installed; launch never upgrades it)"

# --- 2c. a different requires-python replaces the warm env; marimo is image-owned -
# Mirrors the active setup steps in marimoLaunch.ts (`uv sync
# --no-install-package marimo`, then script pins with `--prune marimo`): the
# image must let uv replace the whole environment (writable env parent), and
# marimo is never reinstalled into the replaced env — the launch flow keeps it
# image-owned, so neither the sync nor the notebook's own `marimo!=` pin may
# put a different marimo there.
echo "==> 2c. Python-version replacement (marimo stays image-owned)"
cid="$(run_detached "$IMAGE" sleep infinity)"
provision_python312_notebook "$cid" "$mv"
docker exec "$cid" sh -lc '
	set -e
	cd /workspace
	uv sync --inexact --no-install-package marimo --no-compile-bytecode
	[ -d "$UV_PROJECT_ENVIRONMENT" ] || uv venv "$UV_PROJECT_ENVIRONMENT"
	uv export --script notebook.py --format requirements-txt --no-hashes --prune marimo \
		-o "$UV_PROJECT_ENVIRONMENT/marimohub-script-requirements.txt"
	uv pip install --python "$UV_PROJECT_ENVIRONMENT" \
		-r "$UV_PROJECT_ENVIRONMENT/marimohub-script-requirements.txt"
	uv run --no-sync python -c \
		"import click,requests,sys; assert sys.version_info[:2] == (3,12)"
	! uv run --no-sync python -c "import marimo" 2>/dev/null
' || fail "requires-python constraint: env not replaced, script pins failed, or marimo leaked into the replaced env"
ok "uv replaces the env for requires-python ==3.12.*; marimo stays image-owned (never reinstalled)"
docker rm -f "$cid" >/dev/null 2>&1

# --- 3. provisioner flow: kernel serves HTTP 200 on 2718 ---------------------
echo "==> 3. Kernel serves via the uv-sync-edit launch flow"
cid="$(run_detached -p 127.0.0.1:2718:2718 "$IMAGE" sleep infinity)"
provision_notebook "$cid"
launch_kernel "$cid"
wait_http_200 2718 "$KERNEL_TOKEN" || { docker exec "$cid" sh -lc 'tail -20 /tmp/m.log' || true; fail "kernel did not serve authenticated HTTP 200 on 2718"; }
unauth_code="$(curl --connect-timeout 2 --max-time 5 -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:2718/api/status/connections" 2>/dev/null || true)"
[ "$unauth_code" = "401" ] || fail "kernel accepted an unauthenticated status request (HTTP $unauth_code)"
wrong_auth_code="$(curl --connect-timeout 2 --max-time 5 -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $WRONG_KERNEL_TOKEN" "http://127.0.0.1:2718/api/status/connections" 2>/dev/null || true)"
[ "$wrong_auth_code" = "401" ] || fail "kernel accepted an incorrect bearer token (HTTP $wrong_auth_code)"
auth_code="$(curl --connect-timeout 2 --max-time 5 -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $KERNEL_TOKEN" "http://127.0.0.1:2718/api/status/connections" 2>/dev/null || true)"
[ "$auth_code" = "200" ] || fail "kernel rejected its configured token (HTTP $auth_code)"
ok "marimo kernel rejects missing and incorrect credentials and accepts its configured token"
docker rm -f "$cid" >/dev/null 2>&1

# --- 4. --convert rescues a non-marimo python file (no pyproject) ------------
echo "==> 4. --convert opens a non-marimo file"
cid="$(run_detached -p 127.0.0.1:2719:2718 "$IMAGE" sleep infinity)"
docker exec "$cid" sh -lc 'cd /workspace && printf "import marimo\n" > notebook.py'
launch_kernel "$cid"
wait_http_200 2719 "$KERNEL_TOKEN" || { docker exec "$cid" sh -lc 'tail -20 /tmp/m.log' || true; fail "--convert did not open the non-marimo file"; }
ok "--convert serves a plain Python file with no pyproject (HTTP 200)"
docker rm -f "$cid" >/dev/null 2>&1

# --- 5. bare `docker run` (default CMD) serves -------------------------------
echo "==> 5. Default CMD (bare docker run)"
cid="$(run_detached -p 127.0.0.1:2720:2718 "$IMAGE")"
default_token="$(read_kernel_token "$cid" || true)"
[[ "$default_token" =~ ^mhub_kernel_[A-Za-z0-9_-]{43}$ ]] || fail "default CMD did not create a valid kernel token"
[ "$(docker exec "$cid" stat -c %a "$KERNEL_TOKEN_FILE")" = 600 ] || fail "kernel token file must be private"
wait_http_200 2720 "$default_token" || { docker logs "$cid" 2>&1 | tail -20 || true; fail "default CMD did not serve authenticated HTTP 200"; }
! docker logs "$cid" 2>&1 | grep -q 'access_token=' || fail "default CMD exposed its kernel token in container logs"
ok "bare 'docker run' starts an authenticated kernel without logging its token"
docker rm -f "$cid" >/dev/null 2>&1

echo
echo "All $PASS acceptance checks passed ✅ ($IMAGE)"
