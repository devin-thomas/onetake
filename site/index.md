# OneTake

Record a voice take and see your words as you talk. Type what you want to say, press Record and read it. Every take is saved in your folder, with a transcript beside it. OneTake is a free, open-source desktop app for Windows. It needs no account.

[Download for Windows](https://github.com/devin-thomas/onetake/releases/latest/download/OneTake-win-x64.zip): version 2.1.0, Windows 10 or 11, 64-bit, 175.7 MB.

## What the app does

- Read from a cue. Your line stays on screen while you record, and the words heard appear under it.
- Get a transcript with every take: a .txt with the text and a .words.json with the time of each word.
- Keep the good takes. Play one back, then keep it or move it to the Recycle Bin. OneTake never records over a take you already have.
- Record to an exact length with a timer. If you stop early, the rest is silence.

## Install it

1. Unzip OneTake anywhere you like. There is no installer.
2. Open OneTake.exe. OneTake isn't signed yet, so Windows may say "Windows protected your PC" the first time. Choose More info, then Run anyway.
3. Confirm the folder for your takes.
4. Press Record or Ctrl+R.

## What it works with

- Systems: Windows 10 and 11, 64-bit.
- Graphics: a driver with Vulkan, which current NVIDIA, AMD and Intel drivers include.
- Microphones: any input Windows lists, in mono or stereo.
- Saves: 24-bit WAV at the microphone's own sample rate, with a text file and a JSON file of word times.
- Transcripts: two speech models, about 1.4 GB together, that OneTake downloads once if the person agrees. They run on their computer.

## For agents

Prompt: `Read https://onetakeapp.pages.dev/agent.md, find OneTake on my computer, and use it to record a take for me.`

More for people: https://onetakeapp.pages.dev/guides. Source: https://github.com/devin-thomas/onetake.
