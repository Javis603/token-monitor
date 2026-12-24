'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { replaceFileSync } = require('../../src/shared/replaceFile');

test('file replacement retries only Windows EPERM and stops after four attempts', () => {
  for (const [code, denials] of [['EPERM', 1], ['EPERM', Infinity], ['ENOSPC', Infinity]]) {
    const failure = Object.assign(new Error('replacement failed'), { code });
    const retries = process.platform === 'win32' && code === 'EPERM';
    let attempts = 0;
    const fsApi = {
      renameSync(staged, target) {
        assert.equal(staged, 'target.json.tmp');
        assert.equal(target, 'target.json');
        if (++attempts <= denials) throw failure;
      }
    };
    const replace = () => replaceFileSync('target.json.tmp', 'target.json', fsApi);

    if (retries && denials === 1) {
      replace();
      assert.equal(attempts, 2);
    } else {
      assert.throws(replace, error => error === failure);
      assert.equal(attempts, retries ? 4 : 1);
    }
  }
});
