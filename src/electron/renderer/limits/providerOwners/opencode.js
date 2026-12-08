'use strict';
(function expose(root, factory) {
 if (typeof module === 'object' && module.exports) module.exports = { create: factory };
 if (root) root.TokenMonitorOpencodeAccountOwner = { create: factory };
})(typeof window !== 'undefined' ? window : null, /**
 * @param {{document: Document, window: Window & any, initial: object,
 * getSettings: () => object, getAccountContext: () => object,
 * preserveScroll: Function, localProviderStatuses: Function, [capability: string]: any}} host
 * Named host callbacks compose provider state with shared settings publication.
 * The owner retains login/cancellation and editor generations across repaints.
 */ function create(host) {
  let accountList;
  let profileLoadFailed = false;
  let editor;
  const {
    document, window, setAccountGroupExpanded, isSettingsSurfaceVisible, renderAccountShellError,
    accountProfileRequests, t, renderSettingsSummaries, setAccountShellError, accountShellApi, accountProfileSaves
  } = host;
  const state = { opencodeProfileCount: host.initial.opencodeProfileCount };
  Object.defineProperty(state, 'settings', { get: host.getSettings });

  function setOpencodeCookieExpanded(expanded) {
    setAccountGroupExpanded('opencode', expanded, 'opencodeCookieExpanded');
  }

  function credentialKinds(profile) {
    return [
      ...(profile.hasApiKey ? ['api'] : []),
      ...(profile.hasCookie ? ['cookie'] : []),
      ...(profile.usesAmbientKey ? ['ambient'] : [])
    ];
  }

  function credentialLabel(kind) {
    return t(kind === 'cookie' ? 'settings.opencode.kindCookie'
      : kind === 'ambient' ? 'settings.opencode.ambientName' : 'settings.opencode.kindApi');
  }

  function renderOpenCodeProfiles() {
    if (!isSettingsSurfaceVisible()) return;
    const listEl = document.getElementById('opencodeProfileList');
    if (!listEl) return;
    renderAccountShellError('opencode');
    const api = window.tokenMonitor.opencode;
    const isCurrent = accountProfileRequests.begin('opencode');
    return api.getProfiles().then(result => {
      if (!isCurrent() || !isSettingsSurfaceVisible() || document.getElementById('opencodeProfileList') !== listEl) return;
      const { profiles, hasEnvVar, environmentAccountKey = '', hasAmbientKey, ambientEnabled = true, ambientAccountKey } = result;
      const entries = Object.entries(profiles);

      if (!accountList) {
        const container = document.createElement('div');
        listEl.before(container);
        accountList = window.TokenMonitorLegacyAccountList.create({
          document, provider: 'opencode', label: host.providerLabel || 'OpenCode', container, t, bridge: window.tokenMonitor,
          getContext: host.getAccountContext, preserveScroll: host.preserveScroll,
          busy: () => editor?.busy(),
          add: () => editor?.open(),
          edit: account => editor?.open(account),
          replaceLabelKey: account => account.source === 'ambient' ? 'settings.opencode.nameAmbient'
            : account.credentialKinds?.every(kind => kind === 'ambient') ? 'settings.opencode.showCredentials' : undefined,
          editor: {
            nodes: ['opencodeAddDetails'], submit: 'opencodeCookieSubmit', visibility: 'opencodeAddDetails',
            cancel: () => editor?.close()
          },
          enabled: (account, value) => account.source === 'ambient'
            ? api.setAmbientEnabled(value) : api.setProfileEnabled(account.profileName, value),
          remove: account => api.deleteProfile(account.profileName),
          changed: () => {}, refresh: renderOpenCodeProfiles,
          readings: () => host.localProviderStatuses('opencode'),
          sourceLabel: (account, reading) => account.source === 'ambient' ? t('settings.limits.sources.file')
            : account.source === 'environment' ? t('settings.limits.sources.env')
              : reading?.source === 'web' ? t('settings.limits.sources.web')
                : reading?.source === 'api' ? t('settings.limits.sources.apiKey') : '',
          detailText: account => account.ambientStale ? t('settings.opencode.needsRebind') : '',
          status: {
            element: () => document.getElementById('opencodeCookieStatus'),
            empty: () => t('settings.opencode.statusNotSet'),
            active: () => !profileLoadFailed
          }
        });
      }
      const empty = entries.length === 0 && !hasEnvVar && !hasAmbientKey;
      listEl.classList.toggle('hidden', !empty);
      listEl.textContent = empty ? t('settings.opencode.emptyList') : '';
      profileLoadFailed = false;
      state.opencodeProfileCount = entries.length + (hasAmbientKey ? 1 : 0);
      // The shared list uses the same quota readings as the provider card.
      accountList.update([
        ...(hasAmbientKey ? [{
          id: 'ambient:', source: 'ambient', accountKey: ambientAccountKey, ambientAccountKey,
          accountName: t('settings.opencode.ambientName'), enabled: ambientEnabled, removable: false
        }] : []),
        ...entries.map(([name, profile]) => ({
          id: `profile:${name}`, profileName: name, accountKey: profile.accountKey,
          accountKeyAliases: profile.accountKeyAliases, accountName: name, enabled: profile.enabled,
          credentialKinds: credentialKinds(profile), ambientStale: profile.ambientStale
        })),
        ...(environmentAccountKey ? [{
          id: 'environment', source: 'environment', accountKey: environmentAccountKey,
          enabled: true, canPause: false, removable: false
        }] : [])
      ], host.localProviderStatuses('opencode'));
      renderSettingsSummaries();
    }).catch(() => {
      if (!isCurrent() || !isSettingsSurfaceVisible()) return;
      profileLoadFailed = true;
      accountShellApi.render({
        status: document.getElementById('opencodeCookieStatus'),
        statusText: t('settings.opencode.connectFailed')
      });
    });
  }

  function opencodeSaveErrorText(result) {
    if (['ambientKeyClaimed', 'ambientKeyChanged', 'mergeTargetChanged', 'credentialMissing'].includes(result?.code)) {
      return t(`settings.opencode.${result.code}`);
    }
    if (result?.credentialConflict) {
      return t('settings.opencode.credentialConflict', { kind: credentialLabel(result.kind) });
    }
    return result?.error || t('settings.opencode.saveFailedShort');
  }

  function opencodeMergeOffer(button, confirm) {
    let revision = 0;
    let pending = '';
    button.addEventListener('click', () => {
      if (pending !== '') confirm(pending);
    });
    return {
      // Captured before the await, compared after it.
      revision: () => revision,
      stale: (at) => at !== revision,
      withdraw: () => {
        revision += 1;
        pending = '';
        button.classList.add('hidden');
      },
      offer: (at, name, label) => {
        if (at !== revision) return;
        pending = name;
        button.textContent = label;
        button.classList.remove('hidden');
      }
    };
  }

  function setupEditor() {
    const element = id => document.getElementById(id);
    const details = element('opencodeAddDetails');
    const nameInput = element('opencodeProfileName');
    const kindSelect = element('opencodeCredentialKind');
    const kindOptions = new Map([...kindSelect.options].map(option => [option.value, option]));
    const apiInput = element('opencodeApiKeyInput');
    const cookieInput = element('opencodeCookieInput');
    const browser = element('opencodeOpenBrowser');
    const help = element('opencodeDetectedKeyNote');
    const management = element('opencodeCredentialManagement');
    const managementRows = element('opencodeCredentialRows');
    const submitButton = element('opencodeCookieSubmit');
    const mergeButton = element('opencodeCredentialMerge');
    const api = window.tokenMonitor.opencode;
    let account;
    let commitMerge;
    let pending = false;
    const offer = opencodeMergeOffer(mergeButton, () => commitMerge());
    const show = (node, visible) => node.classList.toggle('hidden', !visible);
    const report = message => setAccountShellError('opencode', message);
    const withdraw = () => {
      offer.withdraw();
      commitMerge = undefined;
    };
    const fieldFor = kind => kind === 'api' ? apiInput : kind === 'cookie' ? cookieInput : null;
    const mergeOptions = mergeTarget => mergeTarget ? { merge: true, mergeTarget } : { merge: false };

    function showKind() {
      const kind = kindSelect.value;
      show(element('opencodeApiFields'), kind === 'api');
      show(element('opencodeCookieFields'), kind === 'cookie');
      show(element('opencodeBrowserActions'), Boolean(fieldFor(kind)));
      show(submitButton, Boolean(kind));
      show(help, kind === 'ambient');
      browser.dataset.i18n = kind === 'cookie' ? 'settings.opencode.openBrowser' : 'settings.opencode.openBrowserKeys';
      browser.textContent = t(browser.dataset.i18n);
      apiInput.value = '';
      cookieInput.value = '';
      report('');
      withdraw();
    }

    function close() {
      show(details, false);
      nameInput.value = '';
      apiInput.value = '';
      cookieInput.value = '';
      account = undefined;
      managementRows.replaceChildren();
      report('');
      withdraw();
    }

    function open(target) {
      account = target;
      const savedKinds = target?.credentialKinds || [];
      // A detected key can only be named from its own row, while it is unclaimed.
      const kinds = !target ? ['api', 'cookie'] : target.source === 'ambient' ? ['ambient']
        : savedKinds.filter(kind => kind !== 'ambient');
      kindSelect.replaceChildren(...kinds.map(kind => {
        const option = kindOptions.get(kind);
        option.textContent = credentialLabel(kind);
        return option;
      }));
      kindSelect.value = kinds[0] || '';
      show(element('opencodeCredentialKindRow'), kinds.length > 1);
      show(element('opencodeAccountsNote'), !target);
      show(element('opencodeApiHint'), !target);
      nameInput.value = target?.profileName || '';
      nameInput.readOnly = Boolean(target?.profileName);
      show(management, Boolean(target?.profileName));
      management.open = kinds.length === 0;
      managementRows.replaceChildren();
      if (target?.profileName) {
        const name = target.profileName;
        managementRows.append(managementRow(name, null, t('settings.opencode.profileName')));
        if (savedKinds.length > 1) {
          for (const kind of savedKinds) managementRows.append(managementRow(name, kind, credentialLabel(kind)));
        }
      }
      showKind();
      show(details, true);
      // The saved name identifies the target. Start where a replacement is typed.
      const focus = !kinds.length ? managementRows.querySelector('.credential-name-input')
        : !nameInput.readOnly ? nameInput : kinds.length > 1 ? kindSelect
          : fieldFor(kindSelect.value) || submitButton;
      focus?.focus();
    }

    async function run(button, action) {
      try {
        return await accountProfileSaves.run('opencode', button, async () => {
          pending = true;
          try {
            return await action();
          } finally {
            pending = false;
          }
        });
      } finally {
        // The profile refresh can rebuild account actions while the save is busy.
        accountList?.refreshReadings();
      }
    }

    function runInline(button, action) {
      return run(submitButton, async () => {
        button.setAttribute('aria-disabled', 'true');
        const inputs = [apiInput, cookieInput, ...managementRows.querySelectorAll('input')];
        for (const input of inputs) input.readOnly = true;
        kindSelect.disabled = true;
        try {
          return await action();
        } finally {
          for (const input of inputs) input.readOnly = false;
          kindSelect.disabled = false;
          button.removeAttribute('aria-disabled');
        }
      });
    }

    function managementRow(name, kind, label) {
      const row = document.createElement('div');
      row.className = 'opencode-credential-row';
      const caption = document.createElement('span');
      caption.className = 'credential-label';
      caption.textContent = label;
      const input = document.createElement('input');
      input.className = 'credential-name-input';
      input.type = 'text';
      input.value = name;
      input.setAttribute('aria-label', kind ? t('settings.opencode.moveCredential', { kind: label }) : t('settings.opencode.rename'));
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'credential-name-save hidden';
      save.dataset.i18n = 'settings.common.save';
      save.textContent = t(save.dataset.i18n);
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'credential-merge-btn hidden';
      const moveOffer = opencodeMergeOffer(confirm, ({ target, mergeTarget }) => saveName(target, mergeTarget));
      function saveName(target, mergeTarget) {
        const initiatingControl = document.activeElement;
        // The footer is disabled while the inline action keeps keyboard focus.
        return runInline(mergeTarget ? confirm : save, async () => {
          const at = moveOffer.revision();
          const options = mergeOptions(mergeTarget);
          const result = kind ? await api.moveCredential(name, kind, target, options)
            : await api.renameProfile(name, target, options);
          if (result.ok) {
            close();
            return renderOpenCodeProfiles();
          }
          if (moveOffer.stale(at)) return;
          if (result.nameTaken) {
            const shouldFocus = document.activeElement === initiatingControl
              && (initiatingControl === save || initiatingControl === input);
            show(save, false);
            moveOffer.offer(at, { target, mergeTarget: result.mergeTarget }, t('settings.opencode.mergeInto', { name: target }));
            if (shouldFocus) confirm.focus();
            return;
          }
          if (result.code === 'mergeTargetChanged') {
            const confirmWasFocused = document.activeElement === confirm;
            updateDraft();
            if (confirmWasFocused) save.focus();
          }
          report(opencodeSaveErrorText(result));
        });
      }
      const finish = () => {
        const target = input.value.trim();
        if (target && target !== name && confirm.classList.contains('hidden')) return saveName(target);
      };
      const updateDraft = () => {
        moveOffer.withdraw();
        const target = input.value.trim();
        show(save, Boolean(target && target !== name));
      };
      input.addEventListener('input', updateDraft);
      save.addEventListener('click', finish);
      input.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          finish();
        }
        if (event.key === 'Escape') {
          event.stopPropagation();
          if (input.readOnly) return;
          input.value = name;
          updateDraft();
        }
      });
      row.append(caption, input, save);
      if (kind) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'profile-delete';
        remove.textContent = '✕';
        remove.setAttribute('aria-label', t('settings.opencode.removeCredential', { kind: label }));
        remove.addEventListener('click', () => {
          if (pending) return;
          if (!remove.classList.contains('confirming')) {
            remove.classList.add('confirming');
            remove.textContent = '✓';
            return;
          }
          return runInline(remove, async () => {
            const result = await api.removeCredential(name, kind);
            if (result.ok) {
              close();
              return renderOpenCodeProfiles();
            }
            report(opencodeSaveErrorText(result));
          });
        });
        row.append(remove);
      }
      row.append(confirm);
      return row;
    }

    for (const input of [nameInput, apiInput, cookieInput]) input.addEventListener('input', withdraw);
    kindSelect.addEventListener('change', showKind);
    browser.addEventListener('click', () => window.tokenMonitor.openExternal('https://opencode.ai/console'));
    submitButton.addEventListener('click', () => run(submitButton, async () => {
      const kind = kindSelect.value;
      if (!kind) return;
      const name = account?.profileName ?? nameInput.value.trim();
      const credential = fieldFor(kind)?.value ?? '';
      const replace = Boolean(account?.profileName);
      const expectedAmbientAccountKey = account?.ambientAccountKey;
      report('');
      if (!name) {
        report(t('settings.opencode.nameRequired'));
        nameInput.focus();
        return;
      }

      const save = async mergeTarget => {
        const at = offer.revision();
        const options = { ...mergeOptions(mergeTarget), replace };
        if (kind === 'ambient') options.expectedAmbientAccountKey = expectedAmbientAccountKey;
        const result = await api.saveProfile(name, credential, kind, options);
        const stale = offer.stale(at);
        if (result.ok) {
          if (!stale) close();
          return renderOpenCodeProfiles();
        }
        if (stale) return;
        if (result.nameTaken) {
          commitMerge = () => run(mergeButton, () => save(result.mergeTarget));
          offer.offer(at, name, t('settings.opencode.mergeInto', { name }));
          return;
        }
        const detectedKeyUnavailable = result.code === 'ambientKeyChanged' || result.code === 'ambientKeyClaimed';
        if (detectedKeyUnavailable || result.code === 'mergeTargetChanged' || result.code === 'credentialMissing') withdraw();
        report(opencodeSaveErrorText(result));
        if (detectedKeyUnavailable) return renderOpenCodeProfiles();
      };
      await save();
    }));
    return { open, close, busy: () => pending };
  }

  function setup() {
    const toggle = document.getElementById('opencodeSettingsToggle');
    if (!toggle) return;
    editor = setupEditor();
    toggle.addEventListener('click', () => {
      const expanding = document.getElementById('opencodeSettingsDetails').classList.contains('hidden');
      setOpencodeCookieExpanded(expanding);
      if (expanding) renderOpenCodeProfiles();
    });
  }

  return { state, setOpencodeCookieExpanded, renderOpenCodeProfiles, refreshReadings: () => accountList?.refreshReadings(), setup };
});
