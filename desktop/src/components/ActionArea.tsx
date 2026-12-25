import { CircleAlert, Folder, Pause, Play, Square, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type ChangeEvent, type Dispatch, type KeyboardEvent, type ReactElement, type RefObject, type SetStateAction } from 'react';
import type { Problem, Settings, ToolStatus, SettingsState } from '../bridge';
import { clock, length, remaining, shortSeconds, rate } from '../state/format';
import { failure, offer } from '../state/models';
import { ACTION_LABEL, explain, launchExplain, type ActionId, type Explained } from '../state/problems';
import { assertNever } from '../state/assert-never';
import * as session from '../state/session';
import type { Kept, Phase } from '../state/session';
import { SHORTCUTS, ariaKeys, composing, keysOf, type CommandId, type Shortcut } from '../state/shortcuts';
import { FileName, Switch } from './controls';
import { Meter } from './Meter';
import { ModelsBar, ModelsCount } from './ModelsProgress';
import { Tip } from './ui';

// Everything under the cue: one area whose content follows where the take stands. Its buttons
// sit in one row at the bottom in every state, the filled one first, so the thing to press is
// always in the same place. Above them is what a person needs to read, and nothing else.

export const ACTIONS_ID: string = 'actions';
/** The cue's id (App.tsx CUE_ID), where focus goes when nothing in the take area can take it. */
const CUE: string = 'field-body';

type Props = {
  openSettings: () => void;
};

/** Runs what a problem's button says. */
export function runAction(action: ActionId, problem: { details: string } | null, kept: Kept | null, openSettings: () => void): Promise<unknown> | void {
  switch (action) {
    case 'record':
      return void session.record();
    case 'refresh':
      return void session.refreshSettings(true);
    case 'choose-folder':
      return void session.chooseFolder();
    case 'open-settings':
      return openSettings();
    case 'use-default':
      return void session.useDefaultInput();
    case 'privacy':
      return session.openPrivacySettings();
    case 'show-take': {
      const phase: session.Phase = session.sessionState().phase;
      const takeId: string | null = kept?.takeId ?? (phase.kind === 'reviewing' ? phase.take.takeId : null);
      if (takeId) session.showTake(takeId);
      else void session.openFolder();
      return;
    }
    case 'open-folder':
      return void session.openFolder();
    case 'dismiss':
      return session.next();
    case 'copy':
      return session.copyDetails(problem?.details ?? '');
    case 'play':
      return void session.play();
    case 'trash':
      return void session.trash();
    case 'retry-setting':
      return void session.retryField('timer');
    case 'open-settings-file':
      return void session.openSettingsFile();
    case 'reload':
      return void session.refreshSettings(true);
    case 'reset':
      return void session.resetSettings();
    default:
      return assertNever(action);
  }
}

/** The shortcut a problem's button shares with a command, when it has one. */
const ACTION_COMMAND: Partial<Record<ActionId, CommandId>> = { record: 'record', dismiss: 'next' };

/** One of the take area's buttons. Copy details says "Copied" on itself once it has copied. */
function ActionButton({ action, filled, onClick, id, quiet }: { action: ActionId; filled: boolean; onClick: () => Promise<unknown> | void; id?: string; quiet?: boolean }): ReactElement {
  const [copied, setCopied]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  useEffect((): (() => void) | undefined => {
    if (!copied) return;
    const timer: NodeJS.Timeout = setTimeout((): void => setCopied(false), 2000);
    return (): void => clearTimeout(timer);
  }, [copied]);
  const command: CommandId | undefined = ACTION_COMMAND[action];
  const shortcut: Shortcut | null = command ? SHORTCUTS[command] : null;
  const button: ReactElement<Record<string, unknown>> = (
    <button
      id={id}
      type="button"
      className={quiet ? 'btn btn-sm btn-secondary' : `btn btn-xl ${filled ? 'btn-primary' : 'btn-secondary'}`}
      data-primary-action={filled ? '' : undefined}
      aria-keyshortcuts={ariaKeys(shortcut)}
      onClick={(): void => {
        const result: void | Promise<unknown> = onClick();
        if (action === 'copy' && result instanceof Promise) void result.then((ok: unknown): unknown => ok && setCopied(true));
      }}
    >
      {action === 'copy' && copied ? 'Copied' : ACTION_LABEL[action]}
    </button>
  );
  return shortcut ? (
    <Tip label={ACTION_LABEL[action]} keys={keysOf(shortcut)}>
      {button}
    </Tip>
  ) : (
    button
  );
}

