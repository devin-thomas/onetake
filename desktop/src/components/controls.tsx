import { Tooltip } from '@base-ui/react/tooltip';
import { Check } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type ChangeEvent, type Dispatch, type PointerEvent, type ReactElement, type RefObject, type SetStateAction } from 'react';
import { composing } from '../state/shortcuts';
import { tipLayer } from './ui';

// The few controls OneTake needs, drawn by the page: nothing here is a browser form control (a
// native checkbox, radio, select, range or number input reads as a web form).
// Each follows the ARIA pattern of its kind, so assistive technology hears a switch, a radio
// group and a text field.

export function Switch({ id, checked, label, disabled, onChange, keys }: { id: string; checked: boolean; label: string; disabled?: boolean; onChange: () => void; keys?: string | undefined }): ReactElement {
  return (
    <button id={id} type="button" role="switch" aria-checked={checked} aria-keyshortcuts={keys} disabled={disabled} className="switch" onClick={onChange}>
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      <span>{label}</span>
    </button>
  );
}

export type Choice<T extends string> = {
  value: T;
  label: string;
  detail?: string | undefined;
  disabled?: boolean;
};

/**
 * A radio group: one stop in the tab order, arrows move and choose at once (the APG radio group
 * pattern), as every setting applies at once. `layout` draws it as a list or as segments.
 */
