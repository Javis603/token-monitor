'use strict';

// How each vendor mark looks: brand colour, artwork files and the macOS
// widget's variant of the colour. One entry per mark id, in the order the
// appearance picker lists them (tracked clients first, in catalog order).
//
// A mark id is a tracked client, a model vendor that modelVendorFor() resolves
// to, or a limits provider — three domains that share one string and one mark,
// which is why this is its own table rather than a field on the client catalog
// or the limits registry. Labels normally come from the catalog; an explicit
// label keeps a model vendor distinct from the client sharing its id.
//
// Fields, all optional except `id`:
//   label        display name when it differs from the client catalog
//   color        brand colour; an entry with one is a vendor the appearance
//                picker lists and the user can override (the override keys are
//                persisted, so removing a colour drops a user's setting)
//   icon         artwork file stem in assets/icons when it is not the id
//   mask         file the renderer masks rows with, when it is not `icon`
//                (grok and xai swap artwork between the two)
//   trayIcon     file the tray rasterizes, when it is not `icon`
//   trayTemplateIcon  transparent artwork the macOS template tray uses when the
//                full-colour trayIcon has an opaque tile background
//   widgetColor  the widget's colour when it differs from `color`: the widget
//                paints bars on a dark surface, so deep brand colours are lifted
//   widgetInk    the mark is near-black, so the widget draws it in the adaptive
//                light ink instead of a colour that would vanish on dark
//
// Pure data, no DOM and no Node built-ins: the renderer loads it as a plain
// <script> after clientCatalog.js, and main requires it for the widget snapshot.
(function exposeVendorPresentation(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('./clientCatalog') : root?.TokenMonitorClientCatalog);
  if (node) module.exports = api;
  if (root) root.TokenMonitorVendorPresentation = api;
})(typeof window !== 'undefined' ? window : globalThis, function createVendorPresentationApi(clientCatalog) {
  const VENDOR_PRESENTATION = Object.freeze([
    { id: 'claude', color: '#cc7c5e', trayIcon: 'tray-claude' },
    { id: 'codex', color: '#49a3b0', trayIcon: 'tray-codex' },
    { id: 'opencode', color: '#000000', widgetInk: true },
    { id: 'hermes', color: '#d4af37', icon: 'hermes-agent' },
    { id: 'openclaw', color: '#ff4d4d' },
    { id: 'cursor', color: '#000000', widgetInk: true },
    { id: 'antigravity', color: '#4285f4' },
    { id: 'gemini', label: 'Gemini', color: '#4285f4' },
    { id: 'cline', color: '#9D4EDD', widgetColor: '#53616D' },
    { id: 'amp', color: '#F34E3F' },
    { id: 'droid', color: '#000000', widgetInk: true },
    { id: 'kimi', color: '#16191e', widgetInk: true },
    { id: 'qwen', color: '#615ced', widgetColor: '#7771F4' },
    { id: 'grok', color: '#000000', mask: 'xai', widgetInk: true },
    { id: 'copilot', color: '#000000', widgetInk: true },
    { id: 'pi', color: '#000000', widgetInk: true },
    { id: 'omp', color: '#ED4ABF' },
    { id: 'senpi', color: '#00D4FF' },
    { id: 'goose', color: '#FFFFFF' },
    { id: 'zed', color: '#4173e7', widgetColor: '#5C8BFF' },
    { id: 'kilo', color: '#F8F676' },
    { id: 'commandcode', color: '#8C4EDD', widgetColor: '#9D66E7' },
    { id: 'mimo', color: '#000000', icon: 'xiaomi', widgetInk: true },
    { id: 'muse', color: '#0866FF', icon: 'meta' },
    { id: 'zcode', color: '#000000', icon: 'zai', widgetInk: true },
    { id: 'kiro', color: '#9046FF', widgetColor: '#A66AFF' },
    { id: 'codebuddy', color: '#6C4DFF', widgetColor: '#8064FF' },
    { id: 'workbuddy', color: '#0DC8A5' },
    { id: 'proma', color: '#000000', widgetInk: true },
    { id: 'catpaw', color: '#00FFA2' },
    { id: 'qoder', color: '#2ADB5C' },
    { id: 'qodercn', color: '#2ADB5C' },
    { id: 'reasonix', color: '#4d6bfe' },
    { id: 'dsh', color: '#4d6bfe' },
    { id: 'cherrystudio', color: '#EA5E5D' },
    { id: 'lmstudio', color: '#6C5CE7', widgetColor: '#8074E8' },
    { id: 'unsloth', color: '#40B85A' },
    { id: 'devin', color: '#000000', widgetInk: true },
    { id: 'fx', color: '#000000', widgetInk: true },
    { id: 'mcode', color: '#f23f5d', icon: 'minimax' },
    { id: 'mistral', color: '#fa520f' },
    { id: 'prime-agent', color: '#000000', widgetInk: true },
    { id: 'jcode', color: '#000000', widgetInk: true },
    { id: 'junie', color: '#47E054' },
    { id: 'opencodereview', color: '#2BDE5E' },
    { id: 'raven', color: '#D99400' },
    { id: 'augment', color: '#1AA049' },
    // Not tracked clients: model vendors and limits providers. A vendor shares
    // the colour of the client it names (moonshot/kimi, zai/zaiteam, xai/grok).
    { id: 'openrouter', label: 'OpenRouter', color: '#6566F1' },
    { id: 'deepseek', label: 'DeepSeek', color: '#4d6bfe' },
    { id: 'ernie', label: 'ERNIE', color: '#167ADF' },
    { id: 'longcat', label: 'LongCat', color: '#29E154' },
    { id: 'xai', label: 'xAI', color: '#000000', mask: 'grok', widgetInk: true },
    { id: 'meta', label: 'Meta', color: '#1d65c1', widgetColor: '#4385DB' },
    { id: 'moonshot', label: 'Moonshot', color: '#16191e', widgetInk: true },
    { id: 'zai', label: 'GLM', color: '#000000', widgetInk: true },
    { id: 'zaiteam', label: 'GLM Team', color: '#000000', icon: 'zai', widgetInk: true },
    { id: 'cohere', label: 'Cohere', color: '#39594d', widgetColor: '#66937D' },
    { id: 'xiaomi', label: 'Xiaomi', color: '#000000', widgetInk: true },
    { id: 'minimax', label: 'MiniMax', color: '#f23f5d' },
    { id: 'doubao', label: 'Doubao', color: '#1E37FC', widgetColor: '#5064FF' },
    { id: 'hunyuan', label: 'Hunyuan', color: '#0053E0', widgetColor: '#277DE3' },
    { id: 'volcengine', label: 'Volcengine', color: '#006EFF', widgetColor: '#2A88FF' },
    { id: 'ollama', label: 'Ollama', color: '#888888', widgetInk: true },
    { id: 'trae', label: 'Trae CN', color: '#32F08C' },
    { id: 'alibaba', label: 'Alibaba Cloud', color: '#615CED', widgetColor: '#7771F4' },
    { id: 'stepfun', label: 'StepFun', color: '#000000', widgetInk: true },
    { id: 'nvidia', label: 'NVIDIA', color: '#74B71B' },
    { id: 'thinkingmachines', label: 'Thinking Machines', color: '#000000', widgetInk: true },
    { id: 'typesafe', label: 'TypeSafe', color: '#000000', widgetInk: true },
    { id: 'notion', label: 'Notion AI', color: '#FFFFFF' },
    { id: 'manus', label: 'Manus', color: '#FFFFFF' },
    { id: 'hark', label: 'Hark', color: '#1C1C1C', widgetInk: true },
    { id: 'opendesign', label: 'OpenDesign', color: '#FFFFFF' },
    { id: 'vercel', label: 'Vercel', color: '#FFFFFF' },
    { id: 'deeprelay', label: 'DeepRelay', color: '#121418', icon: 'deeprelay-mark', mask: 'deeprelay-mark', trayIcon: 'deeprelay', trayTemplateIcon: 'deeprelay-mark', widgetInk: true },
    { id: 'thirdparty', label: 'Third-party APIs', color: '#8090A6' },
    // Marks without a colour of their own. Factory is the limits provider for
    // the Droid client and borrows its mark; the relays only ever appear as a
    // Limits row.
    { id: 'factory', icon: 'droid', widgetInk: true },
    { id: 'newapi' },
    { id: 'sub2api' }
  ].map((entry) => Object.freeze(entry)));

  // A client can use different artwork from the model vendor sharing its
  // accounting id. The colour stays shared, and neither identity is renamed.
  const CLIENT_PRESENTATION = Object.freeze({
    gemini: Object.freeze({ icon: 'gemini-cli' })
  });

  // What an id with no entry, or an unrecognised model, is painted with.
  const DEFAULT_VENDOR_COLOR = '#6ab4f0';

  const byId = new Map(VENDOR_PRESENTATION.map((entry) => [entry.id, entry]));
  const clientLabels = clientCatalog?.CLIENT_LABELS || {};

  // The vendors the appearance picker lists, in order.
  const VENDOR_IDS = Object.freeze(VENDOR_PRESENTATION.filter((entry) => entry.color).map((entry) => entry.id));

  const VENDOR_LABELS = Object.freeze({
    ...Object.fromEntries(VENDOR_IDS.map((id) => [id, byId.get(id).label || clientLabels[id]])),
    default: 'Default'
  });

  // Every id that has a mark. Limits rows can show all of them; usage rows only
  // ever carry the coloured ones.
  const MARK_IDS = Object.freeze(VENDOR_PRESENTATION.map((entry) => entry.id));

  function iconFile(entry) {
    return entry.icon || entry.id;
  }

  const ROW_ICON_MASKS = Object.freeze(Object.fromEntries(
    VENDOR_PRESENTATION.map((entry) => [entry.id, entry.mask || iconFile(entry)])
  ));

  // A fresh, mutable map: the renderers apply the user's vendor-colour
  // overrides onto it in place.
  function vendorColors() {
    return {
      ...Object.fromEntries(VENDOR_IDS.map((id) => [id, byId.get(id).color])),
      default: DEFAULT_VENDOR_COLOR
    };
  }

  function modelVendorFor(model) {
    const name = String(model || '').toLowerCase();
    if (/^(cursor-)?auto$/.test(name)) return 'cursor';
    if (/(?:^\s*|[/])ernie(?:[-_.:\s][^/]*)?$/.test(name)) return 'ernie';
    if (/claude|anthropic|sonnet|opus|haiku/.test(name)) return 'claude';
    if (/gpt|openai|codex|^o[134](?:-|$)|o[134]-(mini|pro|preview)|chatgpt/.test(name)) return 'codex';
    if (/gemini|gemma|google/.test(name)) return 'gemini';
    if (/grok|xai/.test(name)) return 'xai';
    if (/deepseek/.test(name)) return 'deepseek';
    if (/nemotron|nvidia/.test(name)) return 'nvidia';
    if (/llama|meta|(?:^|[^a-z0-9])muse-(?:spark|wonder|glimmer|image|voice)(?:-|$)/.test(name)) return 'meta';
    if (/mistral|mixtral|codestral/.test(name)) return 'mistral';
    if (/qwen|qwq|qvq|qmodel/.test(name)) return 'qwen';
    // Kimi's coding-plan catalog also serves bare `k2`/`k3` ids with no `kimi`
    // prefix (`k3`, `k3-256k`), which the name alternatives cannot see. The
    // delimited-token alternative mirrors Tokscale's provider identity, and the
    // two `-agent` ids stay explicit because their suffix is alphanumeric.
    // Kept inside the same pattern — the widget copies these regexes verbatim
    // (tests/electron/widgetVendorParity.test.js), so a `||` second test would
    // drift the two resolvers apart.
    if (/kimi|moonshot|k2d6-agent|k3-agent|(?:^|[^a-z0-9])k[23](?:[^a-z0-9]|$)/.test(name)) return 'kimi';
    if (/chatglm|\bglm-|\bzai\b|z\.ai|zhipu/.test(name)) return 'zai';
    if (/cohere|command-r/.test(name)) return 'cohere';
    if (/mimo|xiaomi/.test(name)) return 'xiaomi';
    if (/minimax|\babab/.test(name)) return 'minimax';
    if (/doubao|\bseed(?:-|$)/.test(name)) return 'doubao';
    if (/longcat/.test(name)) return 'longcat';
    if (/stepfun|step-/.test(name)) return 'stepfun';
    if (/hy\d|hunyuan/.test(name)) return 'hunyuan';
    if (/^swe[-_]|devin|cognition/.test(name)) return 'devin';
    // Inkling (Thinking Machines Lab): bare ids like `inkling-2-small`, plus the
    // OpenRouter vendor prefix. `thinking[ -]?machines` cannot catch `-thinking`
    // model suffixes — it requires "machines" to follow.
    if (/inkling|thinking[ -]?machines/.test(name)) return 'thinkingmachines';
    if (/^big-pickle$/.test(name)) return 'opencode'; // OpenCode Zen stealth model — no vendor hint in the name
    return null;
  }

  function trayIconFile(id, options = {}) {
    const entry = CLIENT_PRESENTATION[id] || byId.get(id);
    if (!entry) return id;
    if (options.template === true && entry.trayTemplateIcon) return entry.trayTemplateIcon;
    return entry.trayIcon || iconFile(entry);
  }

  // What the macOS widget needs to paint a mark, written into its snapshot so
  // the Swift side keeps no table of its own. Entries that would only restate
  // the defaults (colour `default`, artwork named after the id) are left out.
  function widgetVendorPalette() {
    const palette = { default: { color: DEFAULT_VENDOR_COLOR } };
    for (const entry of VENDOR_PRESENTATION) {
      const style = {};
      if (entry.widgetInk) style.ink = true;
      else if (entry.widgetColor || entry.color) style.color = entry.widgetColor || entry.color;
      if (iconFile(entry) !== entry.id) style.icon = iconFile(entry);
      const client = CLIENT_PRESENTATION[entry.id];
      if (client) {
        style.modelIcon = iconFile(entry);
        style.icon = client.icon;
      }
      if (Object.keys(style).length) palette[entry.id] = style;
    }
    return palette;
  }

  return {
    CLIENT_PRESENTATION,
    DEFAULT_VENDOR_COLOR,
    MARK_IDS,
    ROW_ICON_MASKS,
    VENDOR_IDS,
    VENDOR_LABELS,
    VENDOR_PRESENTATION,
    trayIconFile,
    vendorColors,
    modelVendorFor,
    widgetVendorPalette
  };
});
