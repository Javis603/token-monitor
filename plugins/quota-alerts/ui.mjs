import { t, resolveLocale } from './i18n.mjs';

export function activate(ctx) {
  return {
    mount(container, context = {}) {
      // Keep the existing settings-only view usable on pre-kit hosts (0.82+).
      const { ui } = ctx;
      function styled(node, className) {
        node.className = [node.className, className].filter(Boolean).join(' ');
        return node;
      }
      const noteNode = () => styled(ui?.note() ?? document.createElement('p'), 'qa-note');
      const root = styled(ui?.settingsGroup() ?? document.createElement('section'), ui ? 'qa-settings' : 'qa-settings qa-legacy');
      const fields = styled(document.createElement('div'), 'qa-fields');
      const actions = styled(ui?.actions() ?? document.createElement('div'), ui ? 'qa-actions' : 'qa-actions settings-actions');
      const testInfo = document.createElement('details'); testInfo.className = 'qa-test-info';
      const testSummary = document.createElement('summary'); testInfo.append(testSummary);
      const controls = new Map(), labels = new Map(), notes = new Map();
      const state = styled(ui?.feedback() ?? document.createElement('p'), 'qa-state');
      const feedback = styled(ui?.feedback() ?? document.createElement('p'), 'qa-feedback');
      if (!ui) {
        state.setAttribute('role', 'status');
        feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
      }
      let feedbackKeys = [];
      function renderFeedback() {
        feedback.textContent = feedbackKeys.map(key => text(key)).join(' / ');
      }
      function report(kind, ...keys) {
        feedback.dataset.state = kind;
        feedbackKeys = keys;
        renderFeedback();
      }
      const permission = noteNode(), receipt = noteNode();
      const test = ui?.button({ disabled: true }) ?? document.createElement('button');
      test.type = 'button'; test.disabled = true; test.dataset.channel = 'os';
      let testing = false;
      let snapshot, latest = context.data, disposed = false, saving = false, saveTask = Promise.resolve();
      const pending = new Map();
      function field(name, type, parent) {
        const title = document.createElement('span');
        const toggle = type === 'checkbox';
        let input, label;
        if (ui) {
          input = toggle ? ui.switch({ disabled: true }) : ui.input({ type, min: 1, max: 99, step: 1, disabled: true });
          label = ui.settingsRow({ title, control: input });
        } else {
          label = styled(document.createElement('label'), toggle ? 'checkbox-label settings-item' : 'settings-item');
          title.className = 'settings-item-title settings-item-text';
          input = document.createElement('input');
          input.type = type; input.disabled = true;
          if (toggle) { input.setAttribute('role', 'switch'); input.className = 'qa-switch'; }
          else Object.assign(input, { min: '1', max: '99', step: '1' });
          label.append(title, input);
        }
        input.name = name;
        parent.append(styled(label, 'qa-setting')); controls.set(name, input); labels.set(name, title);
        input.addEventListener(type === 'checkbox' ? 'change' : 'blur', () => { void save(name); });
        if (type !== 'checkbox') input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); input.blur(); } });
      }
      function note(key, parent) { const node = noteNode(); notes.set(key, node); parent.append(node); }
      test.addEventListener('click', async () => {
        if (testing || disposed || !snapshot) return;
        testing = true; sync();
        try {
          await saveTask;
          if (disposed) return;
          report('loading', 'sending');
          const results = await ctx.backend.call('notification.test');
          if (!disposed) {
            const sent = results.length && results.every(r => r.status === 'submitted');
            const keys = results.map(r => r.status === 'failed' ? 'testFailed' : r.status);
            report(sent ? 'success' : 'error', ...(keys.length ? keys : ['testFailed']));
          }
        } catch (_) { if (!disposed) report('error', 'testFailed'); }
        finally { testing = false; if (!disposed) sync(); }
      });
      root.append(state, fields, actions, testInfo, permission, receipt);
      field('lowQuota', 'checkbox', fields); field('threshold', 'number', fields);
      field('recovery', 'checkbox', fields); note('recoveryHelp', fields);
      actions.append(test, feedback); note('testNotice', testInfo);
      container.append(root);
      const text = (key, args) => t(resolveLocale(document.documentElement.lang || latest?.locale), key, args);
      function sync() {
        for (const [name, input] of controls) {
          const value = pending.has(name) ? pending.get(name) : snapshot?.values[name];
          if (input.type === 'checkbox') { input.checked = value === true; input.setAttribute('aria-checked', String(input.checked)); }
          else if (document.activeElement !== input) input.value = value ?? '';
          input.disabled = testing || !snapshot;
        }
        test.disabled = testing || !snapshot;
      }
      function render(data = latest) {
        if (disposed) return; latest = data;
        for (const [key, node] of labels) node.textContent = text(key);
        for (const [key, node] of notes) node.textContent = text(key);
        renderFeedback();
        testSummary.textContent = text('testInfo');
        test.textContent = text('testOs');
        const active = data?.active || [];
        let stateKey = data?.state || 'starting';
        if (stateKey === 'monitoring') {
          if (data?.background !== true) stateKey = 'foregroundOnly';
          else if (active.length && data?.settings?.lowQuota) stateKey = 'low';
        }
        state.textContent = text(stateKey, { count: active.length, threshold: data?.settings?.threshold });
        permission.textContent = text(data?.background ? 'backgroundAllowed' : 'backgroundRequired');
        receipt.textContent = (data?.receipts || []).map(r => `${r.providerLabel} · ${text(`${r.channel}Channel`)}: ${text(r.status)}`).join(' / ');
      }
      function save(name) {
        if (disposed || testing || !snapshot) return;
        const input = controls.get(name);
        const value = input.type === 'checkbox' ? input.checked : Number(input.value);
        if (Object.is(value, pending.has(name) ? pending.get(name) : snapshot.values[name])) return;
        pending.set(name, value);
        if (!saving) saveTask = flush();
      }
      async function flush() {
        saving = true;
        let failed = false;
        // Keep controls usable through blur → click; serialize writes instead.
        report('loading', 'saving');
        try {
          while (!disposed && pending.size) {
            const [name, value] = pending.entries().next().value;
            if (!Object.is(value, snapshot.values[name])) {
              try {
                snapshot = await ctx.backend.call('preferences.update', { expectedRevision: snapshot.revision, patch: { [name]: value } });
              } catch (_) {
                failed = true;
                // Refresh conflicts without retrying the failed change.
                try { snapshot = await ctx.backend.call('preferences.get'); } catch { /* Keep the last confirmed snapshot. */ }
              }
            }
            // Preserve a newer edit made while this value was being saved.
            if (Object.is(pending.get(name), value)) pending.delete(name);
            if (!disposed) sync();
          }
          if (!disposed) report(failed ? 'error' : 'success', failed ? 'saveFailed' : 'saved');
        } finally { saving = false; if (!disposed) sync(); }
      }
      const language = new MutationObserver(() => render());
      language.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
      const unsubscribe = ctx.backend.subscribe(render); render();
      ctx.backend.call('preferences.get').then(value => { if (!disposed) { snapshot = value; sync(); } })
        .catch(() => { if (!disposed) report('error', 'loadFailed'); });
      ctx.backend.call('status').then(value => { if (!latest) render(value); }).catch(() => {});
      return {
        update(next) { render(next.data || latest); },
        hasUnsavedChanges: () => saving || [...controls].some(([name, input]) => snapshot && input.type !== 'checkbox' && String(snapshot.values[name]) !== input.value.trim()),
        dispose() { disposed = true; language.disconnect(); unsubscribe(); root.remove(); }
      };
    }
  };
}
