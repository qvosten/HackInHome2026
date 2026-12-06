#!/usr/bin/env python3
"""Build the standalone HTML from the same Go and web sources as the server."""

import base64
import gzip
import os
from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
OFFLINE = ROOT / "offline"
WEB = ROOT / "web"


def read(path):
    return path.read_text(encoding="utf-8")


def replace_once(text, source, replacement):
    if text.count(source) != 1:
        raise ValueError(f"Expected one occurrence of {source!r}")
    return text.replace(source, replacement, 1)


def script(source):
    return "<script>\n" + source + "\n</script>"


def build():
    goroot = Path(subprocess.check_output(["go", "env", "GOROOT"], text=True).strip())
    runtime = goroot / "lib" / "wasm" / "wasm_exec.js"
    if not runtime.is_file():
        runtime = goroot / "misc" / "wasm" / "wasm_exec.js"

    html = read(WEB / "index.html")
    html = replace_once(
        html, '<link rel="stylesheet" href="/styles.css">',
        "<style>\n" + read(WEB / "styles.css") + "</style>",
    )
    html = replace_once(html, '  <script src="/app.js" defer></script>\n', "")
    modules = ["analytics", "demand", "demand-fit", "advisor", "advisor-view"]
    for name in modules:
        html = replace_once(html, f'  <script src="/{name}.js" defer></script>\n', "")

    app = read(WEB / "app.js")
    start = app.index("async function api(")
    end = app.index("async function run(", start)
    app = app[:start] + app[end:]

    destination = ROOT / "material-reserve-offline.html"
    with tempfile.TemporaryDirectory(prefix=".offline-build-", dir=ROOT) as folder:
        wasm = Path(folder) / "reserve.wasm"
        subprocess.run(
            ["go", "build", "-trimpath", "-o", str(wasm), "."],
            cwd=ROOT, env=dict(os.environ, GOOS="js", GOARCH="wasm"), check=True,
        )
        packed = base64.b64encode(gzip.compress(wasm.read_bytes(), mtime=0)).decode("ascii")
        adapter = 'const reservePayload = "' + packed + '";\n' + read(OFFLINE / "adapter.js")
        html = replace_once(html, "</body>", "\n".join([
            "<!--\n" + read(goroot / "LICENSE") + "-->",
            script(read(runtime)),
            script(adapter),
            *(script(read(WEB / (name + ".js"))) for name in modules),
            script(app + read(OFFLINE / "download.js")),
            "</body>",
        ]))
        draft = Path(folder) / destination.name
        draft.write_text(html, encoding="utf-8")
        draft.replace(destination)
    print(destination)


if __name__ == "__main__":
    build()
