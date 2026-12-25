# OneTake

A small Windows recorder for one take at a time. Type an optional cue, press Record, and the WAV is saved in your folder. While you talk, OneTake shows your words as you say them. When the take is saved, a second, more accurate pass is written beside it as text with word timings.

Everything runs on your computer. OneTake makes no network requests, except to download its speech models when you agree to it.

## Download

OneTake runs on Windows 10 or 11, 64-bit, and needs a graphics driver with Vulkan; current NVIDIA, AMD and Intel drivers have it. Download `OneTake-win-x64.zip` from the [latest release](https://github.com/devin-thomas/onetake/releases/latest), unzip it anywhere you like, and open `OneTake.exe`.

OneTake is not code-signed yet, so Windows shows "Windows protected your PC" the first time you open it. Click **More info**, then **Run anyway**.

On first launch, confirm the folder for your takes, then press **Record** or Ctrl+R.

## Speech models

Live words and the second pass use two speech models, about 1.4 GB together. OneTake offers to download them from Hugging Face the first time it needs them, and checks each file's SHA-256 before using it. Without them, OneTake records exactly the same, without words.

| Model | Used for | Source | License |
| --- | --- | --- | --- |
| Nemotron 3.5 ASR Streaming 0.6B, Q8_0 | words while you record | [handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf](https://huggingface.co/handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf), converted from [NVIDIA's model](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b) | [OpenMDW-1.1](https://openmdw.ai/license/1-1/) |
| Parakeet TDT 0.6B v3, Q8_0 | the second pass after a take | [handy-computer/parakeet-tdt-0.6b-v3-gguf](https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf), converted from [NVIDIA's model](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |

Both run on the GPU through Vulkan.

## Settings and launch flags

Settings live in `%APPDATA%\OneTake\config.yaml`. Takes are 24-bit PCM WAV at the input's own sample rate. Interrupted takes stay beside the others as `.partial.wav`.

Launch flags, for a shortcut or the Run box:

```powershell
OneTake.exe --cue "Read the second paragraph" --seconds 30 --record
OneTake.exe --background   # start hidden and ready; the next launch shows the window at once
OneTake.exe --exit         # end an app started with --background
```

## Command line

The recorder is also a command line that needs no window. It sits in the app at `resources\bin\win32-x64\onetake-cli.exe` and uses the app's settings file:

```powershell
onetake-cli record                 # Enter stops
onetake-cli record --seconds 5.25  # a timed take; Enter stops early and fills the rest with silence
onetake-cli inputs
onetake-cli config get
onetake-cli config set output_directory=D:\Takes
onetake-cli transcribe -- FILE     # the second pass on any take
onetake-cli models                 # whether the speech models are installed
onetake-cli models download        # download and check them
onetake-cli --help
```

## Build from source

You need the Rust toolchain (`rust-toolchain.toml` selects the version), the Visual Studio C++ build tools with the Windows SDK, the [Vulkan SDK](https://vulkan.lunarg.com/sdk/home#windows) with `VULKAN_SDK` set, Node 24 and pnpm 11.

```powershell
cargo test --locked
cargo build --release --locked --bin onetake-cli
cd desktop
pnpm install --frozen-lockfile
pnpm electron:install
pnpm typecheck
pnpm test
node scripts/stage.ts tool win32-x64 ..\target\release\onetake-cli.exe
pnpm icon
pnpm package:win
```

The app is then in `desktop\out\OneTake-win32-x64\`. The app talks to the recorder through the contract in [desktop/docs/TOOL-CONTRACT.md](desktop/docs/TOOL-CONTRACT.md), and the page talks to the app through [desktop/docs/BRIDGE.md](desktop/docs/BRIDGE.md).

## Contributing

Issues and pull requests are welcome. Each release here is one commit exported from the private repository where OneTake is developed, so an accepted pull request is applied there and arrives in the next release commit, credited in its notes.

## License

MIT, see [LICENSE](LICENSE). Third-party notices ship inside the app (About, then Third-party notices) and in [desktop/third-party/THIRD-PARTY-NOTICES.txt](desktop/third-party/THIRD-PARTY-NOTICES.txt).

`site/brands/` holds other companies' product marks, used only to name the agents on the download page. They are not covered by the MIT licence: each stays under the terms of the company that owns it, as [site/brands/credits.txt](site/brands/credits.txt) records.