function ProblemText({ explained }: { explained: Explained }): ReactElement {
  return (
    <div className="problem" data-problem={explained.code}>
      <CircleAlert size={18} strokeWidth={1.75} className="problem-icon" aria-hidden="true" />
      <p>{explained.text}</p>
    </div>
  );
}

/**
 * A problem's sentence above, its buttons in the row: the filled one can succeed for the cause, and
 * never more than two side by side. Copy details, when it is not the filled step, is a quiet button
 * under the row.
 */
function ProblemPanel({ explained, problem, kept, openSettings }: { explained: Explained; problem: { details: string } | null; kept: Kept | null; openSettings: () => void }): ReactElement {
  const other: Exclude<ActionId, 'copy'> | undefined = explained.secondary.find((a: ActionId): a is Exclude<ActionId, 'copy'> => a !== 'copy');
  const copy: boolean = explained.primary !== 'copy' && explained.secondary.includes('copy');
  return (
    <Area kind="problem">
      <Info>
        <ProblemText explained={explained} />
      </Info>
      <Row>
        <ActionButton id="problem-primary" action={explained.primary} filled onClick={(): void | Promise<unknown> => runAction(explained.primary, problem, kept, openSettings)} />
        {other && <ActionButton action={other} filled={false} onClick={(): void | Promise<unknown> => runAction(other, problem, kept, openSettings)} />}
      </Row>
      {copy && (
        <div className="tertiary-row">
          <ActionButton action="copy" filled={false} quiet onClick={(): void | Promise<unknown> => runAction('copy', problem, kept, openSettings)} />
        </div>
      )}
    </Area>
  );
}

function Area({ kind, children }: { kind: string; children: ReactNode }): ReactElement {
  return (
    <section id={ACTIONS_ID} className="actions" data-phase={kind} aria-label="Take">
      <NoticeLine />
      {children}
    </section>
  );
}
function Info({ children }: { children?: ReactNode }): ReactElement {
  return <div className="actions-info">{children}</div>;
}
function Row({ children }: { children: ReactNode }): ReactElement {
  return <div className="action-row">{children}</div>;
}

/** A line that says what is being waited for; its parent shows it only after 150 ms. */
function Wait({ children }: { children: ReactNode }): ReactElement {
  return (
  <p className="wait" aria-live="polite">
    {children}
  </p>
);
}

function context(settings: Settings | null, kept: boolean): { folder: string | null; mic: string | null; kept: boolean } {
  return { folder: settings?.folder?.name ?? null, mic: settings?.input.name ?? null, kept };
}

// ----------------------------------------------------------------- ready ---

function TimerRow(): ReactElement {
  const on: boolean = session.useSession((s: session.SessionState): boolean => session.timerView(s).on);
  const value: string = session.useSession((s: session.SessionState): string => session.timerView(s).value);
  const forLaunch: boolean = session.useSession((s: session.SessionState): boolean => s.launchSeconds !== null);
  const error: string | null = session.useSession((s: session.SessionState): string | null => s.errors.timer?.code ?? null);
  const shortcut: Shortcut | null = SHORTCUTS['toggle-timer'];
  // The length shows only with the timer on; a refused length turns the timer on (session.timerView).
  const shown: boolean = on;
  return (
    <div className="timer-block">
      <div className="timer-row" data-on={shown ? 'true' : 'false'}>
        <Tip label={on ? 'Turn the timer off' : 'Turn the timer on'} keys={keysOf(shortcut)}>
          <Switch id="timer-switch" checked={on} label="Timer" keys={ariaKeys(shortcut)} onChange={(): undefined => void session.toggleTimer().then((now: boolean): false | void => now && focusSeconds())} />
        </Tip>
        <TimerField value={value} disabled={!shown} invalid={error !== null} />
        <span id="timer-unit" className="timer-unit text-fg-3">
          seconds{forLaunch ? ', for this launch' : ''}
        </span>
      </div>
      {error && (
        <p id="timer-error" className="field-error" role="alert">
          {timerProblem(value)}
        </p>
      )}
    </div>
  );
}

