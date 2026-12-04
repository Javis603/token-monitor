'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { ESLint } = require('eslint');
const { BASELINE } = require('./inventory');

async function mutationCheck(root, ref = BASELINE) {
  const source = execFileSync('git', ['show', `${ref}:eslint.config.js`], { cwd: root, encoding: 'utf8' });
  const temporaryConfig = path.join(root, `.agent-context-before-${crypto.randomUUID()}.cjs`);
  fs.writeFileSync(temporaryConfig, source, { flag: 'wx' });
  try {
    const before = new ESLint({ cwd: root, overrideConfigFile: temporaryConfig });
    const after = new ESLint({ cwd: root });
    const cases = [
      ['worker-builtin', 'src/shared/usage.js', "require('node:fs');"],
      ['worker-escape', 'worker/src/future.js', "import '../../src/shared/usage.js';"],
      ['portable-loader-alias', 'src/shared/usage.js', "const load = require; module.exports = load('node:fs');"],
      ['dynamic-account-import', 'src/shared/providers/future/account.js', "// @ts-check\nmodule.exports = { read: () => import('./limits.js') };"],
      ['aliased-account-require', 'src/shared/providers/future/account.js', "// @ts-check\nconst load = require; module.exports = load('./limits');"],
      ['new-unchecked-shared-module', 'src/shared/future/module.js', 'module.exports = {};'],
    ];
    const results = [];
    for (const [id, filePath, code] of cases) {
      const [oldResult] = await before.lintText(code, { filePath });
      const [newResult] = await after.lintText(code, { filePath });
      results.push({ id, filePath, code, beforeErrors: oldResult.errorCount, afterErrors: newResult.errorCount, newRuleIds: newResult.messages.map(message => message.ruleId) });
    }
    return { kind: 'lint-mutation-check-not-agent-ablation', baselineRef: ref, cases: results };
  } finally {
    fs.unlinkSync(temporaryConfig);
  }
}
if (require.main === module) {
  mutationCheck(path.resolve(__dirname, '../..'), process.argv[2] || BASELINE).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (result.cases.some(entry => entry.beforeErrors !== 0 || entry.afterErrors === 0)) process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { mutationCheck };
