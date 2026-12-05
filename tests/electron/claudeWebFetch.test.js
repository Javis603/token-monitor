'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { createClaudeWebFetch } = require('../../src/electron/providers/claude/webFetch');
const { fetchJson } = require('../../src/shared/limits/providerHelpers');

function fakeNet(responseFactory) {
  return {
    request(options) {
      const request = new EventEmitter();
      request.options = options;
      request.headers = {};
      request.setHeader = (name, value) => {
        request.headers[String(name).toLowerCase()] = value;
      };
      request.abort = () => request.emit('aborted');
      request.end = () => process.nextTick(() => {
        const response = responseFactory(request);
        request.emit('response', response);
        process.nextTick(() => {
          response.emit('data', Buffer.from('{"ok":true}'));
          response.emit('end');
        });
      });
      return request;
    }
  };
}

test('Claude Web Electron fetch preserves raw Set-Cookie headers', async () => {
  const net = fakeNet((request) => {
    assert.deepEqual(request.options, {
      method: 'GET',
      url: 'https://claude.ai/api/organizations'
    });
    assert.deepEqual(request.headers, {
      accept: 'application/json',
      cookie: 'sessionKey=sk-ant-test'
    });
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = {
      'content-type': 'application/json',
      'set-cookie': [
        'other=value; Path=/',
        'sessionKey=sk-ant-renewed; Path=/; Secure; HttpOnly'
      ]
    };
    return response;
  });
  const fetch = createClaudeWebFetch(net);
  const response = await fetch('https://claude.ai/api/organizations', {
    headers: {
      accept: 'application/json',
      cookie: 'sessionKey=sk-ant-test'
    }
  });

  assert.equal(response.ok, true);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(response.headers.getSetCookie(), [
    'other=value; Path=/',
    'sessionKey=sk-ant-renewed; Path=/; Secure; HttpOnly'
  ]);
  assert.deepEqual(await response.json(), { ok: true });
});

test('Claude Web Electron fetch aborts the native request', async () => {
  let aborted = false;
  const net = {
    request() {
      const request = new EventEmitter();
      request.setHeader = () => {};
      request.end = () => {};
      request.abort = () => {
        aborted = true;
      };
      return request;
    }
  };
  const controller = new AbortController();
  const promise = createClaudeWebFetch(net)('https://claude.ai/api/organizations', {
    signal: controller.signal
  });
  controller.abort();

  await assert.rejects(promise, (error) => error?.name === 'AbortError');
  assert.equal(aborted, true);
});

test('Claude Web uses the environment proxy transport with browser headers and raw cookies', async () => {
  const url = 'https://claude.ai/api/organizations';
  const controller = new AbortController();
  const response = Response.json({ ok: true }, { headers: [
    ['Set-Cookie', 'other=value; Path=/'],
    ['Set-Cookie', 'sessionKey=sk-ant-renewed; Path=/; Secure']
  ] });
  const fetch = createClaudeWebFetch({ request: () => assert.fail('request bypassed the environment proxy') },
    () => async (input, init) => {
      assert.equal(input, url);
      assert.equal(init.headers.cookie, 'sessionKey=sk-ant-test');
      assert.match(init.headers['user-agent'], /^Mozilla/);
      assert.equal(init.signal, controller.signal);
      return response;
    });
  const result = await fetch(url, { signal: controller.signal, headers: { cookie: 'sessionKey=sk-ant-test' } });
  assert.equal(result, response);
  assert.equal(result.headers.getSetCookie().length, 2);
});

test('fetchJson preserves the caller deadline through the Claude Web Electron adapter', async () => {
  const request = new EventEmitter();
  request.end = () => {};
  let aborted = false;
  request.abort = () => { aborted = true; };
  const controller = new AbortController();
  const deadline = Object.assign(new Error('account deadline reached'), { name: 'ProbeTimeoutError' });

  const pending = fetchJson('https://claude.ai/api/organizations', {}, {
    fetch: createClaudeWebFetch({ request: () => request }),
    signal: controller.signal
  });
  controller.abort(deadline);

  await assert.rejects(pending, (error) => error === deadline);
  assert.equal(aborted, true);
});
