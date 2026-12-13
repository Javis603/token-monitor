'use strict';

const installed = Boolean(require('../../package.json').bin?.tm);
const command = installed ? 'tm' : 'npm run agent';
const withArgs = installed ? command : command + ' --';

module.exports = { installed, command, withArgs };
