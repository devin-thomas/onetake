import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import config from '../app.config.json';
import { App } from './App';
import { boot, desktop, platform } from './desktop';
import { startSession } from './state/session';
import { installWindowTracking } from './state/modality';
import { setShortcutPlatform } from './state/shortcuts';
import { configureStorage } from './state/storage';
import './styles/app.css';

installWindowTracking();
document.title = config.productName;
// The stylesheet reads this for the title bar's inset and nothing else; the
// shortcut labels read it through setShortcutPlatform.
document.documentElement.dataset['platform'] = platform;
setShortcutPlatform(platform);

// The first frame is drawn from what the shell already holds (the saved cue, the system, the
// tool's status and the settings as they were last time); nothing waits on the tool before it.
configureStorage(desktop.saveState.bind(desktop), boot.stored);
startSession(desktop, boot);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App boot={boot} desktop={desktop} platform={platform} />
  </StrictMode>,
);
