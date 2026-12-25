# Tool contract: onetake-cli 1.0

The interface between `onetake-cli.exe`, the Rust recorder core bundled inside the app, and the app's adapter (`electron/tool/`). It is one of the app's two seams (the other is `src/bridge.ts` with `docs/BRIDGE.md`). Neither side changes it alone: a change to the contract is a deliberate change, made in the same commit as the code on both sides and this file.

`onetake-cli` is also the product's command line. A person (or a script) can record a take headlessly with it, with the same settings file the app uses. Without `--events` or `--json` it writes plain English for a person; with them it writes the machine forms below.

The tool starts no programs of its own. It opens the input device through WASAPI (cpal), writes the take itself, and exits.

## Common flags

| Flag | Meaning |
| --- | --- |
| `--config PATH` | The settings file. Default on Windows: `%APPDATA%\OneTake\config.yaml`. The app always passes it explicitly (`<data folder>\config.yaml`). The schema is the Rust build's `config.yaml` schema v1, unchanged, so files from OneTake 1.x load as they are |
| `--events 1` | Machine mode for streaming calls (`record`, `play`, `transcribe`, `models download`), schema major 1 |
| `--json` | Machine mode for one-shot calls (`config`, `inputs`, `recover`, `warm`, `models`): stdout is exactly one JSON document |

Every path argument is absolute when the app calls. A person may pass relative paths; they resolve against the current folder. Inputs that are files come after `--`.

## Calls

| Call | Arguments | Answer | Time limit the adapter applies |
| --- | --- | --- | --- |
| Capabilities | `--capabilities` | One JSON object, exit 0, never fails | 10 s |
| Read settings | `config get --json --config P` | Settings document (below), exit 0 even when the file is missing or broken: that is a state, not a failure | 5 s |
| Change settings | `config set --json --config P KEY=VALUE ...` | Settings document after the change, exit 0; exit 1 with `{"error":{code,message}}` when a value is refused (nothing is written) | 5 s |
| Reset broken settings | `config reset --json --config P` | Writes defaults over a broken file after moving it aside to `config.yaml.broken-<MMDDYYHHmm>`; settings document | 5 s |
| Inputs | `inputs --json --config P` | Inputs document (below) | 10 s |
| Recover partials | `recover --json --config P` | Recovery document (below); repairs `.partial.wav` files left by a crash in the output folder | 20 s |
| Record | `record --events 1 --config P [overrides]` | Event stream | none (a take may be long); silence rules below |
| Record from standby | `record --events 1 --config P --standby [overrides]`, then a `go` line on stdin | Event stream; the take starts at `go` (see "Standby") | none; it may wait for `go` as long as the app runs |
| Play | `play --events 1 -- FILE` | Event stream | none |
| Transcribe | `transcribe --events 1 -- FILE` | Event stream; writes `FILE` with `.txt` and `.words.json` beside it | none (about 2 s for a minute of audio once warm) |
| Warm | `warm --json` | `{"warmed": [model file names]}`, exit 0, never fails; a model that fails its check (see "Speech models") is not loaded and not listed | 120 s; run once in the background at launch |
| Speech models | `models --json` | Models document (see "Speech models"), exit 0, never fails | 120 s (the first look at a model file hashes it) |
| Download models | `models download --events 1` | Event stream; fetches every model that is missing or damaged into the models folder (see "Speech models") | none; the adapter never kills it for silence |

`config set` keys: `output_directory` (absolute folder; the tool checks it exists and is writable), `session_name_override` (empty value means automatic, from the folder name), `pinned_input` (`default`, or the `key` of an entry from `inputs`), `mono_channel` (1 to 65535), `channel_mode` (`mono` or `stereo`), `timer_enabled` (`true`/`false`), `timer_seconds` (positive decimal, at most 3600), `count_in_seconds` (0 to 30). Several keys in one call are applied together or not at all. With no keys, `config set` writes the current settings (the defaults when there is no file yet), so a first-run file exists to open; it refuses a broken file (`CONFIG_BROKEN`).

`record` overrides, for this take only and never saved: `--seconds S` (timed take of S seconds), `--untimed`, `--count-in N`, `--output-dir D`, `--session NAME`. `--standby` needs `--events 1`.

## Capabilities

```json
{"schema":"onetake-capabilities","schema_version":"1.0","tool":"onetake-cli","tool_version":"2.1.0","events":[1],"features":["record","play","inputs","config","recover","standby","models","live_transcript","transcribe"],"audio":{"host":"WASAPI","available":true}}
```