/** What is wrong with the length typed, in the words of the value itself. */
function timerProblem(value: string): string {
  const typed: string = value.trim();
  const n: number = Number(typed);
  if (typed === '') return 'Type how many seconds the take should last.';
  if (!/^\d*\.?\d+$/.test(typed) || !Number.isFinite(n)) return `“${typed}” isn’t a number of seconds.`;
  if (n <= 0) return 'A timed take needs more than 0 seconds.';
  if (n > 3600) return `${typed} seconds is longer than a timed take can be: 3600 at most.`;
  return 'The recorder refused this length. Use a number of seconds above 0 and up to 3600.';
}

export const SECONDS_ID: string = 'timer-seconds';

/** Puts focus in the seconds field at once, in the same turn as the key, ready to type over. */
export function focusSeconds(): void {
  let el: HTMLInputElement | null = document.getElementById(SECONDS_ID) as HTMLInputElement | null;
  if (!el) return;
  let row: HTMLElement | null = el.closest<HTMLElement>('.timer-row');
  if (row) row.dataset['on'] = 'true';
  el.disabled = false;
  el.focus();
  el.select();
}

function TimerField({ value, disabled, invalid }: { value: string; disabled: boolean; invalid: boolean }): ReactElement {
  return (
    <input
      id={SECONDS_ID}
      type="text"
      className="field field-seconds"
      inputMode="decimal"
      value={value}
      disabled={disabled}
      aria-label="Timer length in seconds"
      aria-invalid={invalid || undefined}
      aria-describedby={invalid ? 'timer-error' : 'timer-unit'}
      autoComplete="off"
      spellCheck={false}
      onChange={(event: ChangeEvent<HTMLInputElement, HTMLInputElement>): void => session.typeTimer(event.target.value)}
      onBlur={(): undefined => void session.commitTimer()}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>): void => {
        if (composing(event)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          void session.commitTimer();
        }
      }}
    />
  );
}

function NoticeLine(): ReactElement | null {
  const notice: session.Notice | null = session.useSession((s: session.SessionState): session.Notice | null => s.notice);
  if (!notice) return null;
  return (
    <div className="notice" data-notice="">
      <p className="notice-text">{notice.text}</p>
      {notice.action === 'open-folder' && (
        <button type="button" className="btn btn-sm btn-secondary" onClick={(): undefined => void session.openFolder()}>
          Open folder
        </button>
      )}
      {notice.action === 'undo' && (
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={(): void => {
            notice.undo?.();
            session.dismissNotice();
          }}
        >
          Undo
        </button>
      )}
      <Tip label="Dismiss">
        <button type="button" className="btn btn-icon" aria-label="Dismiss" onClick={session.dismissNotice}>
          <X size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </Tip>
    </div>
  );
}

/**
 * The speech models in the take area, once, never as a dialog: the offer with its size, a
 * download's progress, or why a download failed. Not now keeps recording as it is and is
 * remembered; Settings keeps the download.
 */
function ModelsLine(): ReactElement | null {
  const line: ReturnType<typeof session.modelsLine> = session.useSession(session.modelsLine);
  // The button pressed goes away as the line changes: focus moves to the step that took its
  // place (Cancel, Download), or, once the line is gone, where it rests in this phase.
  const shown: RefObject<string | null> = useRef<string | null>(null);
  useEffect((): void => {
    const before: string | null = shown.current;
    shown.current = line?.state ?? null;
    if (before === null || before === shown.current) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (line) document.getElementById(line.state === 'downloading' ? 'models-cancel' : 'models-download')?.focus();
    else if (session.sessionState().phase.kind === 'ready') document.getElementById(CUE)?.focus();
    else document.querySelector<HTMLElement>(`#${ACTIONS_ID} [data-primary-action]:not(:disabled)`)?.focus();
  }, [line?.state]);
  if (!line) return null;
  if (line.state === 'downloading') {
    return (
      <div className="notice" data-models="downloading">
        <p className="notice-text">
          Downloading the speech models, <ModelsCount done={line.done} total={line.total} />
        </p>
        <button id="models-cancel" type="button" className="btn btn-sm btn-secondary" onClick={session.cancelModelsDownload}>
          Cancel
        </button>
        <ModelsBar done={line.done} total={line.total} />
      </div>
    );
  }
  return (
    <div className="notice" data-models={line.state} role={line.state === 'failed' ? 'alert' : undefined}>
      <p className="notice-text">{line.state === 'needed' ? offer(line) : failure(line.problem.code, line.bytes)}</p>
      <button id="models-download" type="button" className="btn btn-sm btn-secondary" onClick={session.downloadModels}>
        {line.state === 'failed' ? 'Try again' : 'Download'}
      </button>
      <button id="models-not-now" type="button" className="btn btn-sm btn-secondary" onClick={session.declineModels}>
        Not now
      </button>
    </div>
  );
}

