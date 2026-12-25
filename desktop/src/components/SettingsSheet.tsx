import { Dialog, type DialogRootChangeEventDetails } from '@base-ui/react/dialog';
import { Folder, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, type RefObject, type ReactElement } from 'react';
import config from '../../app.config.json';
import type { InputDevice, Settings, SpeechModels } from '../bridge';
import { status } from '../state/models';
import * as session from '../state/session';
import type { FieldName } from '../state/session';
import { Field, FileName, RadioGroup, ScrollThumb, TextField, useMoreBelow, type Choice } from './controls';
import { ModelsBar, ModelsCount } from './ModelsProgress';
import { Tip } from './ui';

// Settings, in the same window as a sheet (the shell has no second window; a known gap of this
// shell). Every change applies at once through setSettings, with no Save
// button; a refused value is shown at its field, in words, and changes nothing.

/** What each refusal means at the field that caused it. */
const FIELD_TEXT: Record<string, string> = {
  CONFIG_UNWRITABLE: 'That change couldn’t be saved, so the settings you had are still in use.',
  TIMER_INVALID: 'Use a whole number of seconds from 0 to 30.',
  INPUT_CHANNEL_INVALID: 'This microphone doesn’t have that channel.',
  SESSION_INVALID: 'A take name can’t be empty, contain \\ / : * ? " < > | or be a name Windows keeps for itself.',
  DESTINATION_UNWRITABLE: 'OneTake isn’t allowed to save into that folder.',
  DESTINATION_MISSING: 'That folder can’t be found.',
  INPUT_NONE: 'The list of microphones couldn’t be read.',
};
function textFor(code: string): string {
  return FIELD_TEXT[code] ?? 'That change couldn’t be made, so nothing changed.';
}

function FieldProblem({ field }: { field: FieldName }): ReactElement | null {
  const error: session.FieldError | undefined = session.useSession((s: session.SessionState): session.FieldError | undefined => s.errors[field]);
  if (!error || error.code === 'CONFIG_UNWRITABLE') return null;
  return (
    <>
      <span>{textFor(error.code)}</span>
      {field === 'inputs' && (
        <button type="button" className="btn btn-sm btn-primary" onClick={(): undefined => void session.loadInputs()}>
          Try again
        </button>
      )}
    </>
  );
}

/** A refusal that belongs to the field: a value that cannot be used. A save failure belongs to the sheet. */
function fieldError(s: session.SessionState, field: FieldName): session.FieldError | undefined {
  const error: session.FieldError | undefined = s.errors[field];
  return error && error.code !== 'CONFIG_UNWRITABLE' ? error : undefined;
}
function hasError(field: FieldName): boolean {
  return fieldError(session.sessionState(), field) !== undefined;
}

/**
 * Whether the field keeps what was typed: yes when the value itself was refused (it stays beside its
 * reason); no when the settings file could not be saved, so the field shows the value still in use.
 */
function keepOnRefusal(field: FieldName, result: Promise<boolean>): Promise<boolean> {
  return result.then((ok: boolean): boolean => ok || session.sessionState().errors[field]?.code === 'CONFIG_UNWRITABLE');
}

/** A change the settings file would not take: said once, at the top of the sheet, with Try again. */
function SaveFailure(): ReactElement | null {
  const failed: session.FieldName | null = session.useSession((s: session.SessionState): session.FieldName | null => (Object.keys(s.errors) as FieldName[]).find((f: session.FieldName): boolean => s.errors[f]?.code === 'CONFIG_UNWRITABLE') ?? null);
  if (!failed) return null;
  return (
    <div className="sheet-alert" role="alert">
      <span>{textFor('CONFIG_UNWRITABLE')}</span>
      <button type="button" className="btn btn-sm btn-primary" onClick={(): undefined => void session.retryField(failed)}>
        Try again
      </button>
    </div>
  );
}

