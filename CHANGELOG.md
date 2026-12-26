# Changelog

## 2.1.1

- When OneTake stops the recorder on Windows, it runs taskkill from the Windows System32 folder by its full path. Before, Windows could run a taskkill.exe from the folder OneTake was started in.

## 2.1.0

The first public release of OneTake for Windows.

- Records one take at a time to 24-bit WAV, with an optional cue and timer.
- Shows your words while you record, and writes a more accurate transcript with word timings beside each take.
- Downloads its two speech models on first use, after asking, and checks them before use.