function RecordButton({ disabled }: { disabled?: boolean }): ReactElement {
  const shortcut: Shortcut | null = SHORTCUTS.record;
  // A refused timer length must be fixed first: Record waits for it.
  const timerRefused: boolean = session.useSession((s: session.SessionState): boolean => s.errors.timer !== undefined);
  return (
    <Tip label="Record" keys={keysOf(shortcut)}>
      <button id="record" type="button" className="btn btn-xl btn-record" data-primary-action="" aria-keyshortcuts={ariaKeys(shortcut)} disabled={disabled || timerRefused} onClick={(): undefined => void session.record()}>
        <span className="record-dot" aria-hidden="true" />
        Record
      </button>
    </Tip>
  );
}

function Ready({ openSettings }: Props): ReactElement {
  const state: SettingsState | null = session.useSession((s: session.SessionState): SettingsState | null => s.settings);
  const tool: ToolStatus = session.useSession((s: session.SessionState): ToolStatus => s.tool);
  const slow: boolean = session.useSession((s: session.SessionState): boolean => s.settingsSlow);
  const repeated: string | null = session.useSession((s: session.SessionState): string | null => s.repeatedBlocker);
  const firstRunProblem: Problem | null = session.useSession((s: session.SessionState): Problem | null => s.firstRunProblem);
  const code: string | null = session.useSession((s: session.SessionState): string | null => session.blocker(s));
  const settings: Settings | null = state && state.state !== 'broken' ? state.settings : null;

  if (code === 'loading') {
    return (
      <Area kind="loading">
        <Info>{slow && <Wait>Reading your settings</Wait>}</Info>
        <Row>
          <RecordButton disabled />
        </Row>
      </Area>
    );
  }
  if (state?.state === 'first-run' && tool.state !== 'damaged') return <FirstRun suggested={state.suggestedFolder.name} problem={firstRunProblem} />;
  if (state?.state === 'broken' && tool.state !== 'damaged') return <Broken />;
  if (code) {
    const problem: { details: string } = tool.state === 'damaged' ? { details: tool.details ?? tool.code ?? '' } : { details: code };
    const explained: Explained = tool.state === 'damaged' ? launchExplain(code, context(settings, false)) : explain(code, context(settings, false), repeated === code);
    return <ProblemPanel explained={explained} problem={problem} kept={null} openSettings={openSettings} />;
  }
  return (
    <Area kind="ready">
      <ModelsLine />
      <Info>
        <TimerRow />
      </Info>
      <Row>
        <RecordButton />
      </Row>
    </Area>
  );
}

function FirstRun({ suggested, problem }: { suggested: string; problem: Problem | null }): ReactElement {
  const use: RefObject<HTMLButtonElement | null> = useRef<HTMLButtonElement>(null);
  // The one step of the first run: "Use this folder" is focused, so Enter confirms it.
  useEffect((): void => {
    use.current?.focus();
  }, []);
  const refused: Explained | null = problem ? explain(problem.code, { folder: suggested, mic: null, kept: false }) : null;
  const explained: Explained | null = refused && problem?.code === 'DESTINATION_UNWRITABLE' ? { ...refused, text: `OneTake isn’t allowed to save into the ${suggested} folder in Music.` } : refused;
  return (
    <Area kind="first-run">
      <Info>
        {explained ? <ProblemText explained={explained} /> : <p>Confirm where your takes are saved.</p>}
        <p className="folder-line">
          <Folder size={16} strokeWidth={1.75} aria-hidden="true" />
          <span className="truncate">
            {suggested}, in your Music folder
          </span>
        </p>
      </Info>
      <Row>
        {!explained && (
          <button ref={use} id="use-folder" type="button" className="btn btn-xl btn-primary" data-primary-action="" onClick={(): undefined => void session.useSuggestedFolder()}>
            Use this folder
          </button>
        )}
        <button type="button" className={`btn btn-xl ${explained ? 'btn-primary' : 'btn-secondary'}`} data-primary-action={explained ? '' : undefined} onClick={(): undefined => void session.chooseFolder()}>
          Choose another folder
        </button>
      </Row>
    </Area>
  );
}

