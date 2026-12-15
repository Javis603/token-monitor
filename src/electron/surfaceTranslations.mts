import i18n from './renderer/i18n.js';

type Target = Pick<Electron.WebContents, 'send'>;
type Surface = { appearance?: { language?: string; fontContext?: { locale?: string } } };

// WebContents can survive a reload. Each ready event starts a new document,
// even if its settings and current stats are identical to the previous ones.
const documents = new WeakMap<Target, { preferred: string; sent?: string }>();

export function surfaceReady(target: Target, languages?: unknown) {
  documents.set(target, { preferred: i18n.resolveLocale('auto', languages) });
}

// Send the dictionary alongside the first paint, outside the stats payload
// and its deduplication key. A single string avoids bridging thousands of
// individual properties through the sandbox on each language change.
export function sendSurfaceRender(target: Target, channel: 'edgeDock:render' | 'topNotch:render', payload: Surface) {
  const doc = documents.get(target);
  const appearance = payload.appearance;
  const locale = appearance?.fontContext?.locale || i18n.resolveLocale(appearance?.language, doc?.preferred);
  if (doc?.sent === locale) {
    target.send(channel, payload);
    return;
  }
  const messages = i18n.MESSAGES[locale];
  const dictionary = locale === 'en' ? messages : { ...i18n.MESSAGES.en, ...messages };
  target.send(channel, payload, JSON.stringify([locale, dictionary]));
  if (doc) doc.sent = locale;
}
