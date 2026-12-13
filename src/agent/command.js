'use strict';

const installed = Boolean(require('../../package.json').bin?.tm);
const command = installed ? 'tm' : 'npm run agent';
const withArgs = installed ? command : command + ' --';

const tmCommand = installed ? 'tm' : 'npm run tm';
const tmArgs = installed ? tmCommand : tmCommand + ' --';

module.exports = { installed, command, withArgs, tmCommand, tmArgs };