function Microphone({ settings }: { settings: Settings }): ReactElement {
  const inputs: { state: 'idle' | 'loading' | 'ok' | 'failed'; list: InputDevice[] } = session.useSession((s: session.SessionState): { state: 'idle' | 'loading' | 'ok' | 'failed'; list: InputDevice[] } => s.inputs);
  const inputError: session.FieldError | undefined = session.useSession((s: session.SessionState): session.FieldError | undefined => fieldError(s, 'input') ?? fieldError(s, 'inputs'));
  const defaultDevice: InputDevice | undefined = inputs.list.find((d: InputDevice): boolean => d.isDefault);
  let choices: Choice<string>[] = [
    { value: 'default', label: 'System default', detail: defaultDevice?.name ?? (settings.input.mode === 'default' ? (settings.input.name ?? undefined) : undefined) },
    ...inputs.list.map((d: InputDevice): { value: string; label: string } => ({ value: d.key, label: d.name })),
  ];
  // A chosen microphone that is not connected stays listed, so the choice is visible.
  if (settings.input.mode === 'pinned' && settings.input.key === null) choices.push({ value: 'missing', label: settings.input.name ?? 'The chosen microphone', detail: 'Not connected', disabled: true });
  const value: string = settings.input.mode === 'default' ? 'default' : (settings.input.key ?? 'missing');
  return (
    <Field label="Microphone" id="label-input" errorId="error-input" error={inputError ? <FieldProblem field={inputs.state === 'failed' ? 'inputs' : 'input'} /> : undefined}>
      <RadioGroup id="setting-input" labelledBy="label-input" value={value} choices={choices} layout="list" onChange={(key: string): undefined => void session.patch('input', { input: key })} />
    </Field>
  );
}

function Channels({ settings }: { settings: Settings }): ReactElement {
  const error: session.FieldError | undefined = session.useSession((s: session.SessionState): session.FieldError | undefined => fieldError(s, 'channels') ?? fieldError(s, 'monoChannel'));
  const channels: number | null = settings.input.channels;
  return (
    <Field label="Channels" id="label-channels" errorId="error-channels" error={error ? <FieldProblem field={fieldError(session.sessionState(), 'channels') ? 'channels' : 'monoChannel'} /> : undefined}>
      <RadioGroup
        id="setting-channels"
        labelledBy="label-channels"
        value={settings.channelMode}
        layout="segments"
        choices={[
          { value: 'mono', label: 'Mono' },
          { value: 'stereo', label: 'Stereo', disabled: !settings.input.stereoAvailable && settings.channelMode !== 'stereo' },
        ]}
        onChange={(mode: 'mono' | 'stereo'): undefined => void session.patch('channels', { channelMode: mode })}
      />
      {settings.channelMode === 'mono' ? (
        <span className="setting-inline">
          <span id="label-mono">From input channel</span>
          <TextField
            id="setting-mono-channel"
            labelledBy="label-mono"
            inputMode="numeric"
            width="6ch"
            value={String(settings.monoChannel)}
            invalid={hasError('monoChannel')}
            describedBy={hasError('monoChannel') ? 'error-channels' : undefined}
            onCommit={(text: string): Promise<boolean> => {
              const n: number = Number(text.trim());
              return keepOnRefusal('monoChannel', session.patch('monoChannel', { monoChannel: text.trim() !== '' && Number.isInteger(n) ? n : -1 }));
            }}
          />
          {channels !== null && <span className="text-fg-3">of {channels}</span>}
        </span>
      ) : (
        <span className="text-fg-3">Input channels 1 and 2</span>
      )}
      {!settings.input.stereoAvailable && settings.channelMode === 'mono' && <span className="text-fg-3">This microphone has one channel.</span>}
    </Field>
  );
}

function CountIn({ settings }: { settings: Settings }): ReactElement {
  const error: session.FieldError | undefined = session.useSession((s: session.SessionState): session.FieldError | undefined => fieldError(s, 'countIn'));
  return (
    <Field label="Count-in" id="label-count-in" errorId="error-count-in" error={error ? <FieldProblem field="countIn" /> : undefined}>
      <span className="setting-inline">
        <TextField
          id="setting-count-in"
          labelledBy="label-count-in"
          inputMode="numeric"
          width="6ch"
          value={String(settings.countInSeconds)}
          invalid={error !== undefined}
          describedBy={error ? 'error-count-in' : 'unit-count-in'}
          onCommit={(text: string): Promise<boolean> => {
            const n: number = Number(text.trim());
            return keepOnRefusal('countIn', session.patch('countIn', { countInSeconds: text.trim() !== '' && Number.isInteger(n) ? n : -1 }));
          }}
        />
        <span id="unit-count-in" className="text-fg-3">
          seconds before recording starts
        </span>
      </span>
    </Field>
  );
}

