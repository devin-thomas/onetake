import { Tooltip } from '@base-ui/react/tooltip';
import { useEffect, useRef, useState, type ChangeEvent, type Dispatch, type ReactElement, type RefObject, type SetStateAction } from 'react';
import config from '../app.config.json';
import type { Bootstrap, DesktopBridge, Platform, Transcript, Settings } from './bridge';
import { AboutDialog } from './components/AboutDialog';
import { ACTIONS_ID, ActionArea, focusSeconds } from './components/ActionArea';
import { CommandPalette, type Command } from './components/CommandPalette';
import { Footer } from './components/Footer';
import { SettingsSheet } from './components/SettingsSheet';
import { ScrollThumb, useMoreBelow } from './components/controls';
import { TitleBar } from './components/TitleBar';
import { SplitLine, TranscriptPane, cueStyle, useSplit } from './components/TranscriptPane';
import { tipLayer } from './components/ui';
import { useCue } from './state/cue';
import { assertNever } from './state/assert-never';
import * as session from './state/session';
import type { Phase, SessionState } from './state/session';
import { SHORTCUTS, composing, matches, type CommandId } from './state/shortcuts';

// OneTake's one window, top to bottom: the title bar, the cue, the area that follows the take,
// and the footer. It was designed to have little to click on and look at; every command is also
// in the palette (Ctrl+K) and in the one command registry below, whose ids are shortcuts.json's.

type Theme = 'light' | 'dark';

function useTheme(desktop: DesktopBridge): [Theme, (next: Theme) => void] {
  const [theme, setTheme]: [Theme, Dispatch<SetStateAction<Theme>>] = useState<Theme>((): Theme => (document.documentElement.dataset['theme'] === 'light' ? 'light' : 'dark'));
  // The theme is saved only when the person picks it (toggle, menu, palette, Settings), never
  // because the page opened with one (electron/theme.ts).
  const picked: RefObject<boolean> = useRef(false);
  useEffect((): void => {
    desktop.setTheme(theme, picked.current);
  }, [desktop, theme]);
  function choose(next: Theme): void {
    if (next === theme) return;
    picked.current = true;
    document.documentElement.dataset['theme'] = next;
    try {
      localStorage.setItem('app.theme', next);
      localStorage.setItem('app.themeChosenBy', 'user');
    } catch {
      // The choice still applies for this session.
    }
    setTheme(next);
  }
  return [theme, choose];
}

/** The cue's element id: the typing, kill and crash tests and the shell's page probe read it. */
export const CUE_ID: string = 'field-body';

// Focus moves in the same turn as the key that asked for it, so keys typed straight after a
// shortcut land in the new place.
function focusCue(): void {
  document.getElementById(CUE_ID)?.focus();
}

/**
 * The cue. Its placeholder shows only when the app is ready for a take; a long cue fades at its
 * lower edge and shows its scrollbar, so text below the edge is never hidden without a sign.
 */
function Cue({ value, quiet, onChange }: { value: string; quiet: boolean; onChange: (text: string) => void }): ReactElement {
  const ref: RefObject<HTMLTextAreaElement | null> = useRef<HTMLTextAreaElement>(null);
  const [moreRef, overflows]: [(el: HTMLElement | null) => void, boolean] = useMoreBelow();
  return (
    <>
    <textarea
      ref={(el: HTMLTextAreaElement | null): void => {
        ref.current = el;
        moreRef(el);
      }}
      id={CUE_ID}
      className={`cue${overflows ? ' scroll-cue' : ''}`}
      data-quiet={quiet ? '' : undefined}
      value={value}
      placeholder="Type or paste an optional cue"
      aria-label="Cue"
      spellCheck={false}
      onChange={(event: ChangeEvent<HTMLTextAreaElement, HTMLTextAreaElement>): void => onChange(event.target.value)}
    />
    <ScrollThumb target={ref} />
    </>
  );
}

