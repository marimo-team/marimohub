"""Start the standalone editor with lazy server imports and the image's notebook venv."""

import os
import runpy
import secrets
import sys
from tempfile import NamedTemporaryFile


def main():
    os.umask(0o077)
    with NamedTemporaryFile(mode="w", dir="/tmp", delete=False) as token:
        token.write("mhub_kernel_" + secrets.token_urlsafe(32))
    os.replace(token.name, "/tmp/.marimohub-kernel-token")

    os.environ.setdefault("MARIMO_VENV_PATH", os.environ["VIRTUAL_ENV"])
    sys.set_lazy_imports("all")
    runpy.run_module("marimo", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