function FolderSetting({ settings }: { settings: Settings }): ReactElement {
  const error: session.FieldError | undefined = session.useSession((s: session.SessionState): session.FieldError | undefined => fieldError(s, 'folder'));
  return (
    <Field label="Folder" id="label-folder" errorId="error-folder" error={error ? <FieldProblem field="folder" /> : undefined}>
      <span className="setting-inline">
        <Folder size={16} strokeWidth={1.75} className="flex-none text-fg-3" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{settings.folder?.name ?? 'Not chosen yet'}</span>
        <button type="button" className={`btn btn-sm ${error ? 'btn-primary' : 'btn-secondary'}`} onClick={(): undefined => void session.chooseFolder()}>
          Change folder
        </button>
      </span>
    </Field>
  );
}

function TakeName({ settings }: { settings: Settings }): ReactElement {
  const error: session.FieldError | undefined = session.useSession((s: session.SessionState): session.FieldError | undefined => fieldError(s, 'session'));
  const invalid: boolean = error !== undefined || settings.session.problem !== null;
  return (
    <Field label="Take name" id="label-session" errorId="error-session" error={error ? <FieldProblem field="session" /> : settings.session.problem ? textFor(settings.session.problem) : undefined}>
      <TextField
        id="setting-session"
        labelledBy="label-session"
        value={settings.session.name}
        invalid={invalid}
        describedBy={invalid ? 'error-session' : 'next-take'}
        onCommit={(text: string): Promise<boolean> => keepOnRefusal('session', session.patch('session', { sessionName: text.trim() === '' ? null : text }))}
      />
      <span className="setting-inline">
        {/* A long take name is cut at its end and shows whole on hover and focus. */}
        <span id="next-take" className={`min-w-0 flex-1 text-fg-3 ${settings.nextTakeName ? 'flex gap-1' : 'truncate'}`}>
          {settings.nextTakeName ? (
            <>
              <span className="flex-none">Next take: </span>
              <FileName name={settings.nextTakeName} />
            </>
          ) : settings.session.custom ? (
            'Typed by you'
          ) : (
            'Follows the folder’s name'
          )}
        </span>
        {settings.session.custom && (
          <button type="button" className="btn btn-sm btn-secondary" onClick={(): undefined => void session.patch('session', { sessionName: null })}>
            Reset to folder name
          </button>
        )}
      </span>
    </Field>
  );
}

/** The speech models behind the words: their state, the download, and its progress. */
function SpeechModelsSetting(): ReactElement | null {
  const models: SpeechModels = session.useSession((s: session.SessionState): SpeechModels => s.models);
  // Download and Cancel replace each other: focus follows to the one now in place.
  const was: RefObject<string | null> = useRef<string | null>(null);
  useEffect((): void => {
    const before: string | null = was.current;
    was.current = models.state;
    if (before === null || before === models.state) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    document.getElementById(models.state === 'downloading' ? 'settings-models-cancel' : 'settings-models-download')?.focus();
  }, [models.state]);
  if (models.state === 'unavailable') return null;
  if (models.state === 'downloading') {
    return (
      <Field label="Speech models" id="label-models">
        <span className="setting-inline">
          <span className="min-w-0 flex-1 text-fg-2">
            Downloading, <ModelsCount done={models.done} total={models.total} />
          </span>
          <button id="settings-models-cancel" type="button" className="btn btn-sm btn-secondary" onClick={session.cancelModelsDownload}>
            Cancel
          </button>
        </span>
        <ModelsBar done={models.done} total={models.total} />
      </Field>
    );
  }
  const action: string | null = models.state === 'failed' ? 'Try again' : models.state === 'needed' ? (models.damaged ? 'Download again' : 'Download') : null;
  return (
    <Field label="Speech models" id="label-models">
      <span className="setting-inline">
        <span className="min-w-0 flex-1 text-fg-2" role={models.state === 'failed' ? 'alert' : undefined}>
          {status(models)}
        </span>
        {action && (
          <button id="settings-models-download" type="button" className="btn btn-sm btn-secondary" onClick={session.downloadModels}>
            {action}
          </button>
        )}
      </span>
    </Field>
  );
}

