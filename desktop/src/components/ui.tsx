import { Tooltip, type TooltipRootChangeEventDetails } from '@base-ui/react/tooltip';
import { createRef, type ReactElement, type ReactNode, type RefObject } from 'react';

export function Kbd({ children }: { children: ReactNode }): ReactElement {
  return <kbd className="kbd">{children}</kbd>;
}

export function Spinner(): ReactElement {
  return <span className="spinner" aria-hidden="true" />;
}

/** Where tooltips are drawn: a layer inside the window's main landmark (App.tsx). */
export const tipLayer: RefObject<HTMLDivElement | null> = createRef<HTMLDivElement>();

/** A tooltip. `keys` shows the control's shortcut after the label. */
export function Tip({ label, keys, children }: { label: ReactNode; keys?: string[]; children: ReactElement<Record<string, unknown>> }): ReactElement {
  return (
    // Opened by hover, not by focus: focus moves to a button on its own in OneTake (Keep in Review,
    // a problem's filled button), and a tooltip that came with it covered what sits above. Keys
    // stay visible in the palette and in each control's aria-keyshortcuts.
    <Tooltip.Root
      onOpenChange={(open: boolean, details: TooltipRootChangeEventDetails): void => {
        if (open && details.reason === 'trigger-focus') details.cancel();
      }}
    >
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal container={tipLayer}>
        <Tooltip.Positioner sideOffset={6} className="z-(--z-tooltip)">
          <Tooltip.Popup className="tooltip">
            {label}
            {keys && (
              <span className="ml-2 inline-flex gap-1" aria-hidden="true">
                {keys.map((key: string): ReactElement => (
                  <kbd key={key} className="tooltip-key">
                    {key}
                  </kbd>
                ))}
              </span>
            )}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

const timeFormat: Intl.DateTimeFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });

export function formatTime(at: number): string {
  return timeFormat.format(at);
}
