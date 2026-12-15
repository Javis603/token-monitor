'use strict';

const { styleText } = require('node:util');

// The same Σ as assets/icons/token-monitor.svg, including on plain terminals.
function agentTitle(stream = process.stdout) {
  return styleText('bold', 'Σ Token Monitor', { stream });
}

module.exports = { agentTitle };