function status(s: SessionState): { text: string; live: boolean } {
  const phase: session.Phase = s.phase;
  switch (phase.kind) {
    case 'starting':
      return { text: 'Opening', live: false };
    case 'count-in':
      return { text: 'Count-in', live: false };
    case 'recording':
      return { text: 'Recording', live: true };
    case 'finalizing':
      return { text: 'Saving', live: false };
    case 'saved':
      return { text: 'Saved', live: false };
    case 'reviewing':
      return { text: 'Reviewing', live: false };
    case 'problem':
      return { text: phase.kept ? 'Incomplete' : 'Not ready', live: false };
    case 'ready': {
      const code: string | null = session.blocker(s);
      if (code === 'loading') return { text: '', live: false };
      if (code === 'first-run') return { text: 'Choose a folder', live: false };
      if (code === 'CONFIG_BROKEN') return { text: 'Settings need fixing', live: false };
      return { text: code || s.errors.timer ? 'Not ready' : 'Ready', live: false };
    }
    default:
      return assertNever(phase);
  }
}

function canStop(phase: Phase): boolean {
  return session.busy(phase) || (phase.kind === 'reviewing' && (phase.play.state === 'opening' || phase.play.state === 'playing'));
}

export function App({ boot, desktop, platform }: { boot: Bootstrap; desktop: DesktopBridge; platform: Platform }): ReactElement {
  const cue: { cue: string; blank: boolean; set: Dispatch<SetStateAction<string>> } = useCue();
  const [split, setSplit]: [number | null, (share: number | null) => void] = useSplit();
  const cueBox: RefObject<HTMLDivElement | null> = useRef<HTMLDivElement>(null);
  const [theme, setTheme]: [Theme, (next: Theme) => void] = useTheme(desktop);
  const [paletteOpen, setPaletteOpen]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  const [settingsOpen, setSettingsOpen]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  const [aboutOpen, setAboutOpen]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  const s: session.SessionState = session.useSession((state: session.SessionState): session.SessionState => state);
  const phase: session.Phase = s.phase;
  const code: string | null = session.blocker(s);
  const timer: { on: boolean; value: string; forLaunch: boolean; error: string | null } = session.timerView(s);
  const settings: Settings | null = session.okSettings(s);
  const { text: statusText, live }: { text: string; live: boolean } = status(s);

  useEffect((): () => undefined => session.onLaunchCue((text: string): void => cue.set(text)), [cue.set]);

  function clearCue(): void {
    const before: string = cue.cue;
    cue.set('');
    session.showNotice('Cue cleared.', (): void => cue.set(before));
  }

  function toggleTimer(): void {
    if (!session.timerView().on) focusSeconds();
    void session.toggleTimer().then((on: boolean): void => {
      if (on) focusSeconds();
      else if (document.activeElement === document.body || document.activeElement?.id === 'timer-seconds') focusCue();
    });
  }

  const openSettings = (): void => setSettingsOpen(true);
  const busy: boolean = session.busy(phase);
  const canRecord: boolean = code === null && !s.errors.timer && !busy && !(phase.kind === 'reviewing' && phase.trashing);
  const after: boolean = phase.kind === 'saved' || phase.kind === 'reviewing' || phase.kind === 'problem';

  // The command list is the single registry: the palette shows it, the key handler and the
  // shell's menu run it by id. A command a person repeats carries a shortcut from shortcuts.json.
  const cmd = (id: CommandId, rest: Omit<Command, 'id' | 'shortcut'>): Command => ({ id, shortcut: SHORTCUTS[id] ?? undefined, ...rest });
  const commands: Command[] = [
    cmd('record', { group: 'Take', label: 'Record', hint: phase.kind === 'saved' ? 'keeps this take' : undefined, keywords: 'start take', disabled: !canRecord, run: (): undefined => void session.record() }),
    cmd('stop', { group: 'Take', label: 'Stop', keywords: 'finish cancel count-in', disabled: !canStop(phase), run: session.stop }),
    cmd('next', { group: 'Take', label: 'Next', hint: phase.kind === 'reviewing' ? 'keeps this take' : undefined, keywords: 'keep done', disabled: !after || (phase.kind === 'reviewing' && phase.trashing), run: session.next }),
    cmd('review', { group: 'Take', label: 'Review', keywords: 'play listen replay', disabled: phase.kind !== 'saved' && phase.kind !== 'reviewing', run: (): undefined => void session.review() }),
    cmd('delete-take', { group: 'Take', label: 'Move to Recycle Bin', keywords: 'delete trash discard', disabled: phase.kind !== 'reviewing' || phase.trashing, run: (): undefined => void session.trash() }),
    cmd('toggle-timer', { group: 'Take', label: timer.on ? 'Turn the timer off' : 'Turn the timer on', keywords: 'timed seconds length', disabled: busy || code !== null, run: toggleTimer }),
    cmd('focus-cue', { group: 'Cue', label: 'Go to the cue', keywords: 'text script focus', focus: CUE_ID, run: (): void => {} }),
    cmd('clear-cue', { group: 'Cue', label: 'Clear the cue', keywords: 'empty delete text', disabled: cue.blank, focus: CUE_ID, run: clearCue }),
    cmd('open-folder', { group: 'Folder', label: 'Open folder', hint: settings?.folder?.name, keywords: 'takes explorer show', disabled: !settings?.folder, run: (): undefined => void session.openFolder() }),
    cmd('choose-folder', { group: 'Folder', label: 'Change folder', keywords: 'choose destination where', disabled: busy || s.settings === null || s.settings.state === 'broken', run: (): undefined => void session.chooseFolder() }),
    cmd('settings', { group: 'Settings', label: 'Open settings', keywords: 'microphone channels count-in preferences', disabled: busy || settings === null, run: openSettings }),
    cmd('open-settings-file', { group: 'Settings', label: 'Open settings file', keywords: 'config edit', run: (): undefined => void session.openSettingsFile() }),
    cmd('reload-settings', { group: 'Settings', label: 'Reload settings', keywords: 'config refresh', disabled: busy, run: (): undefined => void session.refreshSettings(true) }),
    cmd('download-models', { group: 'Settings', label: 'Download speech models', keywords: 'words transcript transcription live second pass', disabled: s.models.state !== 'needed' && s.models.state !== 'failed', run: session.downloadModels }),
    cmd('toggle-theme', { group: 'View', label: theme === 'dark' ? 'Use the light theme' : 'Use the dark theme', keywords: 'appearance dark light', run: (): void => setTheme(theme === 'dark' ? 'light' : 'dark') }),
    cmd('about', { group: 'View', label: `About ${config.productName}`, keywords: 'version', run: (): void => setAboutOpen(true) }),
  ];

  const latest = useRef({ commands, paletteOpen, overlay: settingsOpen || aboutOpen, phase });
  useEffect((): void => {
    latest.current = { commands, paletteOpen, overlay: settingsOpen || aboutOpen, phase };
  });

  // The shell's menu dims exactly the commands whose shortcut would do nothing now.
  const menuState: string = JSON.stringify(Object.fromEntries(commands.map((c: Command): [string, boolean] => [c.id, !c.disabled])));
  useEffect((): void => {
    desktop.setMenuState(JSON.parse(menuState));
  }, [desktop, menuState]);

  useEffect((): () => void => {
    function runCommand(command: Command | undefined): void {
      if (!command || command.disabled) return;
      command.run();
      if (command.focus) focusCue();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (composing(event)) return;
      const { commands: list, paletteOpen: palette, overlay, phase: now }: { commands: Command[]; paletteOpen: boolean; overlay: boolean; phase: session.Phase } = latest.current;
      if (matches(event, SHORTCUTS['command-palette'])) {
        event.preventDefault();
        setPaletteOpen(!palette);
        return;
      }
      if (palette) return;
      if (overlay) {
        // Settings and About keep their own keys; Ctrl+, closes Settings again.
        if (matches(event, SHORTCUTS.settings)) {
          event.preventDefault();
          setSettingsOpen(false);
        }
        return;
      }
      // Escape also stops a count-in, and the opening of the microphone before it records.
      if (event.key === 'Escape' && (now.kind === 'count-in' || now.kind === 'starting')) {
        event.preventDefault();
        session.stop();
        return;
      }
      const command: Command | undefined = list.find((c: Command): boolean | undefined => c.shortcut && matches(event, c.shortcut));
      if (!command) return;
      event.preventDefault();
      runCommand(command);
    }
    // A command from the shell: the menu bar, the Dock menu, a script through the control channel.
    const off: () => void = desktop.onMenuCommand((id: string): void => {
      if (id === 'command-palette') setPaletteOpen(true);
      else runCommand(latest.current.commands.find((c: Command): boolean => c.id === id));
    });
    const showAbout = (): void => setAboutOpen(true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('app-show-about', showAbout);
    return (): void => {
      off();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('app-show-about', showAbout);
    };
  }, [desktop]);

  // Focus starts in the cue. When the app opens on a problem one button can fix (a microphone
  // gone, a folder missing), that button has it instead, as "Use this folder" does on first run.
  useEffect((): void => {
    if (document.activeElement === document.body) focusCue();
  }, []);
  const firstSettled: RefObject<boolean> = useRef(false);
  useEffect((): void => {
    if (firstSettled.current || code === 'loading') return;
    firstSettled.current = true;
    if (code && code !== 'first-run' && code !== 'CONFIG_BROKEN' && document.activeElement?.id === CUE_ID) document.getElementById('problem-primary')?.focus();
  }, [code]);

  // A step that removes the focused button (Next, Keep, Use the system default) leaves focus on
  // the window: it goes to the new state's filled button, or to the cue when the app is ready.
  const where: string = `${phase.kind}/${code ?? ''}`;
  useEffect((): void => {
    const active: Element | null = document.activeElement;
    if (active && active !== document.body) return;
    if (settingsOpen || aboutOpen || paletteOpen) return;
    if (phase.kind === 'ready' && code === null) focusCue();
    else if (!session.busy(phase)) document.querySelector<HTMLElement>(`#${ACTIONS_ID} [data-primary-action]:not(:disabled)`)?.focus();
  }, [where]);

  const words: { transcript: Transcript; live: boolean } | null = session.transcriptOf(phase);
  return (
    <Tooltip.Provider delay={500} closeDelay={0} timeout={400}>
      <div className="app" data-phase={phase.kind}>
        <TitleBar status={statusText} live={live} platform={platform} />
        <div className="workspace">
          <main className="card">
            <div ref={cueBox} className="cue-box" data-split={words ? '' : undefined} data-no-cue={words && !cue.cue.trim() ? '' : undefined}>
              <div className="cue-part" style={words && cue.cue.trim() ? cueStyle(split) : undefined}>
                <Cue value={cue.cue} quiet={!(phase.kind === 'ready' && code === null)} onChange={cue.set} />
              </div>
              {words && cue.cue.trim() && <SplitLine box={cueBox} share={split} onShare={setSplit} />}
              {words && <TranscriptPane transcript={words.transcript} live={words.live} />}
            </div>
            <ActionArea openSettings={openSettings} />
            <div ref={tipLayer} />
          </main>
        </div>
        <Footer onOpenSettings={openSettings} />

        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />
        <SettingsSheet open={settingsOpen} onOpenChange={setSettingsOpen} theme={theme} onTheme={setTheme} onAbout={(): void => setAboutOpen(true)} covered={aboutOpen} />
        <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} version={boot.about?.appVersion ?? 'Development build'} onNotices={(): void => desktop.openNotices()} />
      </div>
    </Tooltip.Provider>
  );
}
