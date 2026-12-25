# The bridge between the page and the shell

`src/bridge.ts` is the whole interface. The page (`src/`) is built against it and against the stand-in in `src/bridge.fake.ts`; the shell (`electron/preload.ts` and `electron/main.ts`) implements it. Neither side changes it alone: a change to the bridge is a deliberate change, made in the same commit as the code on both sides and this file.

## Who owns what

| Thing | Owner | Notes |
| --- | --- | --- |
| Unsaved work | The page | Saved through `saveState`; the main process writes it to a file at once, so a kill loses at most the last moment |
| The theme | The page chooses, the shell keeps | `setTheme` tells the shell, which saves it, paints the window in it at the next start and names it in the page's address (`index.html#theme=dark`) |
| The system | The shell | `bootstrap().platform`; the page sets `data-platform` on the root and never reads the user agent |
| File paths | The shell | The page never sees a path. Files are named by opaque ids the shell keeps; a dropped file's location is resolved in the preload with `webUtils.getPathForFile` and goes straight to the main process |
| Running the tool | The shell | `electron/tool/`. One job at a time |
| Words | The page | The shell sends codes and numbers. `Problem.details` and `ToolStatus.details` are developer text: the page only ever copies them (Copy details) and never shows them |
| The speech models | The tool, through the shell | `onetake-cli models` and `models download` (docs/TOOL-CONTRACT.md, "Speech models"). The shell runs one download at a time and sends the page `SpeechModels`: a state and byte counts, never a file name, folder or address. The page owns the offer and its Not now |

## The speech models

`getSpeechModels()` answers once the shell has looked at the models (the first look runs at launch, before the warm-up and the standby recorder). `onSpeechModels` sends every change: `needed` with the bytes still to fetch, `downloading` with `done` and `total` about ten times a second, `failed` with the download's code, `ready`, or `unavailable` when there is nothing to offer (a recorder without `models`, a system without transcription). `downloadSpeechModels()` and `cancelSpeechModelsDownload()` start and stop the one download; a stopped download keeps what arrived, and the next carries on from it.

The download runs outside the one-job slot, like the second pass: takes record and play while it runs. When it installs both models the shell replaces the waiting standby recorder (it started without the live model) after a warm-up, so the next take has live words and a second pass without a restart. A second pass that answers `MODEL_DAMAGED` makes the shell look at the models again, so the offer comes back.

The page offers the download in the take area once, in Ready and Saved, never as a dialog: Download or Not now. Not now is kept with the page's saved state (`onetake.speech-models-offer.v1`), so the take area does not offer again; Settings always has the Speech models row, and the palette has Download speech models. A download the person started shows its progress in the take area whatever they chose before, and its end is a one-line notice.

## Commands from the shell

The macOS menu bar, the Dock menu and a script (`--menu-command=<id>` through the control channel, `electron/control.ts`) can send a command. The shell sends a command id through `onMenuCommand`; the page runs it through its one command registry, the same path a shortcut takes. The page reports which commands can run through `setMenuState`, so a menu item is dimmed exactly when its shortcut would do nothing. The ids are the keys of `shortcuts.json`.

## The stand-in

`src/bridge.fake.ts` implements `DesktopBridge` for a plain browser. The headless audit and the screenshot script reach every state through it, chosen in the address's fragment (`#fixture=job-failed-OUTPUT_IN_USE&platform=macos`). It must cover every state the app can be in: one fixture per designed empty, loading, error and dense state, and one per primary action in the tool contract's error table.
