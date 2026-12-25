import type { ReactElement } from 'react';
import config from '../../app.config.json';
import type { Platform } from '../bridge';

// The page draws the title bar; the system keeps its own window buttons over it on every system
// (caption buttons on Windows, traffic lights on macOS, the buttons the desktop's layout names on
// Linux). The bar lays itself out inside env(titlebar-area-*), which the shell reports, so it
// never needs to know which side the buttons are on. It holds the app's name and where the take
// stands, in a word or two; the rest of the bar is for dragging the window.

/** The app icon's artwork, small: a ring with a dot. Grey at rest; the dot turns red while a take records. */
function Mark({ live }: { live: boolean }): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="flex-none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.3" className="text-fg-3" />
      <circle cx="8" cy="8" r="3.4" fill="currentColor" className={live ? 'text-accent' : 'text-fg-3'} />
    </svg>
  );
}

export function TitleBar({ status, live, platform }: { status: string; live: boolean; platform: Platform }): ReactElement {
  return (
    <header className="titlebar" data-platform-bar={platform}>
      <Mark live={live} />
      <h1 className="flex-none font-medium text-fg">{config.productName}</h1>
      <span className="titlebar-status" data-status={status} aria-live="polite">
        {live && <span className="live-dot" aria-hidden="true" />}
        <span className="truncate">{status}</span>
      </span>
    </header>
  );
}
