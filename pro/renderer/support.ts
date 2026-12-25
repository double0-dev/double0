/** Where to get help, and the terms and privacy policy (Settings › General). */
export const SUPPORT_EMAIL = 'hello@double0.dev';
export const PRIVACY_URL = 'https://double0.dev/privacy';

/** Opens a web page or a mail draft in the system's app (main's external-links.ts allows both). */
export function openExternal(url: string): void {
  window.open(url);
}

export const openSupportMail = (): void => openExternal(`mailto:${SUPPORT_EMAIL}`);
