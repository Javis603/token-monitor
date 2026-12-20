import { messages, resolveLocale } from './i18n.mjs';

export function activate(ctx) {
  return { async mount(container, context) {
    let locale = resolveLocale(document.documentElement.lang), words = messages[locale];
    // Hosts from 0.88 support native credentials but may predate the UI kit.
    const { ui } = ctx;
    const labels = new Map();
    const legacy = (tag, className) => Object.assign(document.createElement(tag), { className });
    const noteNode = () => ui?.note() ?? legacy('p', 'settings-note');
    const group = () => ui?.settingsGroup() ?? legacy('div', 'cursor-settings-details-inner');
    const actionsNode = () => ui?.actions() ?? legacy('div', 'settings-actions');
    function action(key) {
      const button = ui?.button({ label: words[key] }) ?? legacy('button', 'settings-button');
      button.type = 'button';
      setText(button, key);
      return button;
    }
    function status() {
      if (ui) return ui.feedback();
      const node = noteNode();
      node.setAttribute('role', 'status');
      node.setAttribute('aria-live', 'polite');
      return node;
    }
    function row(title, control, stacked = false) {
      if (ui) return ui.settingsRow({ title, control, stacked });
      const label = legacy('label', stacked ? 'settings-field' : 'settings-item');
      title.className = stacked ? 'settings-field-label' : 'settings-item-text';
      label.append(title, control);
      return label;
    }
    function setText(node, key) {
      if (node.getAttribute('role') === 'status') {
        node.dataset.state = key === 'saving' ? 'loading' : ['saved', 'copied'].includes(key) ? 'success' : key ? 'error' : 'info';
      }
      if (key) labels.set(node, key); else labels.delete(node);
      node.textContent = key ? words[key] : '';
    }
    function updateWords() {
      const next = resolveLocale(document.documentElement.lang);
      if (next === locale) return false;
      locale = next; words = messages[locale];
      for (const [node, key] of labels) node.textContent = words[key];
      return true;
    }
    const root = group(); root.classList.add('openai-credit-preferences');
    if (!context.moduleId) {
      const note = noteNode();
      setText(note, 'management');
      root.append(note); container.append(root);
      return { update() { updateWords(); }, dispose() { root.remove(); } };
    }
    const addressLabel = document.createElement('span'); setText(addressLabel, 'billingUrl');
    const addressInput = ui?.input({ type: 'url', readOnly: true }) ??
      Object.assign(legacy('input', 'credential-input'), { type: 'url', readOnly: true });
    addressInput.value = 'https://platform.openai.com/settings/organization/billing/overview';
    addressInput.dataset.openaiUrl = '';
    addressInput.addEventListener('click', () => addressInput.select());
    const address = row(addressLabel, addressInput, true);
    const actionsLink = actionsNode();
    const copy = action('copyUrl'); copy.dataset.openaiCopy = '';
    const copyStatus = status(); copyStatus.hidden = true;
    copy.addEventListener('click', async () => {
      try {
        await ctx.app.copyText(addressInput.value);
        setText(copyStatus, 'copied');
      } catch (_) { setText(copyStatus, 'copyFailed'); }
      copyStatus.hidden = false;
    });
    actionsLink.append(copy);
    const guide = noteNode(); guide.dataset.openaiSetup = '';
    const codeValues = { '{request}': 'credit_grants', '{authorization}': 'Authorization', '{organizationHeader}': 'OpenAI-Organization' };
    function renderGuide() {
      guide.replaceChildren();
      ['step1', 'step2', 'step3', 'step4'].forEach((key, index) => {
        if (index) guide.append(document.createElement('br'));
        const number = document.createElement('strong'); number.textContent = `${index + 1}.`;
        guide.append(number, ' ');
        for (const part of words[key].split(/(\{\w+\})/)) {
          const value = codeValues[part];
          if (value) { const code = document.createElement('code'); code.textContent = value; guide.append(code); }
          else guide.append(part);
        }
      });
    }
    renderGuide();
    const note = noteNode();
    setText(note, 'credentialHelp');
    const instructions = group(); instructions.dataset.openaiInstructions = '';
    instructions.append(address, actionsLink, copyStatus, guide, note); root.append(instructions); container.append(root);
    const credentials = await ctx.native.credentials.mount(root, { moduleId: context.moduleId, onStateChange(state) { instructions.hidden = !state.editing; } });
    const title = document.createElement('span'); setText(title, 'label');
    const select = ui?.select({ options: [], disabled: true }) ?? document.createElement('select');
    select.dataset.openaiMode = ''; select.disabled = true;
    for (const value of ['bar', 'balance']) {
      const option = document.createElement('option'); option.value = value; setText(option, value); select.append(option);
    }
    const actions = actionsNode();
    const retry = action('retry'); retry.dataset.openaiRetry = ''; retry.hidden = true;
    const reload = action('reload'); reload.dataset.openaiReload = ''; reload.hidden = true;
    const feedback = status();
    actions.append(retry, reload); root.append(row(title, select), actions, feedback);
    let snapshot, disposed = false, busy = false, recoveryRequired = false, saveFailed = false;
    function sync() {
      select.disabled = busy || !snapshot || snapshot.readOnly || recoveryRequired;
      retry.hidden = !saveFailed; retry.disabled = busy;
      reload.disabled = busy; reload.hidden = !recoveryRequired;
    }
    async function load() {
      busy = true; sync();
      try { const value = await ctx.host.call('settings.get'); if (!disposed) { snapshot = value; select.value = value.values.displayMode ?? ''; setText(feedback, value.status === 'newer-schema' ? 'newerSettings' : value.status === 'invalid' ? 'invalidSettings' : undefined); recoveryRequired = false; saveFailed = false; } }
      catch (_) { if (!disposed) { setText(feedback, 'loadFailed'); recoveryRequired = true; } }
      finally { if (!disposed) { busy = false; sync(); } }
    }
    async function save() {
      if (busy || !snapshot || snapshot.readOnly || recoveryRequired || !select.value) return;
      if (select.value === snapshot.values.displayMode) { saveFailed = false; setText(feedback); sync(); return; }
      busy = true; saveFailed = false; setText(feedback, 'saving'); sync();
      try {
        const value = await ctx.host.call('settings.update', { schemaVersion: snapshot.schemaVersion, expectedRevision: snapshot.revision, patch: { displayMode: select.value } });
        if (!disposed) { snapshot = value; select.value = value.values.displayMode; setText(feedback, 'saved'); }
      } catch (error) { if (!disposed) { recoveryRequired = String(error?.message || error).includes('settings-conflict'); saveFailed = !recoveryRequired; setText(feedback, recoveryRequired ? 'conflict' : 'failed'); } }
      finally { if (!disposed) { busy = false; sync(); } }
    }
    select.addEventListener('change', () => void save());
    retry.addEventListener('click', () => void save());
    reload.addEventListener('click', () => void load());
    await load();
    return { update(next) { if (updateWords()) renderGuide(); return credentials.update(next); },
      hasUnsavedChanges: () => credentials.hasUnsavedChanges() || Boolean(snapshot && !snapshot.readOnly && select.value !== (snapshot.values.displayMode ?? '')),
      dispose() { disposed = true; credentials.dispose(); root.remove(); } };
  } };
}
