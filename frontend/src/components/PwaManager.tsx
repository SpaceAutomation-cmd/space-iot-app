'use client';

/**
 * Installable SpaceIoT app (PWA): registers public/sw.js (an offline page only; it never handles /api/,
 * /socket.io/, /ground-monitoring/ or cross-origin traffic), and offers a dismissible
 * "Install SpaceIoT App" banner when the browser supports it, or a one-line "Add to Home Screen" hint
 * on iOS Safari. Hidden when already installed (display-mode: standalone) or once dismissed.
 */
import { useCallback, useEffect, useState } from 'react';
import { Download, Share, X } from 'lucide-react';
import {
  SERVICE_WORKER_URL, canRegisterServiceWorker, installBanner, isIosSafari, isStandaloneDisplay,
  rememberInstallDismissed, wasInstallDismissed,
} from '@/lib/pwa';

/** The non-standard Chromium install event. */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function PwaManager() {
  const [promptEvent, setPromptEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [standalone, setStandalone] = useState(true); // assume installed until checked: nothing flashes on load
  const [dismissed, setDismissed] = useState(true);
  const [iosSafari, setIosSafari] = useState(false);

  // Service worker registration, once the page has loaded (never delays first paint).
  useEffect(() => {
    if (!canRegisterServiceWorker(window.location, 'serviceWorker' in navigator)) return;
    const register = () => {
      navigator.serviceWorker
        .register(SERVICE_WORKER_URL, { scope: '/', updateViaCache: 'none' })
        .catch(() => undefined); // the app works the same without it
    };
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
    return () => window.removeEventListener('load', register);
  }, []);

  // Install state.
  useEffect(() => {
    const media = window.matchMedia?.('(display-mode: standalone)');
    const update = () => setStandalone(isStandaloneDisplay(!!media?.matches, (navigator as Navigator & { standalone?: boolean }).standalone));
    update();
    setDismissed(wasInstallDismissed(safeStorage()));
    setIosSafari(isIosSafari(navigator.userAgent, navigator.platform, navigator.maxTouchPoints));

    const onPrompt = (event: Event) => {
      event.preventDefault(); // show our own banner instead of the browser's mini-infobar
      setPromptEvent(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setPromptEvent(null);
      setStandalone(true);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    media?.addEventListener?.('change', update);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
      media?.removeEventListener?.('change', update);
    };
  }, []);

  const dismiss = useCallback(() => {
    rememberInstallDismissed(safeStorage());
    setDismissed(true);
  }, []);

  const install = useCallback(async () => {
    const event = promptEvent;
    if (!event) return;
    setPromptEvent(null); // a prompt event can be used only once
    try {
      await event.prompt();
      const choice = await event.userChoice;
      if (choice.outcome === 'dismissed') dismiss();
    } catch {
      /* the browser refused to show the prompt */
    }
  }, [promptEvent, dismiss]);

  const banner = installBanner({ standalone, dismissed, canPrompt: !!promptEvent, iosSafari });
  if (banner === 'none') return null;

  return (
    <div className="pwa-banner fixed inset-x-0 bottom-0 z-[60] flex justify-center px-3 pointer-events-none" role="region" aria-label="Install SpaceIoT">
      <div className="pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-2xl border border-border/60 bg-card/95 px-3 py-2.5 shadow-2xl backdrop-blur-xl">
        {banner === 'install' ? (
          <>
            <Download className="h-4 w-4 shrink-0 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            <p className="min-w-0 flex-1 text-sm text-foreground">Get SpaceIoT on your home screen.</p>
            <button
              type="button"
              onClick={() => void install()}
              className="shrink-0 rounded-xl btn-primary bg-brand-600 px-3 py-2 text-sm font-semibold text-white hover:bg-brand-500"
            >
              Install SpaceIoT App
            </button>
          </>
        ) : (
          <>
            <Share className="h-4 w-4 shrink-0 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            <p className="min-w-0 flex-1 text-sm text-foreground">Install SpaceIoT: tap Share → Add to Home Screen.</p>
          </>
        )}
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss"
          className="shrink-0 rounded-lg p-2 text-muted-foreground hover:bg-muted/50 hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
