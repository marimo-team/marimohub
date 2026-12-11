# syntax=docker/dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e

# All targets require --build-context notebook_bridge=packages/notebook-bridge
# from the repository root. See README.md for the complete build command.

# Held at 3.13: pyiceberg (in the acceptance image) has no cp314 wheel yet, so
# 3.14 forces a source build that needs a compiler absent from -slim.
FROM python:3.13-slim@sha256:2d44738ebf4ce5f63b9d9ea871e9c7cfdc0426f7b0c97cac915fd88ded1d86bb AS base

ARG MARIMO_VERSION=0.26.1
ENV MARIMO_VERSION=${MARIMO_VERSION}

COPY --from=ghcr.io/astral-sh/uv:0.12.1@sha256:cf4eedcaa81655197f625739489effcbe71b61ceb1506f332c3facae5deceded /uv /uvx /usr/local/bin/

# CI passes the ISO week so the shared layer cache cannot pin unversioned apt
# packages and `uv add` resolutions indefinitely. A new value rebuilds every
# layer from here on, including the stages derived from base.
ARG CACHE_EPOCH

# BuildKit only misses the cache at an ARG's first use, so the value must appear in this command.
RUN echo "cache epoch: ${CACHE_EPOCH:-unset}" \
 && apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates locales \
 && sed -i 's/^# *en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen \
 && locale-gen \
 && rm -rf /var/lib/apt/lists/*

ENV LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8 \
    LANGUAGE=en_US:en \
    UV_PROJECT_ENVIRONMENT=/opt/marimohub/venv \
    UV_CACHE_DIR=/opt/marimohub/uv-cache \
    MARIMO_SKIP_UPDATE_CHECK=1 \
    _MARIMO_APP_OVERLOAD_AUTO_DOWNLOAD=[html]

RUN useradd -m appuser \
 && mkdir -p /workspace \
 && chown -R appuser:appuser /workspace

# Retaining uv's cache makes overlapping per-notebook dependency installs cache hits.
RUN cd /tmp \
 && uv init --bare --no-readme base \
 && cd base \
 && uv add --compile-bytecode \
      "marimo[recommended]==${MARIMO_VERSION}" \
      polars \
      narwhals \
      numpy \
      pandas \
      pyarrow \
      duckdb \
      altair \
      matplotlib \
      plotly \
      anywidget \
      moutils \
      connectorx \
      pyiceberg \
      sqlalchemy \
      boto3 \
      obstore \
      fsspec \
      s3fs \
      gcsfs \
      python-dotenv \
      pydantic \
      scikit-learn \
      scipy \
      requests \
      httpx \
      openpyxl \
      sqlglot \
 && rm -rf /tmp/base \
 && chown -R appuser:appuser /opt/marimohub

# uv compiles installed packages, but not the interpreter's standard library.
RUN python3 -m compileall -j 0 -q /usr/local/lib/python3.13 || true

COPY --from=notebook_bridge src/runtime.generated.ts /tmp/notebook-bridge.ts
COPY --chmod=755 marimohub /usr/local/bin/marimohub
COPY install-bridge.py /tmp/install-bridge.py
RUN python3 /tmp/install-bridge.py /tmp/notebook-bridge.ts \
 && rm /tmp/install-bridge.py /tmp/notebook-bridge.ts \
 && chown -R appuser:appuser /opt/marimohub/venv/lib/python*/site-packages/marimohub*

ENV VIRTUAL_ENV=/opt/marimohub/venv \
    PATH=/opt/marimohub/venv/bin:$PATH

# The hub's compute adapters exec commands via a login shell (`sh -lc`), and
# /etc/profile resets PATH — dropping the venv set by ENV above. profile.d runs
# after that reset, so login shells keep python3/pyarrow/pyiceberg resolvable
# (data previews depend on it).
RUN echo 'export PATH=$VIRTUAL_ENV/bin:$PATH' > /etc/profile.d/venv-path.sh

COPY duckdb-extensions.sh /etc/profile.d/duckdb-extensions.sh
COPY --chown=appuser:appuser bake_duckdb.py /tmp/bake_duckdb.py

USER appuser
ENV HOME=/home/appuser
# Direct callers also need the links when they skip the login shell.
RUN python /tmp/bake_duckdb.py \
 && . /etc/profile.d/duckdb-extensions.sh \
 && rm /tmp/bake_duckdb.py

COPY --chown=appuser:appuser marimo-pair /home/appuser/.agents/skills/marimo-pair
RUN mkdir -p "$HOME/.claude/skills" \
 && ln -s ../../.agents/skills/marimo-pair "$HOME/.claude/skills/marimo-pair" \
 && marimo pair --help >/dev/null

WORKDIR /workspace

CMD ["sh", "-lc", "umask 077; python3 -c \"import secrets; print('mhub_kernel_' + secrets.token_urlsafe(32))\" > /tmp/.marimohub-kernel-token; exec marimo --quiet edit notebook.py --convert --headless --token --token-password-file /tmp/.marimohub-kernel-token --host 0.0.0.0 --port 2718"]

