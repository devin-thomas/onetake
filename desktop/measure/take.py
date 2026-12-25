# /// script
# requires-python = ">=3.10"
# dependencies = ["uppercut-windows-window-capture==1.0.0"]
# ///
"""Measure the installed app during one real take: displayed frames while the meter moves,
private memory of the whole process tree all the way through, idle CPU after, and the take itself.

    uv run measure/take.py [--seconds 12] [--out measure/out/take]

No OS input is sent and the window never takes focus: the app starts with --no-activate and
the take starts through the control channel (`--record --seconds N`, a person launch flag).
It records from the system's default microphone, keeps the take in a throwaway folder and
deletes it afterwards. Displayed frames come from run.py's capture of the GPU process; they are
observed only on a display where nothing covers the window (--at places it, for example on a second display).

Why a take and not the list scroll of run.py: OneTake's only continuous motion is the level
meter and the clock during a take, so that is where frame pacing and peak memory matter.
The capture quirks in run.py's notes apply: one capture, of the GPU process, started after motion begins.
"""
from __future__ import annotations

import argparse, json, os, shutil, subprocess, sys, threading, time, wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
from run import CONFIG, frames_summary, capture_displayed_frames, tree, window_picture  # noqa: E402

INSTALLED = Path(os.environ["LOCALAPPDATA"]) / "Programs" / "OneTake"
EXE = INSTALLED / "OneTake.exe"
CLI = INSTALLED / "resources" / "bin" / "win32-x64" / "onetake-cli.exe"


def control(data: Path, *argv: str) -> str:
    args = ", ".join("'" + a.replace("'", "''") + "'" for a in argv)
    script = f"& '{ROOT / 'scripts' / 'control.ps1'}' -DataDir '{data}' -Arguments @({args}) -WaitSeconds 30"
    done = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True, timeout=120)
    return done.stdout.strip()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--seconds", type=float, default=12)
    parser.add_argument("--out", type=Path, default=HERE / "out" / "take")
    parser.add_argument("--hz", type=float, default=119.0, help="refresh rate of the display the window opens on")
    parser.add_argument("--at", help="x,y to open the window at (a saved window.json), for a display nothing covers")
    args = parser.parse_args()
    out = args.out.resolve()
    shutil.rmtree(out, ignore_errors=True)
    data, takes = out / "app-data", out / "takes"
    data.mkdir(parents=True)
    takes.mkdir()
    if args.at:
        x, y = (int(v) for v in args.at.split(","))
        (data / "window.json").write_text(json.dumps({"bounds": {"x": x, "y": y, "width": 520, "height": 680, "maximized": False}}), encoding="utf-8")
    cfg = data / "config.yaml"
    subprocess.run([str(CLI), "config", "set", f"output_directory={takes}", "--config", str(cfg), "--json"], check=True, capture_output=True)

    proc = subprocess.Popen([str(EXE), "--no-activate", f"--data-dir={data}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    result: dict = {"exe": str(EXE), "seconds": args.seconds, "hz": args.hz, "at": args.at}
    samples: list[dict] = []
    stop = threading.Event()

    def sample() -> None:
        t0 = time.time()
        while not stop.is_set():
            t = tree(proc.pid)
            if t:
                samples.append({"t": round(time.time() - t0, 2), "privateMB": t.get("privateMB"), "workingSetMB": t.get("workingSetMB"), "processes": t.get("processes")})
            time.sleep(0.3)

    try:
        reply = control(data, "--diagnostics=" + str(out / "diag-before.json"))
        result["ready"] = reply
        time.sleep(3)
        result["memoryBefore"] = tree(proc.pid)
        sampler = threading.Thread(target=sample, daemon=True)
        sampler.start()
        started = time.time()
        result["record"] = control(data, "--record", "--seconds", f"{args.seconds:g}")
        time.sleep(3)
        gpu = (tree(proc.pid).get("gpu") or [proc.pid])[0]
        pm = capture_displayed_frames(gpu, out / "frames.csv", 6)
        time.sleep(2)
        result["window"] = window_picture(proc.pid, out / "recording.png")
        pm.wait(timeout=60)
        time.sleep(max(0.0, started + args.seconds + 4 - time.time()))
        stop.set()
        sampler.join(timeout=5)
        result["memoryAfter"] = tree(proc.pid)
        cpu0 = tree(proc.pid).get("cpuSeconds") or 0
        time.sleep(10)
        result["idleCpuSeconds10s"] = round((tree(proc.pid).get("cpuSeconds") or 0) - cpu0, 2)
        result["memoryIdleAfter"] = tree(proc.pid)
    finally:
        stop.set()
        control(data, "--quit")
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()

    captures = frames_summary(out, args.hz)
    result["framesDuringTake"] = captures
    peak = max(samples, key=lambda s: s["privateMB"] or 0) if samples else None
    result["memoryDuringTake"] = {"samples": len(samples), "peak": peak, "series": samples}
    wavs = sorted(takes.glob("*.wav"))
    files = []
    for w in wavs:
        with wave.open(str(w)) as f:
            files.append({"name": w.name, "seconds": round(f.getnframes() / f.getframerate(), 3), "rate": f.getframerate(), "channels": f.getnchannels(), "bits": f.getsampwidth() * 8})
    result["takes"] = files
    budget, ceiling = CONFIG["memory"]["budgetMB"], CONFIG["memory"]["ceilingMB"]
    result["verdict"] = {
        "takeSaved": len(files) == 1 and abs(files[0]["seconds"] - args.seconds) < 0.05,
        "peakUnderCeiling": bool(peak) and peak["privateMB"] <= ceiling,
        "peakWithinBudget": bool(peak) and peak["privateMB"] <= budget,
        "framePacing": [c.get("pass") for c in captures],
        "budgetMB": budget, "ceilingMB": ceiling,
    }
    (out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    shutil.rmtree(takes, ignore_errors=True)  # the take is a probe capture of the room: never kept
    shutil.rmtree(data, ignore_errors=True)
    short = {k: v for k, v in result.items() if k != "memoryDuringTake"}
    short["memoryPeak"] = peak
    print(json.dumps(short, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
