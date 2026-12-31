'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { replaceFileSync } = require('../../src/shared/replaceFile');

for (const platform of ['win32', 'linux']) {
  for (const code of ['EPERM', 'EBUSY', 'ENOSPC']) {
    test(`${platform} replacement handles transient and persistent ${code}`, t => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      t.after(() => Object.defineProperty(process, 'platform', original));
      Object.defineProperty(process, 'platform', { value: platform });
      const retries = platform === 'win32' && code !== 'ENOSPC';
      for (const denials of [1, Infinity]) {
        const failure = Object.assign(new Error('replacement failed'), { code });
        let attempts = 0;
        const fsApi = {
          renameSync(staged, target) {
            assert.equal(staged, 'target.json.tmp');
            assert.equal(target, 'target.json');
            if (++attempts <= denials) throw failure;
          }
        };
        const replace = () => replaceFileSync('target.json.tmp', 'target.json', fsApi);
        if (retries && denials === 1) replace();
        else assert.throws(replace, error => error === failure);
        assert.equal(attempts, retries ? Math.min(denials + 1, 4) : 1);
      }
    });
  }
}
