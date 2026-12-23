/**
 * PWA helpers for components/PwaManager.tsx: where the service worker may register, standalone and iOS
 * Safari detection, and the install-banner dismissal stored in localStorage. Pure functions, so
 * tests/pwa.test.mjs can check them without a browser.
 */

export const SERVICE_WORKER_URL = '/sw.js';
export const INSTALL_DISMISSED_KEY = 'spaceiot.pwa.installDismissed';

/** A service worker only registers in a secure context: HTTPS, or localhost for local testing. */
export function canRegisterServiceWorker(loc: { protocol: string; hostname: string }, hasServiceWorker: boolean): boolean {
  if (!hasServiceWorker) return false;
  if (loc.protocol === 'https:') return true;
  return loc.protocol === 'http:' && (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1' || loc.hostname === '[::1]');
}

/** Already running as an installed app (Android / desktop display-mode, or iOS home-screen launch). */
export function isStandaloneDisplay(matchesStandalone: boolean, navigatorStandalone: boolean | undefined): boolean {
  return matchesStandalone || navigatorStandalone === true;
}

/**
 * iOS / iPadOS Safari, where "Add to Home Screen" is the only install route (no beforeinstallprompt).
 * iPadOS reports a Mac user agent, so a touch-capable "MacIntel" counts as iOS. Chrome, Firefox, Edge,
 * Opera and in-app browsers on iOS cannot install a web app, so they are excluded.
 */
export function isIosSafari(userAgent: string, platform = '', maxTouchPoints = 0): boolean {
  const ios = /iPhone|iPad|iPod/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
  if (!ios) return false;
  if (!/Safari/i.test(userAgent)) return false;
  return !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|YaBrowser|DuckDuckGo|FBAN|FBAV|Instagram|Line\//i.test(userAgent);
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export function wasInstallDismissed(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return false; // storage blocked (private mode): just show the banner
  }
}

export function rememberInstallDismissed(storage: StorageLike | null | undefined): void {
  try {
    storage?.setItem(INSTALL_DISMISSED_KEY, '1');
  } catch {
    /* storage blocked: the banner comes back next visit */
  }
}

export type InstallBanner = 'none' | 'install' | 'ios-hint';

/** Which banner to show: never when installed or dismissed; the install button when the browser offers it. */
export function installBanner(state: { standalone: boolean; dismissed: boolean; canPrompt: boolean; iosSafari: boolean }): InstallBanner {
  if (state.standalone || state.dismissed) return 'none';
  if (state.canPrompt) return 'install';
  if (state.iosSafari) return 'ios-hint';
  return 'none';
}
