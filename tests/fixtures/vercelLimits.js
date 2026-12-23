'use strict';

const { fetchVercelLimits } = require('../../src/shared/providers/vercel/limits');

function vercelLimitsFixture(body) {
  return fetchVercelLimits({ vercelApiKey: 'fixture-key' }, {
    env: {},
    fetch: async () => Response.json(body)
  });
}

module.exports = { vercelLimitsFixture };
