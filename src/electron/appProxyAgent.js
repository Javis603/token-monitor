'use strict';

const { Agent, Dispatcher, EnvHttpProxyAgent } = require('undici');
const { isImplicitBypassOrigin } = require('./networkProxy');

/**
 * undici dispatcher for the app proxy: local hosts go to a direct Agent, the
 * rest to an EnvHttpProxyAgent built from explicit values only. Every proxy
 * field is passed, `noProxy` even when empty, because EnvHttpProxyAgent reads
 * process.env for any field left undefined and a shell's NO_PROXY or
 * HTTP(S)_PROXY must not leak back into the override. undici's fetch
 * dispatches each redirect hop separately, so the choice is remade per hop.
 */
class AppProxyAgent extends Dispatcher {
  constructor({ httpProxy, httpsProxy, noProxy, platform = process.platform } = {}) {
    super();
    if (!httpProxy || !httpsProxy) throw new TypeError('AppProxyAgent needs explicit proxy URLs');
    this.platform = platform;
    this.proxied = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy: String(noProxy ?? '') });
    this.direct = new Agent();
  }

  dispatch(options, handler) {
    const agent = isImplicitBypassOrigin(options.origin, this.platform) ? this.direct : this.proxied;
    return agent.dispatch(options, handler);
  }

  close(callback) {
    return settleBoth([this.proxied.close(), this.direct.close()], callback);
  }

  destroy(error, callback) {
    if (typeof error === 'function') {
      callback = error;
      error = null;
    }
    return settleBoth([this.proxied.destroy(error), this.direct.destroy(error)], callback);
  }
}

function settleBoth(promises, callback) {
  const settled = Promise.all(promises).then(() => {});
  if (typeof callback !== 'function') return settled;
  settled.then(() => callback(null), callback);
  return undefined;
}

module.exports = { AppProxyAgent };
