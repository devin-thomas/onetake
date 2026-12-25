"""Write desktop/third-party/THIRD-PARTY-NOTICES.txt from the crates linked into onetake-cli on Windows,
the npm packages bundled into the app's page and main process (desktop/scripts/bundled-packages.ts),
and the credits of the speech models onetake-cli downloads (from `onetake-cli models --json`).

Each crate and package brings every licence file it ships, including the licences of code it vendors
(THIRD-PARTY-LICENSES files and LICENSE files in subfolders).

Run from the crate root after a dependency or model change, with desktop/node_modules installed
(pnpm install --frozen-lockfile in desktop/): python tools/third_party_notices.py
"""

import json
import os
import pathlib
import subprocess
import tempfile
from typing import Any, Final

ROOT: Final[pathlib.Path] = pathlib.Path(__file__).resolve().parent.parent
TARGET: Final[str] = "x86_64-pc-windows-msvc"
DESKTOP: Final[pathlib.Path] = ROOT / "desktop"
NOTICES: Final[pathlib.Path] = DESKTOP / "third-party" / "THIRD-PARTY-NOTICES.txt"
LICENCE_PREFIXES: Final[tuple[str, ...]] = ("LICENSE", "LICENCE", "COPYING", "NOTICE", "THIRD-PARTY", "THIRD_PARTY")
# Licence files are text (LICENSE, LICENSE-MIT, license-apache-2.0, LICENSE.md); a source file
# named license.rs or notice.js is code, not a licence.
CODE_SUFFIXES: Final[frozenset[str]] = frozenset(
    {".rs", ".c", ".cc", ".cpp", ".h", ".hpp", ".py", ".js", ".mjs", ".cjs", ".ts", ".json", ".toml", ".yml", ".yaml", ".html", ".css", ".sh"}
)
SKIPPED_FOLDERS: Final[frozenset[str]] = frozenset({"node_modules", "target", ".git"})
HEADER: Final[tuple[str, ...]] = (
    "Third-party notices",
    "",
    "OneTake bundles onetake-cli, its own recorder, built from Rust source with the crates below"
    " (statically linked). Electron's own LICENSE and LICENSES.chromium.html sit beside"
    " OneTake.exe in the app folder.",
    "",
    "The app's window and main process are built from TypeScript with the npm packages listed"
    " after the crates, bundled into its own files; the Inter font ships with the page.",
    "",
    "cpal is vendored and changed by OneTake. Two of the changes are in the Windows build: a"
    " microphone refused by Windows privacy settings is reported as a permission error, and the"
    " first captured packet after each start is tracked explicitly. vendor/cpal/NOTICE, reproduced"
    " below, lists every change, and the changed source is in OneTake's repository under"
    " vendor/cpal. Each other crate's exact source is its published version on crates.io, and"
    " each npm package's is its published version on npmjs.com.",
    "",
    "Crates in onetake-cli:",
    "",
)

# (name, version, licence expression, repository URL) for one linked crate or bundled package.
Row = tuple[str, str, str, str]