/**
 * Gives focus back to what opened the sheet when the sheet is gone and nothing else has focus. The
 * dialog returns focus itself, but only to an element it can still reach and only when no earlier
 * close request left its return switched off; a close that loses that race leaves focus on the
 * window, which Escape must never do. This runs in the same commit that removes the sheet,
 * after the dialog's own turn, and acts only when focus is on the window, so it never overrides
 * where focus went on its own.
 */
function ReturnFocus({ opener }: { opener: RefObject<HTMLElement | null> }): null {
  useLayoutEffect(
    (): () => void => (): void => {
      const back: HTMLElement | null = opener.current;
      opener.current = null;
      queueMicrotask((): void =>
        queueMicrotask((): void => {
          const active: Element | null = document.activeElement;
          if ((active === null || active === document.body) && back?.isConnected && !(back as HTMLButtonElement).disabled) back.focus({ preventScroll: true });
        }),
      );
    },
    [opener],
  );
  return null;
}

export function SettingsSheet({
  open,
  onOpenChange,
  theme,
  onTheme,
  onAbout,
  covered = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** About is open over the sheet: its Escape and outside click close About only. */
  covered?: boolean;
  theme: 'light' | 'dark';
  onTheme: (theme: 'light' | 'dark') => void;
  onAbout: () => void;
}): ReactElement {
  const settings: Settings | null = session.useSession((s: session.SessionState): Settings | null => session.okSettings(s));
  const first: RefObject<HTMLElement | null> = useRef<HTMLElement | null>(null);
  const body: RefObject<HTMLDivElement | null> = useRef<HTMLDivElement>(null);
  const [bodyRef, moreBelow]: [(el: HTMLElement | null) => void, boolean] = useMoreBelow();
  useEffect((): void => {
    if (open) void session.loadInputs();
  }, [open]);
  const shown: boolean = open && settings !== null;
  // What had focus when the sheet opened: the Settings button, or the cue for Ctrl+,.
  const opener: RefObject<HTMLElement | null> = useRef<HTMLElement | null>(null);
  useLayoutEffect((): void => {
    if (!shown) return;
    const active: Element | null = document.activeElement;
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }, [shown]);
  return (
    <Dialog.Root
      open={shown}
      // While About is open over the sheet, About alone holds focus: a second modal trap would pull
      // Tab back into the sheet.
      modal={!covered}
      onOpenChange={(next: boolean, details: DialogRootChangeEventDetails): void => {
        if (!next && covered) details.cancel();
        else onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="scrim dialog-scrim" />
        <Dialog.Popup
          className="sheet"
          data-settings=""
          initialFocus={(): true | HTMLElement => {
            first.current = document.querySelector<HTMLElement>('#setting-input [tabindex="0"]');
            return first.current ?? true;
          }}
        >
          <ReturnFocus opener={opener} />
          <div className="sheet-head">
            <Dialog.Title className="text-subhead font-semibold">Settings</Dialog.Title>
            <Tip label="Close">
              <Dialog.Close className="btn btn-icon" aria-label="Close">
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </Dialog.Close>
            </Tip>
          </div>
          <SaveFailure />
          {settings && (
            <div
              ref={(el: HTMLDivElement | null): void => {
                body.current = el;
                bodyRef(el);
              }}
              className={`sheet-body${moreBelow ? ' scroll-cue' : ''}`}>
              <Microphone settings={settings} />
              <Channels settings={settings} />
              <CountIn settings={settings} />
              <FolderSetting settings={settings} />
              <TakeName settings={settings} />
              <SpeechModelsSetting />
              <Field label="Settings file" id="label-file">
                <span className="setting-inline">
                  <button type="button" className="btn btn-sm btn-secondary" onClick={(): undefined => void session.openSettingsFile()}>
                    Open settings file
                  </button>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={(): undefined => void session.refreshSettings(true)}>
                    Reload settings
                  </button>
                </span>
              </Field>
              <Field label="Theme" id="label-theme">
                <RadioGroup
                  id="setting-theme"
                  labelledBy="label-theme"
                  value={theme}
                  layout="segments"
                  choices={[
                    { value: 'dark', label: 'Dark' },
                    { value: 'light', label: 'Light' },
                  ]}
                  onChange={onTheme}
                />
              </Field>
              <Field label={config.productName} id="label-about">
                <button type="button" className="btn btn-sm btn-secondary self-start" onClick={onAbout}>
                  About {config.productName}
                </button>
              </Field>
            </div>
          )}
          {settings && <ScrollThumb target={body} />}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
