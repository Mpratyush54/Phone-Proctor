"""Build the standalone candidate app on its target operating system."""
import argparse
import json
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from pathlib import PurePosixPath, PureWindowsPath
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


def validate_deployment(api, gateway, development, cert_dir, platform):
    """Reject unusable deployment settings before creating any build output."""
    endpoints = [urlsplit(api), urlsplit(gateway)]
    for url, schemes in zip(endpoints, ({"http", "https"}, {"ws", "wss"})):
        if url.scheme not in schemes or not url.hostname or any(character.isspace() for character in url.hostname):
            raise ValueError("Use an HTTP(S) API origin and a WS(S) /agent gateway.")
        # Accessing .port validates malformed and out-of-range ports in urlsplit.
        url.port
    if development and any(url.hostname not in {"localhost", "127.0.0.1", "::1"} for url in endpoints):
        raise ValueError("Development installers are loopback only.")
    certificate_path = PureWindowsPath(cert_dir) if platform == "win32" and cert_dir else PurePosixPath(cert_dir or "")
    if not development and (not cert_dir or not certificate_path.is_absolute() or endpoints[0].scheme != "https"
                            or endpoints[1].scheme != "wss" or endpoints[0].hostname != endpoints[1].hostname):
        raise ValueError("Production requires an HTTPS origin, its WSS gateway and an absolute managed certificate directory.")
    if endpoints[0].path not in {"", "/"} or endpoints[1].path != "/agent" or any(
            url.username or url.password or url.query or url.fragment for url in endpoints):
        raise ValueError("Use an origin and the /agent gateway without credentials or parameters.")


def validate_macos_entitlements(path):
    """Check essential hardened-runtime permissions without widening the approved file."""
    try:
        with path.open("rb") as stream:
            entitlements = plistlib.load(stream)
    except (OSError, ValueError, plistlib.InvalidFileException) as error:
        raise ValueError("The macOS entitlements file must be a readable, valid property-list dictionary.") from error
    if not isinstance(entitlements, dict):
        raise ValueError("The macOS entitlements file must contain a property-list dictionary.")
    if entitlements.get("com.apple.security.device.camera") is not True:
        raise ValueError("Signed camera builds require com.apple.security.device.camera=true in the approved entitlements.")
    if entitlements.get("com.apple.security.get-task-allow") is True:
        raise ValueError("Distribution entitlements must not enable com.apple.security.get-task-allow.")
    return entitlements


# LiveKit's Python SDK is a thin client over a native library (livekit_ffi) that it loads from
# the package directory through importlib.resources, plus generated protobuf modules. PyInstaller
# finds neither by itself: the library is a package resource, not an imported extension.
LIVEKIT_PACKAGING = [
    "--hidden-import", "livekit.rtc",
    "--collect-submodules", "livekit",
    "--collect-binaries", "livekit",
    "--collect-data", "livekit",
    "--collect-submodules", "google.protobuf",
]


def livekit_native_library():
    """Path of the installed SDK's native library; the build refuses to ship without it."""
    import importlib.util
    spec = importlib.util.find_spec("livekit.rtc")
    if spec is None or not spec.submodule_search_locations:
        raise FileNotFoundError("Install requirements-desktop.txt: the livekit SDK is missing.")
    names = {"win32": "livekit_ffi.dll", "darwin": "liblivekit_ffi.dylib"}
    library = Path(list(spec.submodule_search_locations)[0]) / "resources" / names.get(sys.platform, "liblivekit_ffi.so")
    if not library.is_file():
        raise FileNotFoundError(f"The livekit SDK's native library is missing: {library}")
    return library


