'use strict';

const path = require('node:path');
const { isBuiltin } = require('node:module');

function stringValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function property(node) {
  return node.computed ? stringValue(node.property) : node.property.name;
}

function loader(node) {
  return node.type === 'Identifier' ? node.name === 'require'
    : node.type === 'MemberExpression' && node.object.type === 'Identifier'
      && ((node.object.name === 'require' && property(node) === 'resolve')
        || (node.object.name === 'module' && property(node) === 'require'));
}

const portable = {
  meta: {
    type: 'problem',
    schema: [{ type: 'object', properties: { worker: { type: 'boolean' } }, additionalProperties: false }],
    messages: {
      builtin: 'Portable Worker code cannot load Node builtin "{{id}}".',
      dynamic: 'Portable dependencies require a direct loader call and a static string.',
      outside: 'Standalone Worker import "{{id}}" escapes worker/.',
    },
  },
  create(context) {
    const root = context.options[0]?.worker ? path.resolve(context.cwd, 'worker') : null;
    function check(node, source) {
      const id = stringValue(source);
      if (id === null) return context.report({ node, messageId: 'dynamic' });
      if (id.startsWith('node:') || isBuiltin(id)) return context.report({ node, messageId: 'builtin', data: { id } });
      if (!root) return;
      // Check Windows separators on POSIX too. This lint is not a sandbox for
      // arbitrary eval or hostile JavaScript; existing closure tests also run.
      const portablePath = id.replace(/\\/g, '/');
      if (/^(?:file:|\/|[A-Za-z]:\/)/.test(portablePath)) {
        context.report({ node, messageId: 'outside', data: { id } });
      } else if (portablePath.startsWith('.')) {
        const relative = path.relative(root, path.resolve(path.dirname(context.filename), portablePath));
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          context.report({ node, messageId: 'outside', data: { id } });
        }
      }
    }
    return {
      ImportDeclaration(node) { check(node, node.source); },
      ExportNamedDeclaration(node) { if (node.source) check(node, node.source); },
      ExportAllDeclaration(node) { check(node, node.source); },
      ImportExpression(node) { check(node, node.source); },
      CallExpression(node) { if (loader(node.callee)) check(node, node.arguments[0]); },
      'Program:exit'() {
        for (const scope of context.sourceCode.scopeManager.scopes) {
          for (const reference of scope.references) {
            const node = reference.identifier;
            if (node.name !== 'require' || reference.resolved?.defs.length) continue;
            const parent = node.parent;
            if (parent.type === 'CallExpression' && parent.callee === node) continue;
            if (parent.type === 'MemberExpression' && parent.object === node
              && property(parent) === 'resolve' && parent.parent.type === 'CallExpression'
              && parent.parent.callee === parent) continue;
            context.report({ node, messageId: 'dynamic' });
          }
        }
      },
    };
  },
};

const checked = {
  meta: { type: 'problem', schema: [], messages: { required: 'New shared modules require a leading // @ts-check, without @ts-nocheck.' } },
  create(context) {
    return {
      Program(node) {
        const source = context.sourceCode;
        const first = source.getFirstToken(node);
        const directives = source.getAllComments().filter(comment => comment.type === 'Line'
          && (!first || comment.range[1] <= first.range[0]) && /^\s*@ts-(?:no)?check\b/.test(comment.value));
        if (!directives.length || directives.some(comment => /@ts-nocheck\b/.test(comment.value))) {
          context.report({ node, messageId: 'required' });
        }
      },
    };
  },
};

module.exports = { rules: { 'portable-dependencies': portable, 'require-ts-check': checked } };
