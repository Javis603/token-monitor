'use strict';

const ghost = document.getElementById('ghost');
const [fill, line] = ghost.children;

window.renderGhost = function renderGhost({ width, height, d, line: outline, theme }) {
  for (const { name, value } of theme) {
    if (value) document.documentElement.style.setProperty(name, value);
    else document.documentElement.style.removeProperty(name);
  }
  ghost.setAttribute('viewBox', `0 0 ${width} ${height}`);
  fill.setAttribute('d', d);
  line.setAttribute('d', outline);
};
