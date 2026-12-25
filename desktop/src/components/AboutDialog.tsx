import type { ReactElement } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import config from '../../app.config.json';

export function AboutDialog({ open, onOpenChange, version, onNotices }: { open: boolean; onOpenChange: (open: boolean) => void; version: string; onNotices: () => void }): ReactElement {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="scrim dialog-scrim" />
        <Dialog.Popup className="dialog" data-about="">
          <Dialog.Title className="text-subhead font-semibold">About {config.productName}</Dialog.Title>
          <Dialog.Description className="mt-2 text-fg-2">
            {config.productName} {version} records one take at a time to a 24-bit WAV file and never replaces a file.
          </Dialog.Description>
          {/* The speech models' credits (CC BY 4.0 asks for them); Third-party notices has their sources and license links. */}
          <p className="mt-3 text-fg-2" data-credits="">
            Your words come from two NVIDIA speech models, as converted by handy-computer: Nemotron 3.5 ASR Streaming 0.6B while you record (OpenMDW 1.1 license) and Parakeet TDT 0.6B v3 for each take&rsquo;s second pass (CC BY 4.0 license). Third-party notices lists their sources.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={onNotices}>
              Third-party notices
            </button>
            <Dialog.Close className="btn btn-secondary">Close</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
