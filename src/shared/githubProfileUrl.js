// @ts-check
'use strict';

// The same path segment goes into browser links, redirects and Electron's openExternal.
/** @param {unknown} login */
function githubProfileUrl(login) {
  return typeof login === 'string' && /^[a-z0-9][a-z0-9_-]{0,49}$/i.test(login)
    ? `https://github.com/${login}` : null;
}

module.exports = githubProfileUrl;