def cargo(arguments: list[str]) -> str:
    """Runs cargo in the crate root and returns its stdout."""
    completed: subprocess.CompletedProcess[str] = subprocess.run(
        ["cargo", *arguments],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return completed.stdout


def linked_crates() -> set[tuple[str, str]]:
    """The (name, version) of every crate linked into onetake-cli for the Windows target."""
    tree: str = cargo(
        [
            "tree",
            "--locked",
            "-p",
            "onetake",
            "--no-default-features",
            "--target",
            TARGET,
            "-e",
            "normal",
            "--prefix",
            "none",
        ]
    )
    linked: set[tuple[str, str]] = set()
    for line in tree.splitlines():
        parts: list[str] = line.split()
        if len(parts) >= 2 and parts[0] != "onetake":
            linked.add((parts[0], parts[1].lstrip("v")))
    return linked


def model_credits() -> list[str]:
    """The speech models' credits, as onetake-cli's own table states them."""
    with tempfile.TemporaryDirectory() as empty:
        completed: subprocess.CompletedProcess[str] = subprocess.run(
            ["cargo", "run", "--quiet", "--locked", "--bin", "onetake-cli", "--", "models", "--json"],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env={**os.environ, "ONETAKE_MODELS": empty},
        )
    models: list[dict[str, Any]] = json.loads(completed.stdout)["models"]
    lines: list[str] = [
        "",
        "Speech models. OneTake does not ship them: it downloads them when you agree to it, checks"
        " each file's SHA-256, and keeps them in %LOCALAPPDATA%\\OneTake\\models. Each is a"
        " quantized (Q8_0) GGUF conversion of an NVIDIA model, published by handy-computer; OneTake"
        " uses the files as published.",
        "",
    ]
    for model in models:
        lines += [
            f"  {model['title']}, {model['file']}",
            f"    Source: {model['source_url']}",
            f"    Converted from: {model['converted_from']}",
            f"    License: {model['license']}, {model['license_url']}",
        ]
    return lines


def licence_texts(name: str, version: str, folder: pathlib.Path) -> dict[str, str]:
    """Every licence file in a crate or package folder, its subfolders included, keyed by name,
    version and path. A file whose text repeats one already kept for the same folder is left out."""
    found: list[pathlib.Path] = []
    for directory, folders, files in os.walk(folder):
        folders[:] = [f for f in folders if f not in SKIPPED_FOLDERS]
        for file in files:
            path: pathlib.Path = pathlib.Path(directory) / file
            if file.upper().startswith(LICENCE_PREFIXES) and path.suffix.lower() not in CODE_SUFFIXES:
                found.append(path)
    texts: dict[str, str] = {}
    # Top-level files first, so a vendored copy of the crate's own licence is the one left out.
    for path in sorted(found, key=lambda p: (len(p.relative_to(folder).parts), p.relative_to(folder).as_posix())):
        text: str = path.read_text(encoding="utf-8", errors="replace").strip()
        if text not in texts.values():
            texts[f"{name} {version} ({path.relative_to(folder).as_posix()})"] = text
    return texts


def repository_url(repository: Any) -> str:
    """package.json's repository field as a plain URL."""
    url: str = (repository.get("url", "") if isinstance(repository, dict) else repository) or ""
    return url.removeprefix("git+").removesuffix(".git")


def bundled_packages() -> list[dict[str, Any]]:
    """The npm packages the app's page and main process carry, from their builds."""
    for script in (["tokens/build.ts"], ["scripts/bundled-packages.ts"]):
        completed: subprocess.CompletedProcess[str] = subprocess.run(
            ["node", *script], cwd=DESKTOP, check=True, capture_output=True, text=True, encoding="utf-8"
        )
    return json.loads(completed.stdout)


def rows_text(rows: list[Row]) -> list[str]:
    return [
        f"  {name} {version} — {licence}{('  ' + repository) if repository else ''}"
        for name, version, licence, repository in sorted(rows)
    ]


def texts_section(heading: str, texts: dict[str, str]) -> list[str]:
    lines: list[str] = ["", heading, ""]
    for name, text in sorted(texts.items()):
        lines += ["=" * 72, name, "=" * 72, text, ""]
    return lines


def notices(
    linked: set[tuple[str, str]],
    crates: list[dict[str, Any]],
    npm: list[dict[str, Any]],
    models: list[str],
) -> tuple[dict[str, int], str]:
    """The notices text, with its counts of crates, npm packages and licence files of each."""
    crate_rows: list[Row] = []
    crate_texts: dict[str, str] = {}
    for package in crates:
        if (package["name"], package["version"]) not in linked:
            continue
        crate_rows.append(
            (
                package["name"],
                package["version"],
                package.get("license") or "see licence file",
                package.get("repository") or "",
            )
        )
        folder: pathlib.Path = pathlib.Path(package["manifest_path"]).parent
        crate_texts |= licence_texts(package["name"], package["version"], folder)

    npm_rows: list[Row] = []
    npm_texts: dict[str, str] = {}
    for package in npm:
        folder = pathlib.Path(package["dir"])
        manifest: dict[str, Any] = json.loads((folder / "package.json").read_text(encoding="utf-8"))
        licence: Any = manifest.get("license") or "see licence file"
        npm_rows.append(
            (
                package["name"],
                package["version"],
                licence if isinstance(licence, str) else licence.get("type", "see licence file"),
                repository_url(manifest.get("repository")),
            )
        )
        npm_texts |= licence_texts(package["name"], package["version"], folder)
    if not all(any(key.startswith(f"{name} {version} (") for key in npm_texts) for name, version, _, _ in npm_rows):
        raise SystemExit("A bundled npm package ships no licence file; add its licence text by hand.")

    lines: list[str] = list(HEADER)
    lines += rows_text(crate_rows)
    lines += ["", "npm packages in the app's page and main process:", ""]
    lines += rows_text(npm_rows)
    lines += models
    lines += texts_section("Licence texts, as each crate ships them, with the licences of code it vendors:", crate_texts)
    lines += texts_section("Licence texts, as each npm package ships them:", npm_texts)
    counts: dict[str, int] = {
        "crates": len(crate_rows),
        "crate licence files": len(crate_texts),
        "npm packages": len(npm_rows),
        "npm licence files": len(npm_texts),
    }
    return counts, "\n".join(lines) + "\n"


def main() -> None:
    metadata: dict[str, Any] = json.loads(
        cargo(["metadata", "--locked", "--format-version", "1"])
    )
    counts, text = notices(linked_crates(), metadata["packages"], bundled_packages(), model_credits())
    # LF on every system, as the file is committed: a rerun on Windows must not rewrite every line.
    NOTICES.write_text(text, encoding="utf-8", newline="\n")
    print(", ".join(f"{count} {what}" for what, count in counts.items()), f"-> {NOTICES}")


if __name__ == "__main__":
    main()
