from contextlib import contextmanager
import os
from pathlib import Path
import sys
import tempfile


@contextmanager
def socket_path(path):
    path = Path(path)
    if sys.platform != 'linux':
        # macOS limits sun_path to 104 bytes and has no /proc. Reach a longer path
        # through a short private symlink to its directory.
        if len(os.fsencode(str(path))) < 100:
            yield str(path)
            return
        link = Path(tempfile.mkdtemp(prefix='mh', dir='/tmp'))
        try:
            os.symlink(path.parent, link / 'd')
            yield str(link / 'd' / path.name)
        finally:
            (link / 'd').unlink(missing_ok=True)
            link.rmdir()
        return
    # Resolve through an open directory to stay below sun_path's byte limit,
    # without changing cwd or moving sockets outside their private directory.
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        yield f'/proc/self/fd/{descriptor}/{path.name}'
    finally:
        os.close(descriptor)
