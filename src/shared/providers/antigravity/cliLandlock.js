// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');

function restrictWrites() {
  if (!['x64', 'arm64'].includes(process.arch) || !process.execve) return false;
  const libc = require('koffi').load(null);
  const createRuleset = libc.func('long syscall(long, void *, size_t, unsigned int)');
  const addRule = libc.func('long syscall(long, int, int, void *, unsigned int)');
  const restrictSelf = libc.func('long syscall(long, int, unsigned int)');
  const prctl = libc.func('int prctl(int, unsigned long, unsigned long, unsigned long, unsigned long)');
  const LANDLOCK_CREATE_RULESET = 444;
  const LANDLOCK_ADD_RULE = 445;
  const LANDLOCK_RESTRICT_SELF = 446;
  const O_PATH = 0x200000;
  const WRITE_FILE = 1n << 1n;
  const TRUNCATE = 1n << 14n;
  // Handle writes, removals, creation, cross-directory rename and truncation.
  // ABI 3 is required so open(O_TRUNC) and truncate(2) are covered.
  const mutationRights = WRITE_FILE | 0x7ff0n;
  if (createRuleset(LANDLOCK_CREATE_RULESET, null, 0, 1) < 3) return false;
  const attributes = Buffer.alloc(8);
  attributes.writeBigUInt64LE(mutationRights);
  const ruleset = createRuleset(LANDLOCK_CREATE_RULESET, attributes, attributes.length, 0);
  if (ruleset < 0) return false;
  try {
    for (const [file, rights] of /** @type {const} */ ([
      [process.cwd(), mutationRights], [os.devNull, WRITE_FILE | TRUNCATE]
    ])) {
      const fd = fs.openSync(file, O_PATH);
      try {
        // struct landlock_path_beneath_attr is packed in the Linux UAPI.
        const rule = Buffer.alloc(12);
        rule.writeBigUInt64LE(rights);
        rule.writeInt32LE(fd, 8);
        if (addRule(LANDLOCK_ADD_RULE, ruleset, 1, rule, 0) !== 0) return false;
      } finally {
        fs.closeSync(fd);
      }
    }
    return prctl(38, 1, 0, 0, 0) === 0 && restrictSelf(LANDLOCK_RESTRICT_SELF, ruleset, 0) === 0;
  } finally {
    fs.closeSync(ruleset);
  }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  // Only launch the CLI after the filesystem guard has been applied.
  if (command && restrictWrites()) process.execve?.(command, [command, ...args], process.env);
  process.exitCode = 1;
}
