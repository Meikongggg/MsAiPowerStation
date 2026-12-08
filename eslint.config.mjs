import path from 'node:path';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Custom ESLint rule enforcing MOD-002 / ARCH-MOD-01:
 * Files under packages/core/src/modules/<A>/** MUST NOT directly import
 * files under packages/core/src/modules/<B>/** (where A !== B).
 */
const noCrossModuleImportRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow direct cross-module imports under packages/core/src/modules/*',
    },
    schema: [],
    messages: {
      crossModule:
        'ARCH-MOD-01 / MOD-002 violation: module "{{from}}" cannot directly import module "{{to}}". Communicate via @powerstation/shared contracts and PowerKernel Registry/EventBus.',
    },
  },
  create(context) {
    const filename = context.filename.replace(/\\/g, '/');
    const match = filename.match(/\/packages\/core\/src\/modules\/([^/]+)\//);
    if (!match) return {};
    const currentModule = match[1];

    function checkImportSource(node, sourceValue) {
      if (typeof sourceValue !== 'string') return;
      if (!sourceValue.startsWith('.')) return;
      const resolved = path.resolve(path.dirname(filename), sourceValue).replace(/\\/g, '/');
      const targetMatch = resolved.match(/\/packages\/core\/src\/modules\/([^/]+)(?:\/|$)/);
      if (targetMatch && targetMatch[1] !== currentModule && targetMatch[1] !== 'index.js' && targetMatch[1] !== 'index.ts') {
        context.report({
          node,
          messageId: 'crossModule',
          data: {
            from: currentModule,
            to: targetMatch[1],
          },
        });
      }
    }

    return {
      ImportDeclaration(node) {
        checkImportSource(node.source, node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkImportSource(node.source, node.source.value);
      },
      ExportAllDeclaration(node) {
        if (node.source) checkImportSource(node.source, node.source.value);
      },
      ImportExpression(node) {
        if (node.source && node.source.type === 'Literal') {
          checkImportSource(node.source, node.source.value);
        }
      },
    };
  },
};

const powerstationPlugin = {
  rules: {
    'no-cross-module-import': noCrossModuleImportRule,
  },
};

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/.wrangler/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  // ARCH-MOD-01 / MOD-002: Zero cross-module direct imports under packages/core/src/modules/*
  {
    files: ['packages/core/src/modules/**/*.{ts,tsx,js,mjs}'],
    plugins: {
      powerstation: powerstationPlugin,
    },
    rules: {
      'powerstation/no-cross-module-import': 'error',
    },
  },
  // ARCH-REPO-02: @powerstation/shared must have zero Node built-in or sibling package imports
  {
    files: ['packages/shared/src/**/*.{ts,js}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', 'fs', 'path', 'crypto', 'child_process', 'os', 'http', 'https', 'net', 'stream', 'url'],
              message: 'ARCH-REPO-02: @powerstation/shared must not import Node built-in modules.',
            },
            {
              group: ['@powerstation/*'],
              message: 'ARCH-REPO-02: @powerstation/shared must not depend on other workspace packages.',
            },
          ],
        },
      ],
    },
  },
  // ARCH-REPO-02: @powerstation/web and @powerstation/cf-edge must not import @powerstation/core
  {
    files: ['packages/web/src/**/*.{ts,tsx,js}', 'packages/cf-edge/src/**/*.{ts,js}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@powerstation/core', '@powerstation/core/*'],
              message: 'ARCH-REPO-02: web and cf-edge packages must not directly depend on @powerstation/core.',
            },
          ],
        },
      ],
    },
  },
);
