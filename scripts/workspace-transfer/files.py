"""Generate once. Reopening compute only reads the restored files."""

import hashlib
import pathlib
import sys

action, workspace, count, size, seed = sys.argv[1:]
count, size = int(count), int(size)
folder = pathlib.Path(workspace) / "public" / "files"

if action == "generate":
    folder.mkdir(parents=True)
    for i in range(count):
        with (folder / f"b{i:05}.bin").open("xb") as output:
            for k in range(0, size, 1048576):
                block = hashlib.shake_256(f"{seed}/{i}/{k}".encode())
                output.write(block.digest(min(1048576, size - k)))
elif action == "change":
    (folder / "b00000.bin").write_bytes(b"a" * size)
    (folder / "b00001.bin").unlink()
    (folder / "b00002.bin").rename(folder / "renamed.bin")
    (folder / "new.bin").write_bytes(b"b" * size)
elif action != "verify":
    raise ValueError("Unexpected action")

manifest = hashlib.sha256()
files = sorted(folder.iterdir())
if len(files) != count or folder.is_symlink() or folder.parent.is_symlink():
    raise ValueError("Unexpected directory")
for path in files:
    if path.is_symlink() or not path.is_file() or path.stat().st_size != size:
        raise ValueError("Unexpected file")
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while block := source.read(1048576):
            digest.update(block)
    manifest.update(f"{path.name}:{size}:{digest.hexdigest()}\n".encode())
print(manifest.hexdigest())
