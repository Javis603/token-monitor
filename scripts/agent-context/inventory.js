'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const BASELINE = '563d226536bfb2c5bdb9a96cfa6e7dc121e5a317';
function isInstruction(file) {
  return /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/.test(file)
    || /(?:^|\/)(?:\.cursorrules|\.windsurfrules|copilot-instructions\.md)$/.test(file)
    || /(?:^|\/)(?:(?:\.agents|\.claude|\.cursor|\.windsurf)\/(?:skills|rules)|\.github\/instructions|skills)\//.test(file);
}
function audience(file) {
  if (isInstruction(file)) return 'agent-instruction';
  if (/THIRD_PARTY_NOTICES|(?:^|\/)SECURITY\.md$/.test(file)) return 'legal-or-security-policy';
  if (/^docs\/(?:architecture\.md|providers\/|testing\.md|desktop-account-owners\.md|plugins\/distribution-design\.md)/.test(file)) return 'developer-knowledge';
  if (/^(?:\.github\/|CONTRIBUTING\.md|native\/)/.test(file)) return 'contributor-workflow';
  return 'public-or-author-documentation';
}
function isDocument(file) {
  return /\.(?:md|mdx|mdc|rst|adoc)$/i.test(file) || isInstruction(file);
}
function inventory(root, ref = BASELINE) {
  const tree = execFileSync('git', ['ls-tree', '-r', '-l', '-z', ref], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return tree.split('\0').filter(Boolean).map(entry => {
    const match = entry.match(/^(\d+) (\w+) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/);
    if (!match) throw new Error('Unrecognized git tree entry');
    return { path: match[5], bytes: Number(match[4]), blob: match[3], type: match[2] };
  }).filter(entry => entry.type === 'blob' && isDocument(entry.path))
    .map(({ type: _type, ...entry }) => ({ ...entry, audience: audience(entry.path) }))
    .sort((a, b) => a.path.localeCompare(b.path, 'en'));
}
// Paragraphs are retrieval units, not claims. Do not manufacture semantic
// classifications: unreviewed units stay explicitly unreviewed.
function units(text) {
  const lines = text.split('\n');
  const output = [];
  let start = 0;
  while (start < lines.length) {
    if (!lines[start].trim()) { start += 1; continue; }
    let end = start + 1;
    while (end < lines.length && lines[end].trim()) end += 1;
    const value = lines.slice(start, end).join('\n');
    output.push({ startLine: start + 1, endLine: end, sha256: crypto.createHash('sha256').update(value).digest('hex'), classification: null, review: 'unreviewed', text: value });
    start = end;
  }
  return output;
}
if (require.main === module) {
  const root = path.resolve(__dirname, '../..');
  const ref = process.argv[2] || BASELINE;
  const out = path.resolve(process.argv[3] || path.join(root, 'tmp', 'agent-context-inventory'));
  fs.mkdirSync(out, { recursive: true });
  const entries = inventory(root, ref);
  fs.writeFileSync(path.join(out, 'inventory.json'), `${JSON.stringify({ ref, semanticReviewComplete: false, entries }, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'inventory.tsv'), ['bytes\taudience\tpath', ...entries.map(entry => `${entry.bytes}\t${entry.audience}\t${entry.path}`)].join('\n') + '\n');
  const claims = [];
  for (const entry of entries) {
    const text = execFileSync('git', ['show', `${ref}:${entry.path}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    for (const unit of units(text)) claims.push(JSON.stringify({ path: entry.path, ...unit }));
  }
  fs.writeFileSync(path.join(out, 'unreviewed-units.jsonl'), `${claims.join('\n')}\n`);
  console.log(JSON.stringify({ files: entries.length, bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0), instructionFiles: entries.filter(entry => entry.audience === 'agent-instruction').length, semanticReviewComplete: false }));
}
module.exports = { BASELINE, audience, inventory, isDocument, isInstruction, units };