function Broken(): ReactElement {
  const open: RefObject<HTMLButtonElement | null> = useRef<HTMLButtonElement>(null);
  const reload: RefObject<HTMLButtonElement | null> = useRef<HTMLButtonElement>(null);
  useEffect((): void => {
    open.current?.focus();
  }, []);
  const explained: Explained = explain('CONFIG_BROKEN', { folder: null, mic: null, kept: false });
  return (
    <Area kind="broken">
      <Info>
        <ProblemText explained={explained} />
      </Info>
      <Row>
        <button
          ref={open}
          type="button"
          className="btn btn-xl btn-primary"
          data-primary-action=""
          onClick={(): undefined =>
            void session.openSettingsFile().then((ok: boolean): void => {
              // Edited by hand next, then Reload: the next step is under the person's finger.
              if (ok) reload.current?.focus();
            })
          }
        >
          {ACTION_LABEL['open-settings-file']}
        </button>
        <button ref={reload} type="button" className="btn btn-xl btn-secondary" onClick={(): undefined => void session.refreshSettings(true)}>
          {ACTION_LABEL.reload}
        </button>
      </Row>
      <div className="tertiary-row">
        <button type="button" className="btn btn-sm btn-secondary" onClick={(): undefined => void session.resetSettings()}>
          {ACTION_LABEL.reset}
        </button>
      </div>
    </Area>
  );
}

// ---------------------------------------------------------------- a take ---

function StopButton({ disabled }: { disabled?: boolean }): ReactElement {
  const shortcut: Shortcut | null = SHORTCUTS.stop;
  return (
    <Tip label="Stop" keys={keysOf(shortcut)}>
      <button id="stop" type="button" className="btn btn-xl btn-stop" data-primary-action="" aria-keyshortcuts={ariaKeys(shortcut)} disabled={disabled} onClick={session.stop}>
        <Square size={14} strokeWidth={0} fill="currentColor" className="stop-glyph" aria-hidden="true" />
        Stop
      </button>
    </Tip>
  );
}

function Starting({ phase }: { phase: Extract<Phase, { kind: 'starting' }> }): ReactElement {
  return (
    <Area kind="starting">
      <Info>
        {phase.lineAt !== null && (
          <p className="wait wait-centred" aria-live="polite">
            Opening the microphone
          </p>
        )}
      </Info>
      <Row>
        <StopButton />
      </Row>
    </Area>
  );
}

function CountIn({ phase }: { phase: Extract<Phase, { kind: 'count-in' }> }): ReactElement {
  return (
    <Area kind="count-in">
      <Info>
        <div className="count" role="timer" aria-label={`Recording in ${phase.remaining}`}>
          <span className="count-label" aria-hidden="true">
            Recording in
          </span>
          <span className="count-number" aria-hidden="true">
            {phase.remaining}
          </span>
        </div>
      </Info>
      <Row>
        <StopButton />
      </Row>
    </Area>
  );
}

/** Elapsed time, or the time left in a timed take set tight against the word "left". */
function TakeClock({ level, children }: { level: session.Level; children?: ReactNode }): ReactElement {
  const timed: boolean = level.target !== null;
  const text: string = timed ? remaining(level.target ?? 0, level.seconds) : clock(level.seconds);
  // A box as wide as the longest value this take can show, so the number never moves its
  // neighbours: one ch per tabular digit, a little less for the colon and the point.
  const longest: string = timed ? clock(level.target ?? 0) : '00:00.0';
  const digits: number = longest.replace(/\D/g, '').length;
  const width: string = `calc(${digits}ch + ${(longest.length - digits) * 0.3}em)`;
  return (
    <div className="take-clock">
      <span className="clock" data-clock="" style={{ width }} aria-hidden="true">
        {text}
      </span>
      {timed && <span className="clock-suffix text-fg-3">left</span>}
      <span className="sr-only">{timed ? `${text} left` : `${text} recorded`}</span>
      {children}
    </div>
  );
}

