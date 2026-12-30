"""Assemble Windows setup payloads from tested simulation previews."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED
import sys, os, shutil, subprocess, hashlib, re, tempfile, contextlib
BASE=Path(__file__).resolve().parents[1]
ROOT=BASE.parent
WORK=BASE/"work/release1"
STAGE=WORK/"payload"
DIST=BASE/"dist/UAV_Planner_Setup"
DIST.mkdir(parents=True,exist_ok=True)

@contextlib.contextmanager
def prepared(name, entries):
    entries=list(entries)
    if not entries:
        raise ValueError(f"{name}: empty payload")
    for src, rel in entries:
        if src.is_symlink() or not src.is_file() or any(x in rel.parts for x in (".env","Saved","output")):
            raise ValueError(f"Invalid input: {src}")
    with tempfile.NamedTemporaryFile(dir=DIST,delete=False) as f:
        temp=Path(f.name)
    try:
        with ZipFile(temp,"w",compression=ZIP_DEFLATED,compresslevel=2) as z:
            for src,rel in entries:
                z.write(src,rel,compress_type=ZIP_STORED if src.suffix==".pak" else ZIP_DEFLATED)
        with ZipFile(temp) as z:
            if len(z.infolist())!=len(entries) or z.testzip() is not None:
                raise ValueError(f"{name}: archive verification failed")
        yield temp
    finally:
        temp.unlink(missing_ok=True)

def archive(name, entries):
    with prepared(name,entries) as temp:
        temp.replace(DIST/(name+".zip"))

def scenes():
    with contextlib.ExitStack() as stack:
        staged={}
        for name,default in [("City","D:/workspace/C"),("Forest","D:/workspace/UAVPreview01")]:
            folder=BASE/"dist"/(name+"Preview")
            native=Path(os.environ.get("UAV_"+name.upper()+"_BUILD",default))/"Binaries/Win64"
            files=[p for p in folder.rglob("*") if p.is_file() and
                   (p.parent!=folder or p.name=="settings.json") and "Saved" not in p.parts]
            if folder/"settings.json" not in files or not any(p.suffix==".pak" for p in files):
                raise ValueError(f"Incomplete scene: {folder}")
            binaries=[p for p in files if p.suffix==".exe" and p.parent.name=="Win64"]
            if not binaries:
                raise ValueError(f"No Win64 executable in {folder}")
            entries=[(native/p.name if p in binaries else p,Path("sim")/name/p.relative_to(folder)) for p in files]
            staged[name]=stack.enter_context(prepared(name,entries))
        for name,temp in staged.items():
            temp.replace(DIST/(name+".zip"))

def app():
    appdir=STAGE/"app"
    raw=subprocess.check_output(["git","ls-files","-z","--","City","Forest","Shared"],cwd=ROOT)
    for item in raw.decode().split("\0")[:-1]:
        src=ROOT/item
        dest=appdir/item
        if "output" in dest.parts or dest.name.startswith(".env"): raise ValueError(item)
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(src,dest)
    for name,web,args in [("City","Web","request,response"),("Forest","web","req,res")]:
        file=appdir/name/web/"index.html"
        html=file.read_text(encoding="utf8")
        html=re.sub(r'<option value="ollama">.*?</option>',"",html)
        html=html.replace("</body>",'<script src="/shared/js/desktop.js"></script></body>')
        assert "desktop.js" in html
        file.write_text(html,encoding="utf8")
        server=appdir/name/"server/index.cjs"
        code=server.read_text(encoding="utf8")
        hook="if (url.pathname.startsWith('/desktop/')) return global.desktopApi("+args+",url);\n"
        assert "const pathname =" in code
        server.write_text(code.replace("const pathname =",hook+"    const pathname =",1),encoding="utf8")
    shutil.copyfile(BASE/"windows/desktop.js",appdir/"Shared/js/desktop.js")
    shutil.copyfile(BASE/"windows/service.cjs",appdir/"service.cjs")
    shutil.copyfile(shutil.which("node"),STAGE/"node.exe")
    from adapt import adapt
    adapt(appdir)
    files=[appdir/x for x in raw.decode().split("\0")[:-1]]+[appdir/x for x in ("service.cjs","Shared/js/desktop.js","City/UAV/runtime/planner_runtime.py","Forest/uav/planner_runtime.py")]+[STAGE/"node.exe", STAGE/"UAV_Planner.exe"]
    archive("Planner",((p,p.relative_to(STAGE)) for p in files))

def runtime():
    archive("Python",((p,p.relative_to(STAGE)) for p in (STAGE/"python").rglob("*") if p.is_file()))

def manifest():
    names=set()
    with (WORK/"payloads.txt").open("w",encoding="utf8") as out:
        for part in ["Planner","Python","Forest","City"]:
            path=DIST/(part+".zip")
            with path.open("rb") as f:
                h=hashlib.file_digest(f,"sha256").hexdigest()
            with ZipFile(path) as z:
                for info in z.infolist():
                    key=info.filename.lower()
                    if key in names or ".." in Path(key).parts or key.startswith("/"): raise ValueError(key)
                    names.add(key)
                print(part,h,sum(i.file_size for i in z.infolist()),file=out)
    print(len(names),max(map(len,names)),max(names,key=len))
    (WORK/"files.txt").write_text("\n".join(sorted(names)),encoding="utf8")
if __name__=="__main__":
    for task in sys.argv[1:]:
        {"scenes":scenes,"app":app,"runtime":runtime,"manifest":manifest}[task]()


