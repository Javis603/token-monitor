'use strict';

// Ordinary DOM nodes keep events, state and lifetime local to the mounted view.
window.TokenMonitorPluginUiKit = {
  create(document) {
    function element(tag, kind, ...children) {
      const node = document.createElement(tag);
      node.className = 'tm-ui tm-ui-' + kind;
      node.append(...children.filter(child => child != null));
      return node;
    }

    function button({ label, onClick, disabled = false, variant = 'default', icon }) {
      const node = element('button', 'button', icon ?? label);
      node.dataset.variant = variant;
      if (icon) {
        node.classList.add('icon-button');
        node.setAttribute('aria-label', label);
      }
      node.type = 'button';
      node.disabled = disabled;
      if (onClick) node.addEventListener('click', onClick);
      return node;
    }

    function field(type, { label, value, disabled = false }) {
      const input = element('input', type);
      input.type = type;
      if (label) input.setAttribute('aria-label', label);
      input.disabled = disabled;
      if (value != null) input.value = value;
      return input;
    }

    function settingsGroup({ title, description } = {}) {
      const group = element('section', 'settings settings-group');
      if (title != null) group.append(element('h3', 'heading settings-group-header', title));
      if (description != null) group.append(note(description));
      return group;
    }

    function settingsRow({ title, description, control, stacked = false }) {
      const caption = element('span', stacked ? 'label settings-field-label' : 'label settings-item-title settings-item-text', title);
      const row = element('label', stacked ? 'field settings-field' : 'row settings-item', caption, control);
      if (description != null) row.append(element('span', 'description settings-item-desc', description));
      return row;
    }

    function switchInput({ checked = false, ...options } = {}) {
      const input = field('checkbox', options);
      input.classList.add('settings-switch');
      input.setAttribute('role', 'switch');
      input.checked = checked;
      return input;
    }

    function input({ type = 'text', min, max, step, readOnly = false, ...options } = {}) {
      const node = field(type, options);
      node.classList.add('tm-ui-input');
      node.readOnly = readOnly;
      if (min != null) node.min = min;
      if (max != null) node.max = max;
      if (step != null) node.step = step;
      return node;
    }

    function note(message) {
      return element('p', 'note settings-note', message);
    }

    function feedback({ message, state = 'info' } = {}) {
      const node = element('p', 'feedback settings-note', message);
      node.setAttribute('role', 'status');
      node.setAttribute('aria-live', 'polite');
      node.dataset.state = state;
      return node;
    }

    function searchInput(options) {
      const input = field('search', options);
      input.placeholder = options.placeholder ?? options.label;
      return input;
    }

    function slider({ min = 0, max = 100, step = 1, value, ...options }) {
      const input = field('range', options);
      Object.assign(input, { min, max, step });
      if (value != null) input.value = value;
      return input;
    }

    function toggle({ label, checked = false, disabled = false }) {
      const input = field('checkbox', { label, disabled });
      input.checked = checked;
      return element('label', 'toggle', input, label);
    }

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

    function segmentedControl({ label, options, value }) {
      const group = element('div', 'segments');
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', label);
      const name = 'tm-ui-' + crypto.randomUUID();
      const selected = options.find(item => item.value === value) ?? options.find(item => !item.disabled);
      for (const item of options) {
        const radio = field('radio', item);
        radio.name = name;
        radio.checked = item === selected;
        group.append(element('label', 'segment', radio, element('span', 'caption', item.label)));
      }
      return group;
    }

    function card({ title, actions, content } = {}) {
      const card = element('section', 'card');
      if (title || actions) card.append(element('header', 'header', title && element('h3', 'title', title), actions));
      if (content != null) card.append(content);
      return card;
    }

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
          cell.append(row[i] ?? '');
        });
      }
      if (!rows.length && empty != null) {
        const cell = body.insertRow().insertCell();
        cell.colSpan = columns.length;
        cell.append(emptyState(empty));
      }
      return element('div', 'table', table);
    }

    function emptyState(message) {
      const node = element('div', 'empty', message);
      node.setAttribute('role', 'status');
      return node;
    }

    function chart({ label, width, height }) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'tm-ui tm-ui-chart');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', label);
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      return svg;
    }

    // Chromium handles focus, hover, Escape and removal in the top layer.
    function tooltip(target, message) {
      const tip = element('div', 'tooltip', message);
      tip.popover = 'hint';
      tip.setAttribute('role', 'tooltip');
      tip.id = 'tm-ui-' + crypto.randomUUID();
      target.setAttribute('interestfor', tip.id);
      target.setAttribute('aria-describedby', [target.getAttribute('aria-describedby'), tip.id].filter(Boolean).join(' '));
      return tip;
    }

    return Object.freeze({ settingsGroup, settingsRow, note, feedback, input, switch: switchInput,
      actions: (...items) => element('div', 'actions settings-actions', ...items), button, searchInput, slider, toggle, select, segmentedControl, card, table,
      emptyState, chart, tooltip, toolbar: (...items) => element('div', 'toolbar', ...items) });
  }
};
