"""Extract only the executables from the verified official Codex package."""
import base64
import hashlib
import pathlib
import platform
import shutil
import tarfile
import tempfile
import urllib.request

machine = platform.machine()
arch, SHA512 = {
    "x86_64": ("x64", "4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA=="),
    "aarch64": ("arm64", "lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg=="),
}[machine]
URL = f"https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-{arch}.tgz"
with tempfile.TemporaryFile() as tmp:
    with urllib.request.urlopen(URL, timeout=120) as response:
        shutil.copyfileobj(response, tmp)
    tmp.seek(0)
    if hashlib.file_digest(tmp, "sha512").digest() != base64.b64decode(SHA512):
        raise SystemExit("Incorrect Codex package hash")
    tmp.seek(0)
    with tarfile.open(fileobj=tmp, mode="r:gz") as archive:
        for name in ("bin/codex", "bin/codex-code-mode-host", "codex-resources/bwrap", "codex-path/rg"):
            info = archive.getmember(f"package/vendor/{machine}-unknown-linux-musl/" + name)
            if not info.isfile():
                raise SystemExit("Expected a regular executable")
            dest = pathlib.Path("/opt/codex") / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(info) as inp, dest.open("xb") as out:
                shutil.copyfileobj(inp, out)
            dest.chmod(0o755)