def packaging_options():
    """Extra PyInstaller options for the desktop app's native parts (LiveKit media)."""
    livekit_native_library()
    return list(LIVEKIT_PACKAGING)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", required=True)
    parser.add_argument("--gateway", required=True)
    parser.add_argument("--cert-dir")
    parser.add_argument("--development", action="store_true")
    parser.add_argument("--out", type=Path, default=ROOT / "artifacts" / "desktop")
    parser.add_argument("--codesign-identity", help="macOS Developer ID identity; Windows signing is a separate release step")
    parser.add_argument("--osx-entitlements", type=Path, help="approved entitlements for a signed macOS build")
    parser.add_argument("--inno", type=Path, help="ISCC.exe to create a Windows setup installer")
    parser.add_argument("--app-version", help="release version X.Y.Z[-pre] stamped into the installer (default 0.1.0)")
    args = parser.parse_args()
    if args.app_version and not re.fullmatch(r"\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", args.app_version):
        parser.error("--app-version must look like X.Y.Z or X.Y.Z-pre")
    if sys.platform not in {"win32", "darwin"}:
        parser.error("Run this build on Windows or macOS for its native package format.")
    try:
        validate_deployment(args.api, args.gateway, args.development, args.cert_dir, sys.platform)
    except ValueError as error:
        parser.error(str(error))
    if sys.platform != "darwin" and (args.codesign_identity or args.osx_entitlements):
        parser.error("macOS signing arguments cannot sign Windows packages. Use the institution's Authenticode release process.")
    if sys.platform == "darwin" and args.codesign_identity and (not args.osx_entitlements or not args.osx_entitlements.is_file()):
        parser.error("Signed macOS packages require an approved entitlements file for WebEngine and camera access.")
    if sys.platform == "darwin" and args.codesign_identity:
        try:
            validate_macos_entitlements(args.osx_entitlements)
        except ValueError as error:
            parser.error(str(error))
    elif args.osx_entitlements:
        parser.error("An entitlements file requires a macOS signing identity.")
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    app_name = "Phone-Proctor-Preview" if args.development else "Phone-Proctor"
    with tempfile.TemporaryDirectory(prefix="phone-proctor-desktop-") as temporary:
        work = Path(temporary)
        config = work / "desktop-deployment.json"
        config.write_text(json.dumps({"api": args.api, "gateway": args.gateway, "development": args.development,
                                      "cert_dir": args.cert_dir}), encoding="utf-8")
        # Using an explicit root entry keeps package imports and the bundled configuration unambiguous.
        entry = work / "phone_proctor_desktop.py"
        entry.write_text("from agent.desktop_client import main, secure_environment\nsecure_environment()\nraise SystemExit(main())\n", encoding="utf-8")
        licenses = work / "third-party-licenses"
        licenses.mkdir()
        from importlib.metadata import distribution
        for package in ("PySide6", "PySide6_Addons", "PySide6_Essentials", "shiboken6", "PyInstaller", "opencv-python-headless", "requests", "websockets", "PyYAML",
                        "livekit", "protobuf", "numpy"):
            dist = distribution(package)
            for item in dist.files or []:
                if ".dist-info/licenses/" not in item.as_posix():
                    continue
                target = licenses / package / item.name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(dist.locate_file(item), target)
        options = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--windowed", "--onedir", "--noupx",
                   "--name", app_name, "--distpath", str(out), "--workpath", str(work / "build"), "--specpath", str(work),
                   "--paths", str(ROOT), "--add-data", f"{config}:.", "--add-data", f"{licenses}:third-party-licenses"]
        for legacy in ("main", "PyQt5", "sklearn", "scipy", "torch", "ultralytics", "matplotlib"):
            options += ["--exclude-module", legacy]
        try:
            options += packaging_options()
        except FileNotFoundError as error:
            parser.error(str(error))
        if sys.platform == "darwin":
            options += ["--osx-bundle-identifier", "org.phoneproctor.preview" if args.development else "org.phoneproctor.exam"]
            if args.codesign_identity:
                options += ["--codesign-identity", args.codesign_identity, "--osx-entitlements-file", str(args.osx_entitlements.resolve())]
        subprocess.run([*options, str(entry)], cwd=ROOT, check=True)

    if sys.platform == "win32" and args.inno:
        version = [f"/DAppVersion={args.app_version}"] if args.app_version else []
        subprocess.run([str(args.inno.resolve()), f"/DAppName={app_name}", f"/DSourceDir={out / app_name}", *version,
                        f"/O{out}", str(ROOT / "tools" / "phone-proctor.iss")], check=True)
    if sys.platform == "darwin":
        bundle = out / f"{app_name}.app"
        plist = bundle / "Contents" / "Info.plist"
        with plist.open("rb") as stream:
            info = plistlib.load(stream)
        info["NSCameraUsageDescription"] = "Phone-Proctor uses the camera with your consent while your exam is active."
        if args.app_version:
            # Bundle versions must be numeric: the pre-release suffix stays out.
            info["CFBundleShortVersionString"] = info["CFBundleVersion"] = args.app_version.split("-", 1)[0]
        info["NSMicrophoneUsageDescription"] = "Phone-Proctor uses the microphone only when your exam asks for it and you agree."
        with plist.open("wb") as stream:
            plistlib.dump(info, stream)
        signing = ["--options", "runtime", "--timestamp", "--entitlements", str(args.osx_entitlements.resolve())] if args.codesign_identity else ["--timestamp=none"]
        subprocess.run(["codesign", "--force", "--sign", args.codesign_identity or "-", *signing, str(bundle)], check=True)
        subprocess.run(["codesign", "--verify", "--deep", "--strict", str(bundle)], check=True)
        with tempfile.TemporaryDirectory(prefix="phone-proctor-dmg-") as folder:
            staged = Path(folder) / bundle.name
            subprocess.run(["ditto", str(bundle), str(staged)], check=True)
            Path(folder, "Applications").symlink_to("/Applications")
            subprocess.run(["hdiutil", "create", "-ov", "-volname", app_name, "-format", "UDZO", "-srcfolder", folder,
                            str(out / f"{app_name}.dmg")], check=True)


if __name__ == "__main__":
    main()
