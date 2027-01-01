"""Assemble audited native inputs. Run from the repository root with Python 3.11+."""
import hashlib
import json
import shutil
import tomllib
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

src = Path(".audit/rc4-sources")
out = Path("release/rc5-redistribution")
out.mkdir(parents=True, exist_ok=True)
rust = Path.home() / ".rustup/toolchains/1.99.0-x86_64-pc-windows-msvc/share/doc/rust"


def read(name):
    return json.loads((src / name).read_bytes())


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def encode(data):
    return json.dumps(data, indent=2, sort_keys=True).encode()


vips = read("vips.json")
crates = read("crates.json")
sharp = read("sharp-inputs.json")
liq = vips["libimagequant"]
liq["commit"] = "4e82d9492db228a7a2057c442f7a6eb40508a0eb"
liq["url"] = "https://github.com/lovell/libimagequant/tree/" + liq["commit"]
locks = ["canvas-build/Cargo.lock", "librsvg-2.61.2/Cargo.lock"]
expected = {}
for lock in locks:
    for p in tomllib.loads((src / lock).read_text("utf8"))["package"]:
        if p.get("source"):
            expected[f"{p['name']}-{p['version']}.crate"] = p["checksum"]
if expected != {k: v["sha256"] for k, v in crates.items()} or len(vips) != 28:
    raise ValueError("Incomplete source inventory")

assets = {a["name"]: {"url": a["browser_download_url"], "sha256": a["digest"].removeprefix("sha256:")}
          for a in read("skia-rel.json")["assets"] if a["name"].endswith("-win32-x64-msvc.lib")}
if len(assets) != 10:
    raise ValueError("Missing Skia library")
for name, item in assets.items():
    if digest(src / "canvas-build" / (name.split("-")[0] + ".lib")) != item["sha256"]:
        raise ValueError(name)

notices = out / "native-notices.txt"
with notices.open("w", encoding="utf8", newline="\n") as f:
    print("This software is based in part on the work of the Independent JPEG Group.", file=f)
    print("MIT supplements from Cargo metadata (includes non-Windows and development dependencies)", file=f)
    print("block, objc_id, objc-foundation: Copyright (c) Steven Sheldon", file=f)
    print("plotters, plotters-backend, plotters-svg: Copyright (c) Hao Hou", file=f)
    print("Permission is hereby granted" + (src / "notices/other-Canvas.txt").read_text("utf8").split("Permission is hereby granted", 1)[1].split("---")[0], file=f)
    for folder in ("notices", "skia-licenses"):
        for path in sorted((src / folder).glob("*.txt")):
            print("\n====", path.stem, "====\n", path.read_text("utf8"), file=f)

version = json.loads(Path("package.json").read_bytes())["version"]
archive = out / f"Raven-{version}-native-sources.zip"
for path in (rust / "COPYRIGHT-library.html", Path("docs/native-build.html")):
    shutil.copyfile(path, out / path.name)
with ZipFile(archive, "w") as z:
    sums = {}
    # Keep the manifest stable when an input file's timestamp changes.
    def write(name, data, compressed=False):
        entry = ZipInfo(name)
        entry.create_system = 0
        if compressed:
            entry.compress_type = ZIP_DEFLATED
        z.writestr(entry, data)

    def include(name, checksum=None):
        path = src / name
        sums[name] = digest(path)
        if checksum and sums[name] != checksum:
            raise ValueError(name)
        write(name, path.read_bytes())

    for d in vips.values():
        include(d["file"], d["sha256"])
    for name, d in crates.items():
        include("crates/" + name, d["sha256"])
    for name, d in sharp.items():
        include(name, d["sha256"])
    for name in locks + ["canvas-build/build.rs", "canvas.tar.gz", "skia.tar.gz", "sharp.tar.gz",
                         "build-win64-mxe.tar.gz", "mxe.tar.gz", "skia-components.json",
                         "sharp-inputs.json", "crates.json", "notice-index.json"]:
        include(name)
    write("vips.json", encode(vips))
    write("skia-libraries.json", encode(assets))
    write("checksums.json", encode(sums))
    write(notices.name, notices.read_bytes(), True)
    write("native-build.html", Path("docs/native-build.html").read_bytes())
    for path in [rust / "COPYRIGHT-library.html", *sorted((rust / "licenses").glob("*.txt"))]:
        write("rust/" + path.relative_to(rust).as_posix(), path.read_bytes(), True)
with ZipFile(archive) as z:
    bad = z.testzip()
    if bad:
        raise ValueError(bad)
print(len(vips), len(crates), len(assets), digest(archive))