function Clipped(): ReactElement {
  return (
    <span className="clipped-tag" data-clipped="">
      <CircleAlert size={14} strokeWidth={2} aria-hidden="true" />
      Clipped
    </span>
  );
}

function Recording({ phase }: { phase: Extract<Phase, { kind: 'recording' }> }): ReactElement {
  const { level }: { kind: 'recording'; jobId: string; level: session.Level } = phase;
  return (
    <Area kind="recording">
      <Info>
        <TakeClock level={level}>{level.clipped && <Clipped />}</TakeClock>
        <Meter peak={level.peak} clipped={level.clipped} />
        <p className="take-line">
          {level.stalled ? (
            <span className="text-fg-2">No sound has reached OneTake for 2 seconds.</span>
          ) : (
            <>
              <span className="flex-none text-fg-3">Recording to</span>
              <FileName name={level.takeName} />
            </>
          )}
        </p>
      </Info>
      <Row>
        <StopButton />
      </Row>
    </Area>
  );
}

function Finalizing({ phase }: { phase: Extract<Phase, { kind: 'finalizing' }> }): ReactElement {
  return (
    <Area kind="finalizing">
      <Info>
        {phase.level && <TakeClock level={{ ...phase.level, target: null }}>{phase.level.clipped && <Clipped />}</TakeClock>}
        {phase.level && <Meter peak={0} clipped={phase.level.clipped} />}
        <p className="take-line">{phase.lineAt !== null ? <span className="text-fg-2">Saving the take</span> : phase.level ? <FileName name={phase.level.takeName} /> : null}</p>
      </Info>
      <Row>
        <StopButton disabled />
      </Row>
    </Area>
  );
}

/** "3.0 s · 48 kHz · mono". */
function takeFacts(take: session.Take): string {
  return [shortSeconds(take.seconds), rate(take.sampleRate), take.channels === 2 ? 'stereo' : 'mono'].join(' · ');
}

function SavedView({ phase }: { phase: Extract<Phase, { kind: 'saved' }> }): ReactElement {
  const folder: string = session.useSession((s: session.SessionState): string => session.okSettings(s)?.folder?.name ?? 'the takes folder');
  const { take }: { kind: 'saved'; take: session.Take } = phase;
  return (
    <Area kind="saved">
      <ModelsLine />
      <Info>
        <p className="saved-line" data-saved="">
          <span className="flex-none">Saved</span>
          <FileName name={take.name} className="font-medium" />
          <span className="flex-none">to {folder}</span>
        </p>
        <p className="facts-line">
          <span>{takeFacts(take)}</span>
          {take.clipped && <Clipped />}
        </p>
        {take.paddedSeconds > 0 && <p className="facts-line">You stopped at {shortSeconds(take.seconds - take.paddedSeconds)}. The rest of the timer was filled with silence.</p>}
      </Info>
      <Row>
        <Tip label="Next" keys={keysOf(SHORTCUTS.next)}>
          <button id="next" type="button" className="btn btn-xl btn-primary" data-primary-action="" aria-keyshortcuts={ariaKeys(SHORTCUTS.next)} onClick={session.next}>
            Next
          </button>
        </Tip>
        <Tip label="Review" keys={keysOf(SHORTCUTS.review)}>
          <button id="review" type="button" className="btn btn-xl btn-secondary" aria-keyshortcuts={ariaKeys(SHORTCUTS.review)} onClick={(): undefined => void session.review()}>
            Review
          </button>
        </Tip>
      </Row>
    </Area>
  );
}

