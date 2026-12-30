// @ts-check
// Loaded only by an enabled surface. The module cache shares one load per window.
import './charts.js';

/** @param {string} name */
function stylesheet(name) {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL(name, import.meta.url).href;
  document.head.append(link);
}

stylesheet('index.css');
if (document.getElementById('systemPane')) {
  stylesheet('processPanel.css');
  await Promise.all([import('./processHistory.js'), import('./processPanel.js')]);
}
await import('./index.js');
