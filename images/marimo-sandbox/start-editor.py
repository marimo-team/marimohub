"""Start the standalone editor in the token-generating process."""

import os
import runpy
import secrets
from tempfile import NamedTemporaryFile


def main() -> None:
    os.umask(0o077)
    with NamedTemporaryFile(mode="w", dir="/tmp", delete=False) as token:
        token.write("mhub_kernel_" + secrets.token_urlsafe(32))
    os.replace(token.name, "/tmp/.marimohub-kernel-token")

    runpy.run_module("marimo", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
