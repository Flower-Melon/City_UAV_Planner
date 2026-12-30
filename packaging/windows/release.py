"""Build an independent Windows release with prebuilt scene and Python archives."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

import assemble

HERE = Path(__file__).resolve().parent
DIST = HERE.parent / "dist"
SETUP = DIST / "UAV_Planner_Setup"


def compile_exe(source, output, *flags):
    csc = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    subprocess.run([csc, "/nologo", "/target:winexe", "/optimize+", "/platform:x64",
                    "/utf8output", f"/win32icon:{HERE / 'uav_planner.ico'}", f"/out:{output}",
                    "/r:System.Windows.Forms.dll", *flags, HERE / source], check=True)


def check_inputs(inputs):
    with ZipFile(inputs / "Python.zip") as runtime:
        runtime.getinfo("python/python.exe")
    for scene, project, count, port in [
        ("City", "projectt7_UE427", 10, 41451),
        ("Forest", "PLEProceduralLandsc", 5, 41452),
    ]:
        with ZipFile(inputs / (scene + ".zip")) as archive:
            prefix = f"sim/{scene}/{project}"
            archive.getinfo(f"{prefix}/Binaries/Win64/{project}.exe")
            archive.getinfo(f"{prefix}/Content/Paks/{project}-WindowsNoEditor.pak")
            settings = json.loads(archive.read(f"sim/{scene}/settings.json"))
            if settings.get("ApiServerPort") != port or len(settings.get("Vehicles", {})) != count:
                raise ValueError(f"Incompatible {scene} settings")


def check_application():
    stage = assemble.STAGE
    with ZipFile(assemble.DIST / "Planner.zip") as archive:
        for name in archive.namelist():
            if name.endswith(".py"):
                compile(archive.read(name), name, "exec")
        for name in ["app/service.cjs", "app/Shared/js/desktop.js", "UAV_Planner.exe"]:
            if archive.read(name) != (stage / name).read_bytes():
                raise ValueError(name)
        for name in ["app/City/server/llm.cjs", "app/Forest/server/index.cjs"]:
            if b"desktopReserveReset" not in archive.read(name):
                raise ValueError(f"Missing reset guard in {name}")
    # Exercise the service in the generated app with the actual bundled Node.
    fixture = stage / "app/service.test.cjs"
    shutil.copyfile(HERE / fixture.name, fixture)
    subprocess.run([stage / "node.exe", "--test", fixture], cwd=stage, check=True)


def publish(release, output):
    if not output.exists():
        release.rename(output)
        return
    # Windows may allow renaming a running installer but block deleting it.
    installer = output / "UAV_Planner_Setup.exe"
    if installer.is_file():
        try:
            with installer.open("r+b"):
                pass
        except PermissionError as error:
            raise PermissionError("Close the existing installer and check write access before rebuilding.") from error
    # Only replace package files. Keep unrelated files in custom output directories.
    previous = Path(tempfile.mkdtemp(prefix=".previous-", dir=output.parent))
    moved = []
    try:
        for source in sorted(release.iterdir(), key=lambda p: p.suffix == ".exe"):
            target = output / source.name
            backup = previous / source.name
            if target.exists():
                if not target.is_file():
                    raise IsADirectoryError(target)
                target.rename(backup)
            moved.append((target, backup))
            source.rename(target)
    except BaseException:
        for target, backup in reversed(moved):
            if backup.exists():
                backup.replace(target)
            else:
                target.unlink(missing_ok=True)
        previous.rmdir()
        raise
    shutil.rmtree(previous)


def build(inputs, output):
    check_inputs(inputs)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".build-", dir=output.parent) as tmp:
        assemble.WORK = Path(tmp)
        assemble.STAGE = assemble.WORK / "payload"
        assemble.DIST = assemble.WORK / "release"
        assemble.STAGE.mkdir()
        assemble.DIST.mkdir()
        compile_exe("Planner.cs", assemble.STAGE / "UAV_Planner.exe", "/r:System.Security.dll")
        assemble.app()
        check_application()
        for name in ("City.zip", "Forest.zip", "Python.zip"):
            print(f"Copying {name}", flush=True)
            shutil.copyfile(inputs / name, assemble.DIST / name)
        assemble.manifest()
        compile_exe("Setup.cs", assemble.DIST / "UAV_Planner_Setup.exe",
                    "/r:System.Drawing.dll", "/r:System.IO.Compression.dll",
                    "/r:Microsoft.CSharp.dll",
                    f"/resource:{assemble.WORK / 'payloads.txt'},payloads",
                    f"/resource:{assemble.WORK / 'files.txt'},files")
        shutil.copyfile(HERE / "install.txt", assemble.DIST / "README.txt")
        publish(assemble.DIST, output)
    print(f"Release: {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inputs", type=Path, default=SETUP)
    parser.add_argument("--output", type=Path, default=SETUP)
    args = parser.parse_args()
    build(args.inputs.resolve(), args.output.resolve())