function Reviewing({ phase, openSettings }: { phase: Extract<Phase, { kind: 'reviewing' }> } & Props): ReactElement {
  const settings: Settings | null = session.useSession((s: session.SessionState): Settings | null => session.okSettings(s));
  const { take, play, problem, trashing } = phase;
  const running: boolean = play.state === 'opening' || play.state === 'playing';
  const explained: Explained | null = problem ? explain(problem.code, context(settings, true), phase.repeated) : null;
  const missing: boolean = problem?.code === 'TAKE_MISSING';
  const playLabel: 'Pause' | 'Play again' | 'Play' = running ? 'Pause' : play.state === 'done' ? 'Play again' : 'Play';
  const shortcut: Shortcut | null = SHORTCUTS.review;
  // Review is a step about the take: focus moves to Keep, unless the person is in another field.
  useLayoutEffect((): void => {
    const active: Element | null = document.activeElement;
    if (!active || active === document.body || active.id === 'field-body' || active.id === 'review') document.getElementById('keep')?.focus();
  }, []);
  return (
    <Area kind="reviewing">
      <Info>
        <p className="take-line">
          <FileName name={take.name} className="font-medium" />
          {take.clipped && <Clipped />}
        </p>
        {explained && <ProblemText explained={explained} />}
        {explained ? (
          // A playback failure's own step stands where Play stood. A Recycle Bin failure has none of
          // its own here: Move to Recycle Bin, below, is the retry.
          explained.code === 'PLAYBACK_FAILED' && (
            <div className="play-row">
              <ActionButton action={explained.primary} filled={false} quiet onClick={(): void | Promise<unknown> => runAction(explained.primary, problem, null, openSettings)} />
            </div>
          )
        ) : (
          <div className="play-row">
            <Tip label={playLabel} keys={keysOf(shortcut)}>
              <button id="play" type="button" className="btn btn-secondary" aria-keyshortcuts={ariaKeys(shortcut)} disabled={trashing} onClick={(): undefined => void session.review()}>
                {running ? <Pause size={14} strokeWidth={1.75} aria-hidden="true" /> : <Play size={14} strokeWidth={1.75} aria-hidden="true" />}
                {playLabel}
              </button>
            </Tip>
            <span className="position" data-position="" role="timer" aria-label={`${clock(play.position)} of ${clock(length(take.seconds))}`}>
              <span aria-hidden="true">
                {clock(play.position)} / {clock(length(take.seconds))}
              </span>
            </span>
          </div>
        )}
        {!explained && (
          <div className="play-progress" role="progressbar" aria-label="Playback position" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((play.position / Math.max(0.001, play.total)) * 100)}>
            <span style={{ transform: `scaleX(${Math.min(1, play.position / Math.max(0.001, play.total))})` }} />
          </div>
        )}
        {trashing && <Wait>Moving the take to the Recycle Bin</Wait>}
      </Info>
      <Row>
        {missing ? (
          <ActionButton action="dismiss" filled onClick={session.next} />
        ) : (
          <>
            <Tip label="Keep" keys={keysOf(SHORTCUTS.next)}>
              <button id="keep" type="button" className="btn btn-xl btn-primary" data-primary-action="" aria-keyshortcuts={ariaKeys(SHORTCUTS.next)} disabled={trashing} onClick={session.next}>
                Keep
              </button>
            </Tip>
            <button id="delete" type="button" className="btn btn-xl btn-secondary" disabled={trashing} onClick={(): undefined => void session.trash()}>
              Move to Recycle Bin
            </button>
          </>
        )}
      </Row>
    </Area>
  );
}

function ProblemPhase({ phase, openSettings }: { phase: Extract<Phase, { kind: 'problem' }> } & Props): ReactElement {
  const settings: Settings | null = session.useSession((s: session.SessionState): Settings | null => session.okSettings(s));
  const explained: Explained = explain(phase.problem.code, context(settings, phase.kept !== null), phase.repeated);
  return <ProblemPanel explained={explained} problem={phase.problem} kept={phase.kept} openSettings={openSettings} />;
}

export function ActionArea({ openSettings }: Props): ReactElement {
  const phase: session.Phase = session.useSession((s: session.SessionState): session.Phase => s.phase);
  switch (phase.kind) {
    case 'ready':
      return <Ready openSettings={openSettings} />;
    case 'starting':
      return <Starting phase={phase} />;
    case 'count-in':
      return <CountIn phase={phase} />;
    case 'recording':
      return <Recording phase={phase} />;
    case 'finalizing':
      return <Finalizing phase={phase} />;
    case 'saved':
      return <SavedView phase={phase} />;
    case 'reviewing':
      return <Reviewing phase={phase} openSettings={openSettings} />;
    case 'problem':
      return <ProblemPhase phase={phase} openSettings={openSettings} />;
    default:
      return assertNever(phase);
  }
}
