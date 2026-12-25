import type { ReactElement } from 'react';
import { CircleAlert, Folder, Mic, Settings2 } from 'lucide-react';
import * as session from '../state/session';
import { SHORTCUTS, ariaKeys, keysOf } from '../state/shortcuts';
import { Tip } from './ui';
import type { InputSelection, Settings, SettingsState } from '../bridge';

// The footer: one line, one height and one layout in every state. Where takes
// go, by the folder's name, which opens the folder (on first run, the folder about to be confirmed);
// the microphone the next take will use, with Stereo shown for as long as it is chosen and a
// warning icon whenever the microphone is the problem (the take area says what is wrong); and Settings. A long name is cut at its end.

export function Footer({ onOpenSettings }: { onOpenSettings: () => void }): ReactElement {
  const state: SettingsState | null = session.useSession((s: session.SessionState): SettingsState | null => s.settings);
  const settings: Settings | null = session.useSession((s: session.SessionState): Settings | null => session.okSettings(s));
  const busy: boolean = session.useSession((s: session.SessionState): boolean => session.busy(s.phase));
  const takeProblem: string | null = session.useSession((s: session.SessionState): string | null => (s.phase.kind === 'problem' ? s.phase.problem.code : null));
  const known: boolean = state !== null && state.state !== 'broken';
  const pending: string | null = state?.state === 'first-run' ? state.suggestedFolder.name : null;
  const folder: string | null = settings?.folder?.name ?? null;
  // The folder gets the same warning as the microphone whenever it is the problem.
  const folderProblem: string | null = settings ? (takeProblem?.startsWith('DESTINATION_') ? takeProblem : null) ?? settings.folder?.problem ?? (settings.folder ? null : 'DESTINATION_UNSET') : null;
  // With no folder set, by any route, the footer says so instead of naming one.
  const unset: boolean = folderProblem === 'DESTINATION_UNSET';
  const folderIcon: ReactElement = folderProblem ? <CircleAlert size={15} strokeWidth={2} className="footer-mic-warning flex-none" aria-hidden="true" /> : <Folder size={15} strokeWidth={1.75} className="flex-none" aria-hidden="true" />;
  const input: InputSelection | undefined = settings?.input;
  const problem: string | null = input?.problem ?? (takeProblem?.startsWith('INPUT_') ? takeProblem : null);
  const mic: string | null = input ? (input.name ?? (input.mode === 'default' ? 'System default' : 'Chosen microphone')) : null;
  const stereo: boolean = settings?.channelMode === 'stereo';
  return (
    <footer className="statusbar" data-status-bar="">
      {folder && !pending && !unset ? (
        <Tip label={`Open ${folder}`} keys={keysOf(SHORTCUTS['open-folder'])}>
          <button id="open-folder" type="button" className="btn btn-sm btn-ghost footer-folder" data-warning={folderProblem ? '' : undefined} aria-label={`Open the ${folder} folder`} aria-keyshortcuts={ariaKeys(SHORTCUTS['open-folder'])} onClick={(): undefined => void session.openFolder()}>
            {folderIcon}
            <span className="truncate">{folder}</span>
          </button>
        </Tip>
      ) : (
        <span className="footer-folder footer-folder-text" data-warning={folderProblem ? '' : undefined}>
          {(pending || folderProblem) && (pending ? <Folder size={15} strokeWidth={1.75} className="flex-none" aria-hidden="true" /> : folderIcon)}
          {pending ? <span className="truncate">{pending}</span> : folderProblem && <span className="truncate">No folder</span>}
        </span>
      )}
      <span className="footer-mic" data-mic="" data-warning={problem && mic ? '' : undefined}>
        {mic && (problem ? <CircleAlert size={14} strokeWidth={2} className="footer-mic-warning flex-none" aria-hidden="true" /> : <Mic size={14} strokeWidth={1.75} className="flex-none text-fg-3" aria-hidden="true" />)}
        {mic && (
          <span className="truncate">
            <span className="sr-only">Microphone: </span>
            {problem === 'INPUT_NONE' ? 'No microphone' : mic}
          </span>
        )}
        {stereo && (
          <span className="mode-tag" data-stereo="">
            Stereo
          </span>
        )}
      </span>
      <Tip label="Settings" keys={keysOf(SHORTCUTS.settings)}>
        <button id="open-settings" type="button" className="btn btn-icon" aria-label="Settings" aria-keyshortcuts={ariaKeys(SHORTCUTS.settings)} disabled={busy || !known || settings === null} onClick={onOpenSettings}>
          <Settings2 size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </Tip>
    </footer>
  );
}
