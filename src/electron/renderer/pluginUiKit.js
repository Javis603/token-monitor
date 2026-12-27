// @ts-check
'use strict';

// Ordinary DOM nodes keep events, state and lifetime local to the mounted view.
/**
 * @typedef {string | Node} Content
 * @typedef {{label?: string, value?: string | number, disabled?: boolean}} FieldOptions
 * @typedef {{min?: number, max?: number, step?: number | 'any'}} Bounds
 * @typedef {{label: string, value: string, disabled?: boolean, description?: string}} Choice
 * @typedef {{label: Content, numeric?: boolean, sort?: 'ascending' | 'descending' | 'none' | 'other'}} Column
 */
const pluginUiKit = {
  /** @param {Document} document */
  create(document) {
    /**
     * @template {keyof HTMLElementTagNameMap} T
     * @param {T} tag
     * @param {string} kind
     * @param {...(Content | null | undefined)} children
     */
    function element(tag, kind, ...children) {
      const node = document.createElement(tag);
      node.className = 'tm-ui tm-ui-' + kind;
      node.append(...children.filter(child => child != null));
      return node;
    }

    const host = /** @type {Window & {
     *   TokenMonitorVendorPresentation?: {
     *     modelVendorFor: (model: string) => string | null, ROW_ICON_MASKS: Record<string,string>,
     *     VENDOR_LABELS: Record<string,string>, vendorColors: () => Record<string,string>
     *   },
     *   TokenMonitorUsageCharts?: {providerColors: Record<string,string>}
     * }} */ (document.defaultView);
    const catalog = host?.TokenMonitorVendorPresentation;
    const defaults = catalog?.vendorColors();
    // Provider names can differ from the tracked clients sharing their artwork.
    const providers = new Map([
      ['openai', ['codex', 'OpenAI']], ['anthropic', ['claude', 'Anthropic']],
      ['google', ['gemini', 'Google']], ['x-ai', ['xai', 'xAI']],
      ['z-ai', ['zai', 'Z.ai']], ['moonshotai', ['moonshot', 'Moonshot AI']],
      ['mistralai', ['mistral', 'Mistral AI']]
    ]);

    /** @param {string} provider */
    function providerId(provider) {
      const key = provider.trim().toLowerCase();
      return providers.get(key)?.[0] ?? key;
    }

    /** @param {string} provider */
    function providerName(provider) {
      const key = provider.trim().toLowerCase();
      if (!catalog || key === 'default') return null;
      return providers.get(key)?.[1] ?? (Object.hasOwn(catalog.VENDOR_LABELS, key) ? catalog.VENDOR_LABELS[key] : null);
    }

    /** @param {string} provider */
    function providerColor(provider) {
      const id = providerId(provider);
      if (!defaults || id === 'default' || !Object.hasOwn(defaults, id)) return null;
      return host.TokenMonitorUsageCharts?.providerColors[id] ?? defaults[id];
    }

    /** @param {string | null} id */
    function mark(id) {
      if (!id || !catalog || !Object.hasOwn(catalog.ROW_ICON_MASKS, id)) return null;
      const icon = element('span', 'mark row-icon model-icon row-icon-' + id);
      icon.setAttribute('aria-hidden', 'true');
      return icon;
    }

    /** @param {string} model */
    const modelIcon = model => mark(catalog?.modelVendorFor(model) ?? null);
    /** @param {string} provider */
    const providerIcon = provider => mark(providerId(provider));

    /** @param {{label?: string, onClick?: (event: MouseEvent) => void, disabled?: boolean, variant?: 'default' | 'primary' | 'danger', icon?: Node}} options */
    function button({ label, onClick, disabled = false, variant = 'default', icon }) {
      const node = element('button', 'button', icon ?? label);
      node.dataset.variant = variant;
      if (icon) {
        node.classList.add('icon-button');
        node.setAttribute('aria-label', label ?? '');
      }
      node.type = 'button';
      node.disabled = disabled;
      if (onClick) node.addEventListener('click', onClick);
      return node;
    }

    /**
     * @param {string} type
     * @param {FieldOptions} options
     */
    function field(type, { label, value, disabled = false }) {
      const input = element('input', type);
      input.type = type;
      if (label) input.setAttribute('aria-label', label);
      input.disabled = disabled;
      if (value != null) input.value = String(value);
      return input;
    }

    /** @param {{title?: Content, description?: Content}} options */
    function settingsGroup({ title, description } = {}) {
      const group = element('section', 'settings settings-group');
      if (title != null) group.append(element('h3', 'heading settings-group-header', title));
      if (description != null) group.append(note(description));
      return group;
    }

    /** @param {{title: Content, description?: Content, control: HTMLElement, stacked?: boolean}} options */
    function settingsRow({ title, description, control, stacked = false }) {
      const caption = element('span', stacked ? 'label settings-field-label' : 'label settings-item-title settings-item-text', title);
      const row = element('label', stacked ? 'field settings-field' : 'row settings-item', caption, control);
      if (description != null) row.append(element('span', 'description settings-item-desc', description));
      return row;
    }

    /** @param {FieldOptions & {checked?: boolean}} options */
    function switchInput({ checked = false, ...options } = {}) {
      const input = field('checkbox', options);
      input.classList.add('settings-switch');
      input.setAttribute('role', 'switch');
      input.checked = checked;
      return input;
    }

    /** @param {FieldOptions & Bounds & {type?: string, readOnly?: boolean}} options */
    function input({ type = 'text', min, max, step, value, readOnly = false, ...options } = {}) {
      const node = field(type, options);
      node.classList.add('tm-ui-input');
      node.readOnly = readOnly;
      if (min != null) node.min = String(min);
      if (max != null) node.max = String(max);
      if (step != null) node.step = String(step);
      if (value != null) node.value = String(value);
      return node;
    }

    /** @param {Content | undefined} message */
    function note(message) {
      return element('p', 'note settings-note', message);
    }

    /** @param {{message?: Content, state?: 'info' | 'loading' | 'success' | 'error'}} options */
    function feedback({ message, state = 'info' } = {}) {
      const node = element('p', 'feedback settings-note', message);
      node.setAttribute('role', 'status');
      node.setAttribute('aria-live', 'polite');
      node.dataset.state = state;
      return node;
    }

    /** @param {FieldOptions & {label: string, placeholder?: string}} options */
    function searchInput(options) {
      const input = field('search', options);
      input.placeholder = options.placeholder ?? options.label;
      return input;
    }

    /** @param {FieldOptions & Bounds} options */
    function slider({ min = 0, max = 100, step = 1, value, ...options }) {
      const input = field('range', options);
      Object.assign(input, { min, max, step });
      if (value != null) input.value = String(value);
      return input;
    }

    /** @param {{label: string, checked?: boolean, disabled?: boolean}} options */
    function toggle({ label, checked = false, disabled = false }) {
      const input = field('checkbox', { label, disabled });
      input.checked = checked;
      return element('label', 'toggle', input, label);
    }

    /** @param {{label?: string, options: Choice[], value?: string, disabled?: boolean}} options */
    function select({ label, options, value, disabled = false }) {
      const node = element('select', 'select');
      if (label) node.setAttribute('aria-label', label);
      node.disabled = disabled;
      for (const item of options) {
        const option = document.createElement('option');
        option.textContent = item.label;
        option.value = item.value;
        option.disabled = !!item.disabled;
        if (item.description) option.dataset.tmSelectDescription = item.description;
        node.add(option);
      }
      if (value != null) node.value = value;
      return node;
    }

    /** @param {{label: string, options: Choice[], value?: string}} options */
    function segmentedControl({ label, options, value }) {
      const group = element('div', 'segments');
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', label);
      const name = 'tm-ui-' + crypto.randomUUID();
      const selected = options.find(item => item.value === value) ?? options.find(item => !item.disabled);
      const indicator = element('span', 'indicator');
      indicator.setAttribute('aria-hidden', 'true');
      const checked = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
      const setChecked = checked?.set;
      for (const item of options) {
        const radio = field('radio', item);
        radio.name = name;
        radio.checked = item === selected;
        const label = element('label', 'segment', radio, element('span', 'caption', item.label));
        group.append(label);
        // Direct checked writes are silent. Delegate to the native accessor on
        // these radios only, keeping the next slide's origin in sync.
        if (setChecked) Object.defineProperty(radio, 'checked', {
          ...checked,
          set(value) {
            setChecked.call(this, value);
            if (this.checked && indicator.parentElement !== label) label.append(indicator);
            else if (!this.checked && indicator.parentElement === label) indicator.remove();
          }
        });
      }
      // Keep the resting indicator inside its label so flex wrapping, zoom and
      // font changes need no document listeners or resize observers.
      group.querySelector('input:checked')?.parentElement?.append(indicator);
      group.addEventListener('input', () => {
        const next = group.querySelector('input:checked')?.parentElement;
        if (!next || next === indicator.parentElement) return;
        const from = indicator.getBoundingClientRect();
        next.append(indicator);
        const to = next.getBoundingClientRect();
        if (!from.width || !to.width) return;
        indicator.style.transition = 'none';
        indicator.style.transform = `translate3d(${from.left - to.left}px, ${from.top - to.top}px, 0)`;
        indicator.style.width = from.width + 'px';
        indicator.style.height = from.height + 'px';
        void indicator.offsetWidth;
        indicator.style.removeProperty('transition');
        indicator.style.removeProperty('transform');
        indicator.style.removeProperty('width');
        indicator.style.removeProperty('height');
      });
      return group;
    }

    /** @param {{title?: Content, actions?: Node, content?: Content}} options */
    function card({ title, actions, content } = {}) {
      const card = element('section', 'card');
      if (title || actions) card.append(element('header', 'header', title && element('h3', 'title', title), actions));
      if (content != null) card.append(content);
      return card;
    }

    /** @param {{label: string, columns: Column[], rows: (Content | number | null | undefined)[][], empty?: Content}} options */
    function table({ label, columns, rows, empty }) {
      const table = document.createElement('table');
      table.setAttribute('aria-label', label);
      const head = table.createTHead().insertRow();
      for (const column of columns) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        if (column.numeric) cell.className = 'tm-ui-number';
        if (column.sort) cell.setAttribute('aria-sort', column.sort);
        cell.append(column.label);
        head.append(cell);
      }
      const body = table.createTBody();
      for (const row of rows) {
        const tr = body.insertRow();
        columns.forEach((column, i) => {
          const cell = tr.insertCell();
          if (column.numeric) cell.className = 'tm-ui-number';
          const value = row[i];
          cell.append(typeof value === 'number' ? String(value) : value ?? '');
        });
      }
      if (!rows.length && empty != null) {
        const cell = body.insertRow().insertCell();
        cell.colSpan = columns.length;
        cell.append(emptyState(empty));
      }
      return element('div', 'table', table);
    }

    /** @param {Content} message */
    function emptyState(message) {
      const node = element('div', 'empty', message);
      node.setAttribute('role', 'status');
      return node;
    }

    /** @param {{label: string, width: number, height: number}} options */
    function chart({ label, width, height }) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'tm-ui tm-ui-chart');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', label);
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      return svg;
    }

    // Inputs lack native interest invokers. Keep the same hint popover for
    // automatic Escape dismissal and anchor it to the triggering control.
    /**
     * @param {HTMLElement} target
     * @param {Content} message
     */
    function tooltip(target, message) {
      const tip = element('div', 'tooltip', message);
      tip.popover = 'hint';
      tip.setAttribute('role', 'tooltip');
      tip.id = 'tm-ui-' + crypto.randomUUID();
      // Enhanced selects mirror this attribute onto their visible button.
      // Native selects still need the pointer and focus handlers below.
      if ('interestForElement' in target || target.localName === 'select') target.setAttribute('interestfor', tip.id);
      if (!('interestForElement' in target)) {
        const show = () => {
          if (tip.isConnected && !tip.matches(':popover-open')) tip.showPopover({ source: target });
        };
        const hide = () => {
          if (!target.matches(':hover, :focus') && tip.matches(':popover-open')) tip.hidePopover();
        };
        target.addEventListener('focus', show);
        target.addEventListener('pointerenter', show);
        target.addEventListener('blur', hide);
        target.addEventListener('pointerleave', hide);
      }
      target.setAttribute('aria-describedby', [target.getAttribute('aria-describedby'), tip.id].filter(Boolean).join(' '));
      return tip;
    }

    /** @param {...Content} items */
    const actions = (...items) => element('div', 'actions settings-actions', ...items);
    /** @param {...Content} items */
    const toolbar = (...items) => element('div', 'toolbar', ...items);
    return Object.freeze({ settingsGroup, settingsRow, note, feedback, input, switch: switchInput,
      actions, button, searchInput, slider, toggle, select, segmentedControl, card, table,
      emptyState, chart, tooltip, toolbar, modelIcon, providerIcon, providerColor, providerName });
  }
};
Object.assign(window, { TokenMonitorPluginUiKit: pluginUiKit });