export function RadioGroup<T extends string>({
  id,
  labelledBy,
  value,
  choices,
  layout,
  onChange,
}: {
  id: string;
  labelledBy: string;
  value: T | null;
  choices: Choice<T>[];
  layout: 'list' | 'segments';
  onChange: (value: T) => void;
}): ReactElement {
  const refs: RefObject<(HTMLButtonElement | null)[]> = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled: Choice<T>[] = choices.filter((c: Choice<T>): boolean => !c.disabled);
  const current: number = choices.findIndex((c: Choice<T>): boolean => c.value === value);
  const tabStop: number = current >= 0 && !choices[current]?.disabled ? current : choices.findIndex((c: Choice<T>): boolean => !c.disabled);

  function onKeyDown(event: KeyboardEvent, index: number): void {
    const forward: boolean = event.key === 'ArrowDown' || event.key === 'ArrowRight';
    const back: boolean = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
    if (!forward && !back && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    if (!enabled.length) return;
    const at: number = enabled.findIndex((c: Choice<T>): boolean => c.value === choices[index]?.value);
    const to: number = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 : (at + (forward ? 1 : -1) + enabled.length) % enabled.length;
    const choice: Choice<T> | undefined = enabled[to];
    if (!choice) return;
    refs.current[choices.indexOf(choice)]?.focus();
    if (choice.value !== value) onChange(choice.value);
  }

  return (
    <div id={id} role="radiogroup" aria-labelledby={labelledBy} className={layout === 'list' ? 'choice-list' : 'segments'}>
      {choices.map((choice: Choice<T>, index: number): ReactElement => (
        <button
          key={choice.value}
          ref={(el: HTMLButtonElement | null): void => {
            refs.current[index] = el;
          }}
          type="button"
          role="radio"
          aria-checked={choice.value === value}
          disabled={choice.disabled}
          tabIndex={index === tabStop ? 0 : -1}
          className={layout === 'list' ? 'choice' : 'segment'}
          data-radio-value={choice.value}
          onClick={(): false | void => choice.value !== value && onChange(choice.value)}
          onKeyDown={(event: KeyboardEvent<HTMLButtonElement>): void => onKeyDown(event, index)}
        >
          {layout === 'list' && <Check size={16} strokeWidth={1.75} className="choice-check" aria-hidden="true" />}
          <span className="min-w-0 flex-1">
            <span className="block truncate">{choice.label}</span>
            {choice.detail && <span className="block truncate text-small text-fg-3">{choice.detail}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

/**
 * A short text field that saves when it is left or Enter is pressed. A refused value stays as
 * typed beside its reason, and nothing changes until it is corrected; Escape puts the saved
 * value back (and a second Escape closes the sheet).
 */
export function TextField({
  id,
  value,
  label,
  labelledBy,
  inputMode,
  width,
  invalid,
  describedBy,
  disabled,
  placeholder,
  onCommit,
}: {
  id: string;
  value: string;
  label?: string;
  labelledBy?: string;
  inputMode?: 'decimal' | 'numeric' | 'text';
  width?: string;
  invalid?: boolean;
  describedBy?: string | undefined;
  disabled?: boolean;
  placeholder?: string;
  /** False when the value was refused: the field keeps what was typed beside its reason. */
  onCommit: (value: string) => Promise<boolean>;
}): ReactElement {
  const [draft, setDraft]: [string | null, Dispatch<SetStateAction<string | null>>] = useState<string | null>(null);
  const shown: string = draft ?? value;
  const commit = (): void => {
    if (draft === null) return;
    if (draft === value) return setDraft(null);
    const typed: string = draft;
    void onCommit(typed).then((ok: boolean): void => {
      if (ok) setDraft((now: string | null): string | null => (now === typed ? null : now));
    });
  };
  return (
    <input
      id={id}
      type="text"
      className="field"
      style={width ? { width } : undefined}
      value={shown}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      inputMode={inputMode}
      placeholder={placeholder}
      disabled={disabled}
      autoComplete="off"
      spellCheck={false}
      onChange={(event: ChangeEvent<HTMLInputElement, HTMLInputElement>): void => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>): void => {
        if (composing(event)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape' && draft !== null) {
          event.preventDefault();
          event.stopPropagation();
          setDraft(null);
        }
      }}
    />
  );
}

/**
 * A file name, cut at its end when there is no room, keeping its start. The
 * whole name shows on hover and, when cut, on focus.
 */
export function FileName({ name, className = '' }: { name: string; className?: string }): ReactElement {
  // The element is state, not a ref: once cut, the name is drawn again inside a tooltip trigger,
  // and the reading must follow the new element. A detached element is never read (it measures 0
  // and would say the name fits, which dropped the tooltip and focus of every long name).
  const [box, setBox]: [HTMLSpanElement | null, Dispatch<SetStateAction<HTMLSpanElement | null>>] = useState<HTMLSpanElement | null>(null);
  const [cut, setCut]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  useLayoutEffect((): (() => void) | undefined => {
    if (!box) return;
    const read = (): void => {
      if (box.isConnected) setCut(box.scrollWidth > box.clientWidth + 1);
    };
    read();
    const observer: ResizeObserver = new ResizeObserver(read);
    observer.observe(box);
    return (): void => observer.disconnect();
  }, [box, name]);
  const content: ReactElement = (
    <span ref={setBox} className={`filename ${className}`} tabIndex={cut ? 0 : undefined} aria-label={cut ? name : undefined} role={cut ? 'note' : undefined}>
      {name}
    </span>
  );
  if (!cut) return content;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={content} />
      <Tooltip.Portal container={tipLayer}>
        <Tooltip.Positioner sideOffset={6} className="z-(--z-tooltip)">
          <Tooltip.Popup className="tooltip tooltip-wide">{name}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/**
 * True while a scroll area holds more below what shows: its lower edge then fades (`scroll-cue`),
 * and nothing fades once the end is in view, so no row ever looks dimmed for no reason.
 */
export function useMoreBelow(): [(el: HTMLElement | null) => void, boolean] {
  // The element arrives through a callback ref: areas inside a dialog mount after the dialog does.
  const [el, setEl]: [HTMLElement | null, Dispatch<SetStateAction<HTMLElement | null>>] = useState<HTMLElement | null>(null);
  const [more, setMore]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  useLayoutEffect((): (() => void) | undefined => {
    if (!el) return;
    const read = (): void => setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    read();
    el.addEventListener('scroll', read, { passive: true });
    // After typing, read on the next frame: a state change inside the input event itself would
    // re-render the controlled field before React has taken the typed text, and lose it.
    const afterInput = (): number => requestAnimationFrame(read);
    el.addEventListener('input', afterInput);
    const resize: ResizeObserver = new ResizeObserver(read);
    resize.observe(el);
    const content: MutationObserver = new MutationObserver(read);
    content.observe(el, { childList: true, subtree: true, characterData: true });
    return (): void => {
      el.removeEventListener('scroll', read);
      el.removeEventListener('input', afterInput);
      resize.disconnect();
      content.disconnect();
    };
  }, [el]);
  return [setEl, more];
}

/**
 * A scrollbar the page draws for a scroll area, so it shows the same on every system and in every
 * picture (headless browsers and overlay scrollbars hide the system's at rest). Drag it to scroll;
 * the wheel and the keyboard scroll the area itself. Shown only while there is more than fits.
 */
export function ScrollThumb({ target }: { target: React.RefObject<HTMLElement | null> }): ReactElement | null {
  'use no memo';
  const [geo, setGeo] = useState<{ top: number; height: number; right: number } | null>(null);
  const drag: RefObject<{ y: number; scrollTop: number; ratio: number } | null> = useRef<{ y: number; scrollTop: number; ratio: number } | null>(null);
  useLayoutEffect((): (() => void) | undefined => {
    const el: HTMLElement | null = target.current;
    if (!el) return;
    const read = (): void => {
      const { scrollHeight, clientHeight, scrollTop, offsetTop, offsetLeft, offsetWidth }: HTMLElement = el;
      if (scrollHeight <= clientHeight + 1) return setGeo(null);
      const track: number = clientHeight - 8;
      const height: number = Math.max(24, (track * clientHeight) / scrollHeight);
      const parent: HTMLElement | null = el.offsetParent as HTMLElement | null;
      setGeo({ height, top: offsetTop + 4 + (track - height) * (scrollTop / (scrollHeight - clientHeight)), right: (parent?.clientWidth ?? 0) - offsetLeft - offsetWidth + 3 });
    };
    read();
    el.addEventListener('scroll', read, { passive: true });
    // After typing, read on the next frame: a state change inside the input event itself would
    // re-render the controlled field before React has taken the typed text, and lose it.
    const afterInput = (): number => requestAnimationFrame(read);
    el.addEventListener('input', afterInput);
    const resize: ResizeObserver = new ResizeObserver(read);
    resize.observe(el);
    const content: MutationObserver = new MutationObserver(read);
    content.observe(el, { childList: true, subtree: true, characterData: true });
    return (): void => {
      el.removeEventListener('scroll', read);
      el.removeEventListener('input', afterInput);
      resize.disconnect();
      content.disconnect();
    };
  }, [target]);
  if (!geo) return null;
  return (
    <span
      className="scroll-thumb"
      aria-hidden="true"
      style={{ top: geo.top, height: geo.height, right: geo.right }}
      onPointerDown={(event: PointerEvent<HTMLSpanElement>): void => {
        const el: HTMLElement | null = target.current;
        if (!el) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const track: number = el.clientHeight - 8;
        drag.current = { y: event.clientY, scrollTop: el.scrollTop, ratio: (el.scrollHeight - el.clientHeight) / Math.max(1, track - geo.height) };
      }}
      onPointerMove={(event: PointerEvent<HTMLSpanElement>): void => {
        let el: HTMLElement | null = target.current;
        if (!el || !drag.current) return;
        el.scrollTop = drag.current.scrollTop + (event.clientY - drag.current.y) * drag.current.ratio;
      }}
      onPointerUp={(): void => {
        drag.current = null;
      }}
    />
  );
}

export function Field({ label, id, children, error, errorId }: { label: string; id: string; children: ReactNode; error?: ReactNode; errorId?: string }): ReactElement {
  return (
    <div className="setting">
      <div id={id} className="setting-label">
        {label}
      </div>
      <div className="setting-body">{children}</div>
      {error && (
        <div id={errorId} className="setting-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