The adapter accepts schema `onetake-capabilities` with major 1 and `events` containing 1. `audio.available` false (no audio host could be opened) still answers exit 0. Anything else (no answer within 10 s, not JSON, another schema) is a damaged installation. Unknown fields are ignored. The answer is cached by the binary's size and modified time. `standby` means `record --standby` is understood; without it the adapter starts each take with a plain `record`. `models` means `models` and `models download` are understood; without it the shell offers no download. `live_transcript` and `transcribe` mean a file of the model's pinned size is installed; its contents are checked when it loads, not here, so this answer stays quick.

## Settings document

```json
{
  "schema": "onetake-config", "schema_version": "1.0",
  "state": "ok",
  "problem": null,
  "config": {
    "output_directory": "C:\\Users\\me\\Music\\Takes",
    "session_name_override": null,
    "pinned_input": null,
    "mono_channel": 1, "channel_mode": "mono",
    "timer_enabled": false, "timer_seconds": "5.25", "count_in_seconds": 0
  },
  "derived": {
    "destination_name": "Takes",
    "destination_problem": null,
    "session_name": "Takes",
    "session_problem": null,
    "next_take_name": "Takes-1127261432-1.wav"
  }
}
```

`state` is `ok`, `missing` (no file yet: first run; `config` holds the defaults with `output_directory` null) or `broken` (`problem` is `{code: "CONFIG_BROKEN", message}`, `config` is null; the file is left untouched). `destination_problem` and `session_problem` are error codes from the table or null. `pinned_input`, when set, is `{host, name, device_id}` as in the YAML.

## Inputs document

```json
{
  "schema": "onetake-inputs", "schema_version": "1.0",
  "inputs": [
    {"key": "wasapi:{0.0.1.00000000}.{…}", "name": "Microphone (USB Microphone)", "is_default": true, "channels": 2, "sample_rate": 48000}
  ],
  "selection": {
    "mode": "default",
    "key": "wasapi:{…}",
    "name": "Microphone (USB Microphone)",
    "problem": null,
    "channels": 2, "sample_rate": 48000,
    "stereo_available": true
  }
}
```

`key` is opaque and stable for one device. `selection.mode` is `default` or `pinned`; `selection.problem` is null or a code (`INPUT_NONE`, `INPUT_PINNED_MISSING`, `INPUT_CHANNEL_INVALID`, `INPUT_OPEN_FAILED`, `INPUT_PERMISSION`). An input whose format cannot be read is listed with `channels` and `sample_rate` null.

## Recovery document

```json
{"schema":"onetake-recovery","schema_version":"1.0","repaired":["Takes-1127261432-2.partial.wav"],"active":[],"unrecoverable":[{"name":"Takes-1127261432-3.partial.wav","code":"RECOVERY_FAILED"}]}
```

Names only, never paths. A missing or unset output folder gives three empty lists.

## Events

UTF-8, one object per line, `\n` only, no line over 1 MiB. Every event has `type`, `seq` (from 0, by one) and `t_ms` (milliseconds since the tool started). `hello` is first; exactly one terminal event (`result`, `error` or `cancelled`) is last. Consumers ignore unknown event types and fields.

### Record

