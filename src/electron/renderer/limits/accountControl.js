// @ts-check
'use strict';

/** @typedef {{ok: boolean, error?: string, message?: string}} SwitchResult */
/** @typedef {{id: string}} SwitchTarget */

(function exposeAccountControl() {
  // Each provider owns its switch state.
  // Keep its DOM, hover lifetime, global in-flight lock and failure state here;
  // each surface only supplies the switch transport and its post-switch update.
  /**
   * @template {SwitchResult} T
   * @param {{providerLabel: string, document: Document,
   *   switchAccount: (id: string) => Promise<T>,
   *   translate?: (key: string, params?: Record<string, string>) => string,
   *   requestRender?: () => void, requestAnimationFrame?: (callback: () => void) => void,
   *   onSwitchSuccess?: (result: T, id: string) => void | Promise<void>,
   *   onSwitchFailure?: (message: string, id: string) => void,
   *   onPostSwitchError?: (error: unknown, id: string) => void}} options
   */
  function createAccountControl(options) {
    const provider = options.providerLabel;
    const documentRef = options.document;
    const translate = options.translate ?? ((/** @type {string} */ key) => key);
    const requestRender = typeof options.requestRender === 'function' ? options.requestRender : () => {};
    const requestFrame = options.requestAnimationFrame ?? ((/** @type {() => void} */ callback) => callback());
    const controlState = {
      switchingAccountId: '',
      errorAccountId: '',
      error: '',
      popoverHasOpened: false,
      popoverActive: false,
      renderPending: false
    };
    const hoverSelector = [
      '.limit-account-switch-zone:hover',
      '.limit-account-switch-zone:focus-within',
      '.limit-account-active-zone:hover',
      '.limit-account-active-zone:focus-within'
    ].join(', ');

    function flushPendingRender() {
      if (!controlState.renderPending) return;
      controlState.renderPending = false;
      requestRender();
    }

    /** @param {HTMLElement} zone */
    function releasePopover(zone) {
      requestFrame(() => {
        if (zone.matches(':hover, :focus-within')) return;
        controlState.popoverActive = false;
        flushPendingRender();
      });
    }

    /** @param {HTMLElement} zone @param {{rememberOpened?: boolean}} [options] */
    function wirePopoverLifetime(zone, options = {}) {
      const markOpened = () => {
        controlState.popoverActive = true;
        if (options.rememberOpened !== false) {
          controlState.popoverHasOpened = true;
          zone.classList.add('has-opened');
        }
      };
      const release = () => releasePopover(zone);
      zone.addEventListener('pointerenter', markOpened);
      zone.addEventListener('focusin', markOpened);
      zone.addEventListener('pointerleave', release);
      zone.addEventListener('focusout', release);
    }

    /** @param {HTMLElement} titleNode */
    function activeControl(titleNode) {
      const zone = documentRef.createElement('span');
      const badge = documentRef.createElement('span');
      const popover = documentRef.createElement('span');
      const hint = translate('limits.account.activeAccountHint');
      zone.className = 'limit-account-active-zone';
      zone.tabIndex = 0;
      zone.setAttribute('aria-label', hint);
      badge.className = 'limit-live-badge';
      badge.textContent = '\u2713';
      popover.className = 'limit-account-active-popover';
      popover.textContent = hint;
      wirePopoverLifetime(zone, { rememberOpened: false });
      zone.append(titleNode, badge, popover);
      return zone;
    }

    /** @param {unknown} resultOrError */
    function failureMessage(resultOrError) {
      if (resultOrError && typeof resultOrError === 'object') {
        if ('error' in resultOrError && typeof resultOrError.error === 'string' && resultOrError.error) return resultOrError.error;
        if ('message' in resultOrError && typeof resultOrError.message === 'string' && resultOrError.message) return resultOrError.message;
      }
      return translate('limits.account.switchFailed', { provider });
    }

    /** @param {string} accountId */
    async function switchTo(accountId) {
      if (controlState.switchingAccountId) return;
      if (!accountId) return;
      controlState.switchingAccountId = accountId;
      controlState.errorAccountId = '';
      controlState.error = '';
      controlState.popoverActive = false;
      requestRender();

      let result;
      let failure;
      try {
        result = await options.switchAccount(accountId);
      } catch (error) {
        failure = error;
      }

      if (!result?.ok) {
        const message = failureMessage(failure ?? result);
        controlState.errorAccountId = accountId;
        controlState.error = message;
        options.onSwitchFailure?.(message, accountId);
      } else {
        try {
          await options.onSwitchSuccess?.(result, accountId);
        } catch (error) {
          options.onPostSwitchError?.(error, accountId);
        }
      }
      controlState.switchingAccountId = '';
      requestRender();
    }

    /** @param {HTMLElement} titleNode @param {SwitchTarget | null} switchAccount @param {string} accountLabel */
    function switchControl(titleNode, switchAccount, accountLabel) {
      const accountId = String(switchAccount?.id || '').trim();
      if (!accountId || typeof options.switchAccount !== 'function') return titleNode;
      const zone = documentRef.createElement('span');
      const popover = documentRef.createElement('span');
      const button = documentRef.createElement('button');
      const switching = controlState.switchingAccountId === accountId;
      const failed = controlState.errorAccountId === accountId && controlState.error;
      zone.className = 'limit-account-switch-zone';
      zone.classList.toggle('has-opened', controlState.popoverHasOpened);
      zone.classList.toggle('is-switching', switching);
      zone.classList.toggle('is-error', Boolean(failed));
      popover.className = 'limit-account-switch-popover';
      button.type = 'button';
      button.className = 'limit-account-switch-button';
      button.disabled = Boolean(controlState.switchingAccountId);
      button.setAttribute('aria-label', failed || translate('limits.account.switchAccountTitle', {
        provider, account: accountLabel || translate('settings.account.unnamedAccount', { provider })
      }));
      button.textContent = switching
        ? translate('limits.account.switching')
        : failed
          ? translate('limits.account.switchFailedShort')
          : translate('limits.account.switchAccount');
      wirePopoverLifetime(zone);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        return switchTo(accountId);
      });
      popover.append(button);
      zone.append(titleNode, popover);
      return zone;
    }

    /** @param {{titleNode?: HTMLElement, active?: boolean, switchAccount?: SwitchTarget | null, accountLabel?: string}} [options] */
    function render({ titleNode, active = false, switchAccount = null, accountLabel = '' } = {}) {
      if (!titleNode) return null;
      if (active) return activeControl(titleNode);
      return switchControl(titleNode, switchAccount, accountLabel);
    }

    /** @param {ParentNode | null} container */
    function deferRender(container) {
      if (!controlState.popoverActive || !container?.querySelector) return false;
      if (!container.querySelector(hoverSelector)) {
        controlState.popoverActive = false;
        return false;
      }
      controlState.renderPending = true;
      return true;
    }

    function stateSignature() {
      return [
        controlState.switchingAccountId,
        controlState.errorAccountId,
        controlState.error
      ];
    }

    return { deferRender, render, stateSignature, switchTo };
  }

  const api = { createAccountControl };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorAccountControl: api });
})();