# Opt-in standalone editor. The notebook kernel still uses the base image's venv.
FROM base AS fast-start

RUN export UV_PYTHON_INSTALL_DIR=/opt/marimohub/python \
 && uv --no-cache python install 3.15.2 \
 && uv venv --python 3.15.2 /opt/marimohub/server \
 && uv --no-cache pip install --python /opt/marimohub/server "marimo==${MARIMO_VERSION}" \
 && server_package=/opt/marimohub/server/lib/python3.15/site-packages/marimo \
 && rm -r "$server_package/_static" \
 && ln -s "$VIRTUAL_ENV/lib/python3.13/site-packages/marimo/_static" "$server_package/_static" \
 && /opt/marimohub/server/bin/python -m compileall -q -j 4 /opt/marimohub/server/lib/python3.15 \
 && /opt/marimohub/server/bin/python -c 'import compileall, sysconfig; assert compileall.compile_dir(sysconfig.get_path("stdlib"), quiet=2, workers=4)'

COPY start-editor.py /opt/marimohub/start-editor.py
CMD ["/opt/marimohub/server/bin/python", "/opt/marimohub/start-editor.py", "--quiet", "edit", "notebook.py", "--convert", "--headless", "--token", "--token-password-file", "/tmp/.marimohub-kernel-token", "--host", "0.0.0.0", "--port", "2718"]

FROM base AS vscode

USER root
ARG CODE_SERVER_VERSION=4.133.0
ARG CODE_SERVER_AMD64_SHA256=a4e0f8f8c76e7de8e7424289f74e507af4c97bfe104c3e8ee272b8cc7b46c6f1
ARG CODE_SERVER_ARM64_SHA256=d999d8b0256e5537f3b62e6c09f624220026e19107a04a876c0cef62d1c71147
ARG TARGETARCH
RUN case "${TARGETARCH:-amd64}" in \
      amd64) arch=amd64; checksum="${CODE_SERVER_AMD64_SHA256}" ;; \
      arm64) arch=arm64; checksum="${CODE_SERVER_ARM64_SHA256}" ;; \
      *) exit 1 ;; \
    esac \
 && archive=/tmp/code-server.tar.gz \
 && curl -fsSL -o "${archive}" "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-${arch}.tar.gz" \
 && printf '%s  %s\n' "${checksum}" "${archive}" | sha256sum -c - \
 && tar -xzf "${archive}" -C /opt \
 && rm "${archive}" \
 && ln -s "/opt/code-server-${CODE_SERVER_VERSION}-linux-${arch}/bin/code-server" /usr/local/bin/code-server \
 && mkdir -p /opt/marimohub/vscode-extensions \
 && chown -R appuser:appuser /opt/marimohub/vscode-extensions

USER appuser
RUN code-server --extensions-dir /opt/marimohub/vscode-extensions --install-extension marimo-team.vscode-marimo@0.17.2 \
 && code-server --extensions-dir /opt/marimohub/vscode-extensions --install-extension detachhead.basedpyright@1.39.10 \
 && code-server --extensions-dir /opt/marimohub/vscode-extensions --install-extension charliermarsh.ruff@2026.74.0 \
 && code-server --extensions-dir /opt/marimohub/vscode-extensions --install-extension tamasfe.even-better-toml@0.21.2

FROM base AS opencode

USER root
ARG OPENCODE_VERSION=1.18.17
ARG OPENCODE_AMD64_SHA256=3f14a4c61c7f6b0d3b6d933d1d212e64e19683eba6fa453ad98e46303afe144a
ARG OPENCODE_ARM64_SHA256=7531c1a110546aaf04b465d98a3bf54018e1740f769077c2526fec6add5fc230
ARG TARGETARCH
# Keep jq: agents use it, and so does the CI skill health check in publish-sandbox-image.yml.
RUN case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64; checksum="${OPENCODE_AMD64_SHA256}" ;; \
      arm64) arch=arm64; checksum="${OPENCODE_ARM64_SHA256}" ;; \
      *) exit 1 ;; \
    esac \
 && archive=/tmp/opencode.tar.gz \
 && curl -fsSL -o "${archive}" "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${arch}.tar.gz" \
 && printf '%s  %s\n' "${checksum}" "${archive}" | sha256sum -c - \
 && tar -xzf "${archive}" -C /usr/local/bin opencode \
 && rm "${archive}" \
 && apt-get update \
 && apt-get install -y --no-install-recommends jq ripgrep \
 && rm -rf /var/lib/apt/lists/*

USER appuser

FROM vscode AS tools

USER root
COPY --from=opencode /usr/local/bin/opencode /usr/local/bin/opencode
RUN apt-get update \
 && apt-get install -y --no-install-recommends jq ripgrep \
 && rm -rf /var/lib/apt/lists/*

USER appuser

FROM base AS release