| `type` | Fields | When |
| --- | --- | --- |
| `hello` | `schema: "onetake-events"`, `schema_version: "1.0"`, `tool`, `tool_version`, `pid` | first |
| `stage` | `stage: "standby"` | only with `--standby`: at once after `hello`; then nothing until `go` |
| `stage` | `stage: "preparing"` | settings, destination, input and timer are being checked (with `--standby`, after `go`) |
| `stage` | `stage: "count_in"`, `seconds` (integer) | only when the count-in is above 0 |
| `count_in` | `remaining` (integer seconds, counting down to 1) | once a second during the count-in |
| `stage` | `stage: "opening"` | the input is being opened |
| `input` | `name`, `sample_rate`, `channels` (in the file, 1 or 2), `source_channels`, `mode` (`mono` or `stereo`), `mono_channel` | the stream is open |
| `stage` | `stage: "recording"`, `target_frames` and `target_seconds` (null when untimed), `take_name` (the reserved file's final name) | the first frame can now be written |
| `level` | `peak` (0 to 1 since the last level event), `clipped` (true from the first sample at or above 0.999 for the rest of the take), `frames` (written so far, never decreasing), `seconds` (frames / rate) | every 33 ms while recording |
| `transcript` | `append` (text added to the settled words), `replace` (present only when the settled words were revised: the whole settled text), `tentative` (the whole tail that may still change), `done` (the stream has finalized; the settled text is the whole live transcript), `error` (once, when transcription stopped; the take is unaffected) | when the words change, at most every 33 ms; a last one with `done: true` before `result`. Only when the live model is installed (`live_transcript` in capabilities) |
| `stage` | `stage: "finalizing"`, `padding_frames` | Stop arrived, or the timer filled the take |
| `result` | `take: {file, name, frames, seconds, sample_rate, channels, padded_frames, clipped}` | the WAV is complete under its final name |
| `error` | `code`, `message` (English, for a developer), `details` (object; with `partial_file` and `partial_name` when audio was kept as `.partial.wav`) | |
| `cancelled` | `reason: "command"` or `"stdin_closed"` | only before the first frame was captured; no file exists |

`file` and `partial_file` are absolute paths for the shell, which keeps them; the page sees only `name`.

### Standby

`record --standby` is a take started before Record is pressed. It says `hello` and `stage: "standby"`, starts loading the live transcription model (when installed), and waits. It opens no input and reads no settings while it waits, so the microphone is not in use and the settings, input and folder chosen up to the press are the ones the take uses. The adapter keeps one standby ready while the app is idle and starts the next one when a take ends.

A line `go` on stdin starts the take: from there the stream is a plain `record`'s, from `stage: "preparing"` on. The take's timer may ride on the line, with the flags' meaning: `go`, `go --untimed` or `go --seconds S` (`--seconds=S` too); its other overrides are the ones given at the start. A `go` line that cannot be read (an unknown option, both timer flags) ends with `error` `USAGE`, exit 2. Before `go`, `stop`, `cancel` and end-of-file end the standby with `cancelled` (`command`, or `stdin_closed` for end-of-file) and no file. A `go` sent before the model has loaded still starts the take at once; the words then start when the load finishes, as without a standby, with the audio before that queued. `go` lines to a take that has started, or to a plain `record`, are ignored.

Pressing Record on a standby skips the process start and the model load: in measurements on Windows 11 x64 with an NVIDIA GPU over Vulkan, the recognizer had all audio so far 0.12 to 0.2 s after the press, against 1.25 to 1.75 s for a plain `record`; the first words still wait about 1.1 s of audio for the model's chunk and lookahead. While it waits, the standby holds the live model in GPU memory: the GPU's memory in use rose by 660 to 850 MiB while one waited (the Q8_0 Nemotron model file is 716 MiB). A tool that ends before capture waits, at most 3 s, for a model load in progress to finish before it exits, after its terminal event.

### Play

| `type` | Fields |
| --- | --- |
| `hello` | as above |
| `stage` | `stage: "opening"`, then `stage: "playing"`, `total_seconds` |
| `progress` | `position_seconds` (never decreasing), `total_seconds`, every 100 ms |
| `result` | `finished: true` |
| `error` | `code`, `message`, `details` |
| `cancelled` | `reason` |

## Stopping, cancelling and the adapter going away

The adapter keeps the tool's stdin open.

- `stop` (a line) finishes a recording: a timed take is filled with silence to its exact length, an untimed take ends at the last captured frame. During playback it is the same as `cancel`.
- `cancel` (a line) before the first frame is captured (standby, preparing, count-in, opening) ends with `cancelled` and leaves no file. Once capture has started, `cancel` is the same as `stop`: the tool never discards audio it captured. Discarding a take is the person's Delete, which moves it to the Recycle Bin.
- End-of-file on stdin is `cancel` before capture and `stop` after it (**not a plain cancel**: a recorder keeps the person's audio when its host goes away). A failed write to stdout counts as stdin closing.
- The tool answers within 2 s. If it has not exited 3 s after the request, the adapter kills it. On Windows the tool dies with the app (libuv's kill-on-close job); the take is then a `.partial.wav` with a header checkpointed at most one second behind, and the next launch's `recover` repairs it.

### Transcribe

| `type` | Fields |
| --- | --- |
| `hello` | as above |
| `stage` | `stage: "transcribing"`, `seconds` (the take's length) |
| `result` | `transcript: {text, model, text_file, words_file, words, elapsed_ms}` |
| `error` | `code` (`TAKE_MISSING`, `TRANSCRIPTION_UNAVAILABLE`, `MODEL_DAMAGED`, `TRANSCRIPTION_FAILED`, `TRANSCRIPT_EXISTS`, `WRITE_FAILED`), `message`, `details` |

`TRANSCRIPTION_UNAVAILABLE` (no model installed, or a build without transcription), `MODEL_DAMAGED` (the model's file is not the pinned one, so it was not loaded), `TRANSCRIPTION_FAILED` (the pass failed) and `TRANSCRIPT_EXISTS` belong to this call only.

The two files are written like takes: each through a temporary file created new beside the take (`<name>.<n>.tmp`, the first free number), then renamed to its name without replacing anything; the words file first. Before it runs the model the tool looks at the two names:

- Neither is taken: the pass runs and writes both (`stage` then `result`).
- Both hold the tool's own transcript of an earlier pass (the words file parses as its transcript and the text file is that transcript's text): `result` reports it and nothing is written or transcribed again. This is a second run of `transcribe` on the same take.
- The words file is the tool's and the text file is missing (a pass that ended between the two renames): the text file is written from the words, then `result`.
- Anything else holds either name (a file the tool did not write, an edited text file, a folder, a link): `TRANSCRIPT_EXISTS`, exit 1, nothing written. The message names the file; the take is untouched.

A take is never given a name whose `.txt` or `.words.json` is already taken (see Files), so `TRANSCRIPT_EXISTS` comes only from files put beside a take by something else. The shell runs it in the background after a take is saved and never shows its errors: the take is untouched and the live words stay.

## Live transcription

Two passes, both on the GPU through transcribe.cpp's Vulkan backend. During a take, the writer thread offers a copy of each block it has written to a bounded queue (about 5 s); the copy never waits, so a slow recognizer drops words, never frames of the take. A streaming model (Nemotron 3.5 ASR Streaming 0.6B, 560 ms chunks) turns the copy, resampled to 16 kHz mono, into words; a word is settled once it survives one more chunk unchanged. After the take, `transcribe` runs Parakeet TDT 0.6B v3 over the saved WAV and its text replaces the live words. Models live in `%LOCALAPPDATA%\OneTake\models` (`ONETAKE_MODELS` overrides); without them the tool records exactly as before. Each file is checked against its pinned size and SHA-256 before it loads (see "Speech models"); the live model is checked on the transcription worker, so a take never waits on it, and a live model that fails ends the live words with a `transcript` event's `error` while the take records on. `ONETAKE_TRANSCRIBE=0` turns live transcription off.

## Speech models

The tool owns the two models as it owns recording: it knows which files it loads, checks them, and fetches them. The table is pinned in `src/models/mod.rs`, one model per role:

| Role | File | Bytes | SHA-256 | Published at | License |
| --- | --- | --- | --- | --- | --- |
| `live` | `nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf` | 751094240 | `b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c` | `handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf` at `53ce288f69326b415aeef030cfcb02a08a8096dd`, converted from `nvidia/nemotron-3.5-asr-streaming-0.6b` | OpenMDW-1.1 |
| `final` | `parakeet-tdt-0.6b-v3-Q8_0.gguf` | 739508576 | `5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7` | `handy-computer/parakeet-tdt-0.6b-v3-gguf` at `d8d8c32cb2017c57e5307767343e97870f8a7f53`, converted from `nvidia/parakeet-tdt-0.6b-v3` | CC BY 4.0 |

A file is downloaded from `https://huggingface.co/<repo>/resolve/<revision>/<file>`.

**The check before a load.** A model file loads only when it has the pinned size and SHA-256. Hashing 716 MB takes seconds, so the tool keeps each file's hash beside it in `<file>.sha256.json` (`{"bytes", "modified_ns", "sha256"}`) and reads that instead while the file's size and modified time are unchanged: a file is hashed once, not at every take. Each model has its own record, so two processes checking different models never write the same file. A file of another size, or whose hash is not the pinned one, is `damaged`: it is never loaded, `warm` skips it, `transcribe` answers `MODEL_DAMAGED`, and the live words end with an error.

**Models document** (`models --json`):

```json
{"schema":"onetake-models","schema_version":"1.0","supported":true,"folder":"C:\\Users\\me\\AppData\\Local\\OneTake\\models","models":[
  {"role":"live","file":"nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf","state":"ready","bytes":751094240,"partial_bytes":0,"title":"Nemotron 3.5 ASR Streaming 0.6B (Q8_0)","license":"OpenMDW-1.1","license_url":"https://openmdw.ai/license/1-1/","source_url":"https://huggingface.co/handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf/tree/53ce288f69326b415aeef030cfcb02a08a8096dd","converted_from":"https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b"},
  {"role":"final","file":"parakeet-tdt-0.6b-v3-Q8_0.gguf","state":"missing","bytes":739508576,"partial_bytes":104857600,"title":"Parakeet TDT 0.6B v3 (Q8_0)","license":"CC-BY-4.0","license_url":"https://creativecommons.org/licenses/by/4.0/","source_url":"https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf/tree/d8d8c32cb2017c57e5307767343e97870f8a7f53","converted_from":"https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3"}
]}
```

`state` is `ready` (the pinned file), `missing` (no file at the name; `partial_bytes` of an earlier download wait in `<file>.part`) or `damaged` (a file at the name is not the pinned one). `supported` is false on a build that does not transcribe (only Windows does); `folder` is null when there is no folder to use (no `LOCALAPPDATA` and no `ONETAKE_MODELS`). The shell keeps `folder` and the addresses; the page sees only the states and sizes.

**Download** (`models download --events 1`):

| `type` | Fields | When |
| --- | --- | --- |
| `hello` | as above | first |
| `stage` | `stage: "downloading"`, `model` (`live` or `final`) | a model's download starts |
| `progress` | `model`, `bytes` (on disk so far, of the models this call downloads, a resumed part included; never decreasing), `total` (their sizes together) | when `bytes` grows, at most every 100 ms, and once at `total` before `result` |
| `result` | `models` (every model, as in the models document) | every model is `ready` |
| `error` | `code`, `message`, `details` | |
| `cancelled` | `reason` | `stop`, `cancel` or end-of-file on stdin, or stdout closing |

Only models that are not `ready` are fetched, one after the other; a download with nothing to fetch answers `result` at once. Before it starts, the tool checks the folder's drive has the bytes still to fetch plus 256 MiB free. Each model goes into `<file>.part` beside its name, which only one process may hold (`MODELS_BUSY` otherwise). A part file left by an earlier download is hashed again and resumed with `Range: bytes=N-`; a server that answers the whole file instead, or another range, starts the part again. The SHA-256 is taken while the bytes stream. When the part holds the pinned size and hash it is renamed to the model's name without replacing anything; a `damaged` file at that name is removed first, as it is OneTake's own file that is never loaded and the person asked for the download that replaces it. Bytes that are not the pinned file are removed and answer `DOWNLOAD_MISMATCH`. The hash is kept beside the new file, so its first load does not read it again.

The client is `https` only, redirects included, over Windows' own TLS (SChannel) and its root store, with the proxy named in the environment; it sends `User-Agent: onetake-cli/<version>`. A dropped transfer is retried from the part file, up to four times in a row without a byte arriving. Cancelling keeps the part file, so the next download resumes; a tool that is killed leaves it the same way.

| Code | Meaning | The page says |
| --- | --- | --- |
| `DOWNLOAD_FAILED` | No answer, a refusal, an HTTP error or a cut-off transfer, after the retries | The models couldn't be downloaded; check the connection and try again |
| `DOWNLOAD_MISMATCH` | What arrived is not the pinned file; it was discarded | The download wasn't the expected file and was discarded; try again |
| `MODELS_NO_SPACE` | The drive has less free space than the download needs | How much space is needed |
| `MODELS_UNWRITABLE` | The models folder cannot be created or written | OneTake can't save into its models folder |
| `MODELS_BUSY` | Another onetake-cli is downloading the same model | Another download is running |

A build that does not transcribe answers `TRANSCRIPTION_UNAVAILABLE`, and the shell makes no offer there. These codes belong to `models download` (and `MODEL_DAMAGED` to `transcribe`); they are not in the error table below, because the shell shows them in the speech-model offer and in Settings, never as a take's problem.

Debug builds only: `ONETAKE_MODEL_TABLE` names a JSON file (`[{"role","file","bytes","sha256","url"}, ...]`) that replaces the pinned table and allows plain `http`, so the contract tests download and check small files from a local server. A release build does not contain that code.

## Files

The tool reserves `<session>-<MMDDYYHHmm>-<n>.partial.wav` with create-new, writes 24-bit PCM at the input's own rate, checkpoints the header at least once a second, and on success renames to `.wav` without replacing anything. The counter `<n>` skips a name when its `.wav`, `.partial.wav`, `.txt` or `.words.json` exists, so a take's transcript names are free when it is saved. It never overwrites a file: the transcript files are written the same way (see Transcribe).

## Exit codes

0 with `result` (or a one-shot document), 1 with `error`, 130 with `cancelled`, 2 for a usage error (in machine mode with `{"error":{"code":"USAGE",...}}` or an `error` event with code `USAGE`). The terminal event is authoritative.

Also: `inputs` and `recover` answer `CONFIG_BROKEN` with exit 1 on a broken settings file; `stop` before the first frame is the same as `cancel`; `config reset` on a good or missing file changes nothing and returns the settings document; a refused `count_in_seconds` is `TIMER_INVALID` and a refused `mono_channel` or `channel_mode` is `INPUT_CHANNEL_INVALID`.

## Error codes

| Code | Meaning | Work safe? | The page's filled button |
| --- | --- | --- | --- |
| `CONFIG_BROKEN` | The settings file is not valid or has an unknown schema version | Nothing recorded | Open settings file (then Reload) |
| `CONFIG_UNWRITABLE` | Settings could not be saved | Old settings kept | Try again |
| `DESTINATION_UNSET` | No output folder chosen yet | — | Choose folder |
| `DESTINATION_MISSING` | The output folder no longer exists | — | Choose folder |
| `DESTINATION_UNWRITABLE` | The output folder cannot be written | — | Choose folder |
| `SESSION_INVALID` | The custom name cannot be a file name | — | (inline in Settings) |
| `TIMER_INVALID` | The timer is not a positive number of seconds up to 3600 | — | (inline at the timer) |
| `INPUT_NONE` | No microphone is connected | — | Try again |
| `INPUT_PINNED_MISSING` | The chosen microphone is not connected; OneTake never switches microphones by itself | — | Try again (Settings offers Use the system default) |
| `INPUT_CHANNEL_INVALID` | The chosen channel or stereo does not exist on this input | — | Open Settings |
| `INPUT_OPEN_FAILED` | The input could not be opened (in use, exclusive mode, privacy setting) | — | Try again |
| `INPUT_PERMISSION` | Windows denies microphone access to desktop apps | — | Open privacy settings |
| `CAPTURE_INTERRUPTED` | The input stopped during the take (unplugged, driver error) | Audio so far kept as Incomplete | Show in folder |
| `CAPTURE_OVERFLOW` | The disk could not keep up and frames were lost | Audio so far kept as Incomplete | Show in folder |
| `WRITE_FAILED` | Writing the take failed (disk full, folder removed) | What reached the disk is kept as Incomplete when possible | Show in folder |
| `PLAYBACK_FAILED` | The take could not be played | The take is untouched | Try again |
| `TAKE_MISSING` | The take is no longer in the folder | — | Next |
| `RECOVERY_FAILED` | A crash-left take could not be repaired | The file is left as it was | Show in folder |
| `USAGE` | The app called the tool wrongly (a bug in the app) | Nothing changed | Copy details |
| `INTERNAL` | Anything else | Unknown | Copy details |

Codes the shell makes itself: `TRASH_FAILED` (the Recycle Bin refused the take; it stays where it is; filled button Try again), `TAKE_MISSING` when the shell finds the file gone before asking the tool. Codes the adapter makes itself: `TOOL_NOT_FOUND`, `TOOL_INCOMPATIBLE`, `TOOL_CRASHED` (exit without a terminal event), `TOOL_PROTOCOL` (not JSON, a line over 1 MiB, events out of order), `TOOL_STALLED` (no `hello` in 5 s, no capabilities in 10 s). An unknown code from a newer tool gets the page's generic sentence. The tool's text reaches a person only through Copy details.

Silence: a recording job sends `level` every 33 ms, so 2 s without an event while recording is shown as not progressing (with Stop). The adapter never kills a job for silence.

## Human mode

```
onetake-cli record                  record with the saved settings; Enter stops
onetake-cli record --seconds 30     a timed take; Enter stops early (filled with silence)
onetake-cli inputs                  list microphones
onetake-cli config get              print the settings
onetake-cli config set output_directory=D:\Takes
onetake-cli play -- take.wav
onetake-cli --help
```

Human mode prints short sentences ("Recording to Takes-1127261432-1.wav. Press Enter to stop.", "Saved Takes-1127261432-1.wav, 5.25 s, 48000 Hz, mono."), sends errors to stderr, and uses exit codes 0, 1, 2 and 130 as above.

## The stand-in

`test/standin-tool.ts` takes these flags and replays a scenario from `test/scenarios/`. Every code in the table above has a scenario, and the adapter's tests run against them (`pnpm test`). The real tool's own tests live with the Rust crate (`cargo test`), including a contract test that runs the built `onetake-cli` and checks every line against this document.
