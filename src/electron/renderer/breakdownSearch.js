// @ts-check
'use strict';

(function () {
  /**
   * @typedef {object} Controls
   * @property {HTMLButtonElement} sessionSortToggle
   * @property {HTMLButtonElement} sessionSearchToggle
   * @property {HTMLElement} sessionSearchHost
   * @property {HTMLInputElement} sessionSearchInput
   * @property {HTMLButtonElement} sessionSearchClear
   * @property {HTMLElement} sessionSearchStatus
   */

  /**
   * Sessions and Models share one search field. Only committed input can
   * change the filter, even if a stats push repaints the controls mid-edit.
   * @param {object} host
   * @param {Controls} host.els
   * @param {() => {breakdown: string, openSession: unknown, sessionSort: string, projectSort?: string, projectSortAvailable?: boolean, projectSortPending?: boolean}} host.getView
   * @param {(key: string, args?: Record<string, string | number>) => string} host.t
   * @param {(change: 'toggle' | 'query') => void} host.onChange
   */
  function create({ els, getView, t, onChange }) {
    const { sessionSearchToggle: toggle, sessionSearchInput: input, sessionSearchHost: host,
      sessionSearchClear: clear, sessionSearchStatus: status, sessionSortToggle: sort } = els;
    let expanded = false;
    let composing = false;
    let value = '';

    function reset() {
      expanded = false;
      composing = false;
      value = '';
    }

    /** @param {string} query @param {number} count */
    function setStatus(query, count) {
      const text = query ? t('sessions.searchResults', { count }) : '';
      if (status.textContent !== text) status.textContent = text;
    }

    function sync() {
      const view = getView();
      const sessions = view.breakdown === 'session' && !view.openSession;
      const projects = view.breakdown === 'project';
      const models = view.breakdown === 'model';
      const visible = sessions || models;
      const sortVisible = sessions || (projects && view.projectSortAvailable !== false);
      const open = visible && expanded;
      const sortMode = projects ? view.projectSort : view.sessionSort;
      const sortPending = Boolean(projects && sortVisible && view.projectSortPending === true && sortMode === 'recent');
      sort.classList.toggle('hidden', !sortVisible);
      sort.classList.toggle('is-pending', sortPending);
      if (sortPending) sort.setAttribute('aria-busy', 'true');
      else if (typeof sort.removeAttribute === 'function') sort.removeAttribute('aria-busy');
      const baseSortLabel = t(sortMode === 'tokens' ? 'sortMostTokens' : 'sortNewest').replace(/^↕ /, '');
      const sortLabel = sortPending ? `${baseSortLabel}…` : baseSortLabel;
      if (sort.textContent !== sortLabel) sort.textContent = sortLabel;
      toggle.classList.toggle('hidden', !visible);
      toggle.classList.toggle('is-active', open);
      toggle.setAttribute('aria-expanded', String(open));
      if (visible) {
        const label = t(models ? 'models.filter' : 'sessions.search');
        toggle.setAttribute('aria-label', label);
        input.setAttribute('aria-label', label);
        input.placeholder = label;
      }
      host.classList.toggle('hidden', !visible);
      host.classList.toggle('is-open', open);
      host.inert = !open;
      host.setAttribute('aria-hidden', String(!open));
      if (!composing && input.value !== value) input.value = value;
      clear.classList.toggle('hidden', !value);
      if (!open) setStatus('', 0);
    }

    function toggleSearch() {
      if (expanded) reset();
      else expanded = true;
      sync();
      if (expanded) input.focus({ preventScroll: true });
      onChange('toggle');
    }

    function commit() {
      if (!expanded || composing || input.value === value) return;
      value = input.value;
      onChange('query');
    }

    function clearQuery() {
      input.value = '';
      commit();
      input.focus({ preventScroll: true });
    }

    /** @param {string} query */
    function emptyNode(query) {
      const document = input.ownerDocument;
      const empty = document.createElement('div');
      empty.className = 'session-search-empty';
      const text = document.createElement('p');
      text.className = 'session-search-empty-text';
      text.textContent = getView().breakdown === 'model' ? t('models.noMatches') : t('sessions.searchNoResults', { query });
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'session-search-empty-clear';
      button.textContent = t('sessions.searchClear');
      button.addEventListener('click', clearQuery);
      empty.append(text, button);
      return empty;
    }

    toggle.addEventListener('click', toggleSearch);
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => {
      composing = false;
      commit();
    });
    input.addEventListener('input', event => {
      if ('isComposing' in event && event.isComposing) return;
      commit();
    });
    input.addEventListener('search', commit);
    clear.addEventListener('click', clearQuery);
    input.addEventListener('keydown', event => {
      if (!expanded || event.key !== 'Escape' || event.isComposing || composing) return;
      event.preventDefault();
      event.stopPropagation();
      if (value.trim()) return clearQuery();
      toggleSearch();
      toggle.focus({ preventScroll: true });
    });

    return { query: () => value.trim(), isOpen: () => expanded, reset, sync, setStatus, emptyNode };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorBreakdownSearch: api });
})();
