"""Builds the engine files smash-boot.js needs.

    py pack.py

Downloads the published browser build of the Smash 64 PC port
(github.com/Kasisondr/ssb-webport, a fixed version) and wraps it in .js files,
because Khan Academy only lets a page load scripts. No ROM is involved.
"""
import argparse, base64, json, pathlib, sys, urllib.request, zlib
from concurrent.futures import ThreadPoolExecutor

COMMIT = "46265e7e4624c1c65bd648e8647106095a8cd434"
ROOT = f"https://raw.githubusercontent.com/Kasisondr/ssb-webport/{COMMIT}/BattleShip/web-dist/"
OUT = pathlib.Path(__file__).resolve().parent

ap = argparse.ArgumentParser()
ap.add_argument("--src", help="use a local web-dist folder instead of downloading")
args = ap.parse_args()


def get(path):
    if args.src:
        return (pathlib.Path(args.src) / path).read_bytes()
    for attempt in range(3):
        try:
            with urllib.request.urlopen(ROOT + path, timeout=120) as r:
                return r.read()
        except OSError as e:
            if attempt == 2:
                sys.exit(f"Could not download {path}: {e}")


def z64(data):
    return base64.b64encode(zlib.compress(data, 9)).decode()


def tree(files):
    return z64(json.dumps({k: base64.b64encode(v).decode() for k, v in files.items()}).encode())


def write(name, text):
    (OUT / name).write_text(text, encoding="utf-8", newline="\n")
    print(f"  {name:18} {len(text) / 1e6:5.2f} MB")


def swap(text, old, new):
    if old not in text:
        sys.exit(f"The port changed: {old!r} not found")
    return text.replace(old, new)


print("Getting the port's browser build...")
recipe = json.loads(get("torch/recipe.json"))["files"]
manifest = [f["path"] for f in json.loads(get("manifest.json"))["files"]]
if any(p.endswith("BattleShip.o2r") for p in manifest):
    sys.exit("This build contains game assets; refusing to package it.")
with ThreadPoolExecutor(8) as pool:
    recipe_files = dict(zip(recipe, pool.map(lambda p: get("torch/" + p), recipe)))
    extra_files = dict(zip(manifest, pool.map(lambda p: get("files" + p), manifest)))
version = extra_files["/BattleShip.o2r.recipe"].decode().strip()

print("Writing:")
write("smash-version.js", f'window.SMASH_VERSION = "{version}";\n')
write("smash-engine.js", get("BattleShip.js").decode("utf-8"))
write("smash-wasm.js", f'window.SMASH_WASM_Z = "{z64(get("BattleShip.wasm"))}";\n')
write("smash-files.js", f'window.SMASH_FILES = "{tree(extra_files)}";\n')

# torch.js is an ES module; make it a plain function a classic script can hold.
torch = get("torch/torch.js").decode("utf-8")
torch = swap(torch, "import.meta.url", '""')
torch = swap(torch, "export default createTorchModule;", "")
write("smash-torch.js",
      "(function () {\n" + torch + "\nwindow.SMASH_TORCH = { create: createTorchModule,\n"
      f'  version: "{version}",\n  wasm: "{z64(get("torch/torch.wasm"))}",\n  recipe: "{tree(recipe_files)}" }};\n}})();\n')
print("Done. Upload smash-boot.js and the five files above to your GitHub repo.")
