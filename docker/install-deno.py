import hashlib
import io
import platform
import urllib.request
import zipfile
from pathlib import Path

version = "2.9.8"
sha256 = {
    "x86_64": "e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609",
    "aarch64": "d49596c20b9788cf8f5d8ddf644103d4bde56ed239753f0bdb92ba9361d51905",
}
arch = {
    "x86_64": "x86_64-unknown-linux-gnu",
    "aarch64": "aarch64-unknown-linux-gnu",
}
machine = platform.machine()
digest = sha256[machine]
url = f"https://github.com/denoland/deno/releases/download/v{version}/deno-{arch[machine]}.zip"
data = urllib.request.urlopen(url, timeout=180).read()
if hashlib.sha256(data).hexdigest() != digest:
    raise SystemExit("deno checksum mismatch")
binary = Path("/opt/djtube/deno")
binary.parent.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(io.BytesIO(data)) as archive:
    member = next(name for name in archive.namelist() if Path(name).name == "deno")
    binary.write_bytes(archive.read(member))
binary.chmod(0o755)
