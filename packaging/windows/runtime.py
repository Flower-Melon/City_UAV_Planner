"""Build a relocatable Windows runtime from the selected Python environment."""
import sys, shutil, os, re
from pathlib import Path
from importlib import metadata
from packaging.requirements import Requirement

root = Path(sys.prefix)
target = Path(sys.argv[1])
site = root / "Lib/site-packages"
deps = {}
def add(req):
    if req.marker and not req.marker.evaluate({"extra": ""}):
        return
    key = req.name.lower().replace("_","-")
    if key in deps:
        return
    if key == "msgpack" and not (site / "msgpack-1.2.3.dist-info").exists():
        # This Conda env supplies the pure-Python msgpack module via msgpack-python.
        return
    dist = metadata.distribution(key)
    deps[key] = dist
    for nested in dist.requires or ():
        add(Requirement(nested))

for line in Path("requirements.txt").read_text().splitlines():
    if line and not line.startswith("#"):
        add(Requirement(line))
for extra in ("packaging","setuptools","tzdata"):
    try: add(Requirement(extra))
    except metadata.PackageNotFoundError: pass
print(sorted(deps), flush=True)
files = set()
for name, dist in deps.items():
    for rec in dist.files or ():
        if ".." not in rec.parts and not rec.name.startswith(("direct_url.", ".env")):
            files.add(site / rec)
for pkg in ("msgpack", "msgpackrpc", "cv2"):
    files.update((site/pkg).rglob("*"))
for folder in ("Lib", "DLLs", "Library/bin"):
    for d, dirs, fs in os.walk(root/folder):
        dirs[:]=[n for n in dirs if n not in ("site-packages","test","__pycache__","idlelib","ensurepip")]
        for f in fs:
            if folder!="Library/bin" or f.endswith(".dll"):
                files.add(Path(d)/f)
files.update(root.glob("*.dll"))
files.update([root/"python.exe",root/"LICENSE_PYTHON.txt"])
for src in sorted(files):
    rel=src.relative_to(root)
    if "__pycache__" in rel.parts or src.suffix.lower() in (".pyc",".pdb",".lib",".obj",".whl") or not src.is_file():
        continue
    if any(x in rel.parts for x in ("tests","test")) or rel.as_posix().startswith("Lib/site-packages/torch/include/"):
        continue
    dest=target/rel
    dest.parent.mkdir(parents=True,exist_ok=True)
    shutil.copyfile(src,dest)
(target/"packages.txt").write_text("".join(f"{name}=={dist.version}\n" for name,dist in sorted(deps.items())))
# The legacy RPC client uses the removed encoding= API. Keep its codec private.
def codecs(target, modern_site):
    site = target / "Lib/site-packages"
    old = site / "msgpack"
    if "0, 5, 6" not in (old / "_version.py").read_text():
        return
    legacy = old.rename(site / "_airsim_msgpack")
    for file in legacy.glob("*.py"):
        file.write_bytes(file.read_bytes().replace(b"from msgpack", b"from _airsim_msgpack"))
    rpc = site / "msgpackrpc/transport/tcp.py"
    rpc.write_bytes(rpc.read_bytes().replace(b"import msgpack\n", b"import _airsim_msgpack as msgpack\n"))
    for name in ("msgpack", "msgpack-1.0.3.dist-info"):
        shutil.copytree(modern_site/name, site/name, ignore=shutil.ignore_patterns("__pycache__", "*.pyd","direct_url.json"))
    with (target/"packages.txt").open("a") as f:
        f.write("msgpack==1.0.3\n")
codecs(target, Path(sys.argv[2]))
