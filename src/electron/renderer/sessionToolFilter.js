// @ts-check
'use strict';

(function () {
  /**
   * @typedef {{kind: string, client?: string, groupRows?: {client?: string}[]}} Row
   * @typedef {{sessionToolFilter: HTMLElement, sessionToolFilterItems: HTMLElement,
   *   sessionToolPrevious: HTMLButtonElement, sessionToolNext: HTMLButtonElement}} Controls
   */

  // A grouped row is reachable through every member tool. Keep the group
  // intact so opening it always shows the full conversation.
  /** @template {Row} T @param {T[]} rows @param {string} client */
  function filterRows(rows, client) {
    if (!client) return rows;
    return rows.filter(row => (row.kind === 'session' || row.kind === 'summary')
      && (row.client === client || row.groupRows?.some(member => member.client === client)));
  }

  /**
   * @param {object} options
   * @param {Controls} options.els
   * @param {{sessionToolFilter: string, sessionPage: number}} options.state
   * @param {ReadonlyArray<{id: string}>} options.knownClients
   * @param {Record<string,string>} options.clientLabels
   * @param {ReadonlySet<string>} options.clientsWithIcon
   * @param {() => string} options.currentLocale
   * @param {(key: string) => string} options.t
   * @param {() => void} options.onChange
   */
  function create({ els, state, knownClients, clientLabels, clientsWithIcon, currentLocale, t, onChange }) {
    const host = els.sessionToolFilter;
    const strip = els.sessionToolFilterItems;
    const document = strip.ownerDocument;
    const order = new Map(knownClients.map(({ id }, index) => [id, index]));

    function updateScrollButtons() {
      const overflow = strip.scrollWidth > strip.clientWidth + 1;
      host.classList.toggle('has-overflow', overflow);
      els.sessionToolPrevious.disabled = !overflow || strip.scrollLeft <= 1;
      els.sessionToolNext.disabled = !overflow || strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
    }

    /** @param {number} direction @param {boolean} reducedMotion */
    function scroll(direction, reducedMotion) {
      strip.scrollBy({ left: direction * strip.clientWidth * 0.75, behavior: reducedMotion ? 'instant' : 'smooth' });
    }

    /** @template {Row} T @param {T[]} rows */
    function render(rows) {
      /** @type {Set<string>} */
      const present = new Set();
      for (const row of rows) {
        if (row.kind !== 'session' && row.kind !== 'summary') continue;
        if (row.client) present.add(row.client);
        for (const member of row.groupRows || []) if (member.client) present.add(member.client);
      }
      const clients = [...present].sort((a, b) => (order.get(a) ?? -1) - (order.get(b) ?? -1) || a.localeCompare(b));
      if (state.sessionToolFilter && (clients.length < 2 || !present.has(state.sessionToolFilter))) {
        state.sessionToolFilter = '';
        state.sessionPage = 0;
      }
      host.classList.toggle('hidden', clients.length < 2);
      host.setAttribute('aria-label', t('sessions.filterTools'));
      els.sessionToolPrevious.setAttribute('aria-label', t('sessions.toolsPrevious'));
      els.sessionToolNext.setAttribute('aria-label', t('sessions.toolsNext'));
      const signature = JSON.stringify([currentLocale(), clients, state.sessionToolFilter]);
      if (host.dataset.signature !== signature) {
        host.dataset.signature = signature;
        const active = /** @type {HTMLElement | null} */ (document.activeElement);
        const focused = active && strip.contains(active) ? active.dataset.client : null;
        const buttons = ['', ...clients].map(client => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'session-tool-filter-button';
          button.dataset.client = client;
          const label = client ? clientLabels[client] || client : t('sessions.allTools');
          button.setAttribute('aria-label', label);
          button.setAttribute('aria-pressed', String(state.sessionToolFilter === client));
          if (client && clientsWithIcon.has(client)) {
            const icon = document.createElement('span');
            icon.className = `row-icon row-icon-${client}`;
            icon.setAttribute('aria-hidden', 'true');
            button.append(icon);
          } else {
            button.textContent = label;
          }
          button.addEventListener('click', () => {
            state.sessionToolFilter = state.sessionToolFilter === client ? '' : client;
            onChange();
          });
          return button;
        });
        strip.replaceChildren(...buttons);
        if (focused !== null) buttons.find(button => button.dataset.client === focused)?.focus({ preventScroll: true });
      }
      updateScrollButtons();
      return filterRows(rows, state.sessionToolFilter);
    }
    return { render, updateScrollButtons, scroll };
  }

  const api = { create, filterRows };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorSessionToolFilter: api });
})();
