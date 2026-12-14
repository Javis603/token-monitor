'use strict';

const root = document.getElementById('spendTooltip');
const { detailTooltipNode } = window.TokenMonitorLimitWindowsView;

window.renderTooltip = function renderTooltip({ entries, font, theme, maxWidth, maxHeight }) {
  for (const { name, value } of theme) {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  root.style.fontFamily = font;
  root.style.setProperty('--tooltip-max-width', `calc(${maxWidth}px - 14px)`);
  root.style.setProperty('--tooltip-max-height', `calc(${maxHeight}px - 14px)`);
  root.replaceChildren(detailTooltipNode(document, entries));
  window.TokenMonitorOverlayScrollbar?.sync(root);
  const { width, height } = root.getBoundingClientRect();
  return { width, height };
};

window.positionTooltip = function positionTooltip({ below, arrow }) {
  root.classList.toggle('is-below', below);
  root.style.setProperty('--tooltip-arrow', `clamp(14px, ${arrow}px, calc(100% - 14px))`);
};
