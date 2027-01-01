// @ts-check
'use strict';

const { engineHash } = require('./identity');
const { createRegistry } = require('./oci');

async function main() {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA, GITHUB_ACTOR: actor, GITHUB_TOKEN: token } = process.env;
  const dir = process.argv[2];
  if (!dir || !repository || !GITHUB_SHA) throw new Error('Missing engine distribution directory or workflow environment');
  const registry = createRegistry({ repository, actor, token, push: true });
  await registry.publish(dir, engineHash(), GITHUB_SHA);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
