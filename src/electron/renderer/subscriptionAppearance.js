// @ts-check
'use strict';

(function expose(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(
    node ? require('../../shared/subscriptionDisplay') : root.TokenMonitorSubscriptionDisplay,
    node ? require('./subscriptionUi') : root.TokenMonitorSubscriptionUi
  );
  if (node) module.exports = api;
  if (root) root.TokenMonitorSubscriptionAppearance = api;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : null), function createApi(
  /** @type {typeof import('../../shared/subscriptionDisplay')} */ subscriptionApi,
  /** @type {typeof import('./subscriptionUi')} */ subscriptionUi
) {
  const MAX_SOURCE_BYTES = 1024 * 1024;
  const MAX_PNG_EDGE = 4096;

  /** @param {File} file */
  async function fromFile(file) {
    if (!file.size || file.size > MAX_SOURCE_BYTES) throw new Error('Invalid icon size');
    const extension = file.name.split('.').pop()?.toLowerCase();
    let source;
    if (extension === 'png') {
      const header = new DataView(await file.slice(0, 24).arrayBuffer());
      if (header.byteLength < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a
        || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452
        || !header.getUint32(16) || !header.getUint32(20)
        || header.getUint32(16) > MAX_PNG_EDGE || header.getUint32(20) > MAX_PNG_EDGE) {
        throw new Error('Invalid PNG icon');
      }
      source = file.slice(0, file.size, 'image/png');
    } else if (extension === 'svg') {
      source = file.slice(0, file.size, 'image/svg+xml');
    } else {
      throw new Error('Unsupported icon format');
    }

    const url = URL.createObjectURL(source);
    try {
      // Decode SVG as a non-interactive image. Store only the rasterized
      // thumbnail, so another device never has to open the original SVG.
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      const size = subscriptionApi.CUSTOM_ICON_SIZE;
      canvas.width = canvas.height = size;
      const scale = size / Math.max(image.naturalWidth, image.naturalHeight);
      const width = image.naturalWidth * scale;
      const height = image.naturalHeight * scale;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Icon canvas unavailable');
      context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
      const icon = subscriptionApi.normalizeCustomIcon(canvas.toDataURL('image/png'));
      if (!icon) throw new Error('Invalid icon thumbnail');
      return icon;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /**
   * @param {{
   *   t: (key: string) => string,
   *   colorPicker: ReturnType<typeof import('./appearanceColorPicker').create>,
   *   color: string,
   *   icon: string,
   *   monochrome: boolean,
   *   onChange: () => void
   * }} options
   */
  function create({ t, colorPicker, color, icon, monochrome, onChange }) {
    const colors = subscriptionApi.CUSTOM_SERVICE_COLORS;
    const swatches = document.createElement('div');
    swatches.className = 'subs-editor-swatches';
    const presets = document.createElement('div');
    presets.className = 'subs-editor-preset-colors';
    presets.setAttribute('role', 'radiogroup');
    presets.setAttribute('aria-label', t('settings.subscriptions.customColor'));
    const customSwatch = document.createElement('button');
    customSwatch.type = 'button';
    customSwatch.className = 'subs-editor-swatch subs-editor-custom-color';
    customSwatch.setAttribute('aria-label', t('subscriptions.appearance.customColor'));
    customSwatch.setAttribute('aria-haspopup', 'dialog');
    customSwatch.setAttribute('aria-controls', 'appearanceColorPicker');
    customSwatch.setAttribute('aria-expanded', 'false');

    const presetButtons = colors.map((hex) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'subs-editor-swatch';
      button.style.background = hex;
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-label', hex);
      button.addEventListener('click', () => {
        colorPicker.close(customSwatch);
        chooseColor(hex);
      });
      presets.append(button);
      return button;
    });
    function syncColors() {
      presetButtons.forEach((button, index) => {
        const selected = color === colors[index];
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-checked', String(selected));
      });
      customSwatch.classList.toggle('is-selected', !colors.includes(color));
      colorPicker.setSwatch(customSwatch, color);
    }
    /** @param {string} hex */
    function chooseColor(hex) {
      color = hex;
      syncColors();
      onChange();
    }
    customSwatch.addEventListener('click', (event) => colorPicker.open({
      button: customSwatch,
      name: t('subscriptions.appearance.customColor'),
      preview: chooseColor,
      // Only the editor's Save writes the subscription.
      save: async () => {}
    }, event.detail === 0));
    swatches.append(presets, customSwatch);
    syncColors();

    const iconButton = document.createElement('button');
    iconButton.type = 'button';
    iconButton.className = 'subs-editor-icon-button';
    iconButton.setAttribute('aria-haspopup', 'dialog');
    const resetIcon = document.createElement('button');
    resetIcon.type = 'button';
    resetIcon.className = 'subs-editor-icon-reset';
    resetIcon.dataset.icon = 'x';
    resetIcon.setAttribute('aria-label', t('subscriptions.appearance.resetIcon'));
    const iconActions = document.createElement('span');
    iconActions.className = 'subs-editor-icon-actions';
    iconActions.append(iconButton, resetIcon);
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.hidden = true;
    fileInput.accept = '.png,.svg,image/png,image/svg+xml';
    const status = document.createElement('p');
    status.className = 'subs-editor-icon-error';
    status.setAttribute('role', 'status');
    status.hidden = true;
    let importing = false;
    let importRevision = 0;

    const iconStyle = document.createElement('div');
    iconStyle.className = 'subs-editor-seg';
    const iconStyles = [
      { value: 'original', label: t('subscriptions.appearance.original') },
      { value: 'monochrome', label: t('subscriptions.appearance.monochrome') }
    ];
    function renderIconStyle() {
      const restoreFocus = iconStyle.contains(document.activeElement);
      iconStyle.replaceChildren(subscriptionUi.segmented({
        options: iconStyles,
        value: monochrome ? 'monochrome' : 'original',
        label: t('subscriptions.appearance.iconStyle'),
        onChange: (value) => {
          monochrome = value === 'monochrome';
          renderIconStyle();
          onChange();
        }
      }));
      if (restoreFocus) {
        const selected = /** @type {HTMLButtonElement | null} */ (iconStyle.querySelector('button[aria-checked="true"]'));
        selected?.focus({ preventScroll: true });
      }
    }
    renderIconStyle();

    function syncIconControls() {
      resetIcon.hidden = !icon;
      iconButton.setAttribute('aria-label', t(icon ? 'subscriptions.appearance.changeIcon' : 'subscriptions.appearance.uploadIcon'));
      iconButton.setAttribute('aria-busy', String(importing));
    }
    /** @param {string} value */
    function chooseIcon(value) {
      const returnFocus = document.activeElement === iconButton || document.activeElement === resetIcon;
      importRevision += 1;
      importing = false;
      icon = value;
      if (!icon) {
        monochrome = false;
        renderIconStyle();
      }
      status.hidden = true;
      syncIconControls();
      onChange();
      if (returnFocus) iconButton.focus({ preventScroll: true });
    }
    resetIcon.addEventListener('click', () => chooseIcon(''));
    iconButton.addEventListener('click', () => {
      colorPicker.close(customSwatch);
      fileInput.click();
    });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      const revision = ++importRevision;
      importing = true;
      status.hidden = true;
      syncIconControls();
      try {
        const value = await fromFile(file);
        if (revision === importRevision && fileInput.isConnected) chooseIcon(value);
      } catch (_) {
        if (revision !== importRevision) return;
        status.textContent = t('subscriptions.appearance.invalidIcon');
        status.hidden = false;
      } finally {
        if (revision === importRevision) {
          importing = false;
          syncIconControls();
        }
      }
    });
    syncIconControls();

    return {
      swatches, iconActions, fileInput, status, iconStyle,
      get color() { return color; },
      get icon() { return icon; },
      get monochrome() { return monochrome; },
      get hasUploadedIcon() { return icon.startsWith(subscriptionApi.PNG_DATA_PREFIX); },
      get importing() { return importing; },
      /** @param {string} name */
      paintTile(name) {
        iconButton.replaceChildren(subscriptionUi.brandTile({
          label: name, size: 'lg', color, customColor: true, customIcon: icon, customIconMonochrome: monochrome
        }));
      },
      close() {
        colorPicker.close(customSwatch);
        importRevision += 1;
        importing = false;
        syncIconControls();
      }
    };
  }

  return { create };
});
