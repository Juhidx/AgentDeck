import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { builtinModules } from 'node:module';

const unusedOptions = {
  args: 'all',
  argsIgnorePattern: '^_',
  caughtErrorsIgnorePattern: '^_',
  varsIgnorePattern: '^_',
  ignoreRestSiblings: true,
};

const childProcessRestrictions = [
  {
    name: 'node:child_process',
    importNames: ['exec', 'execSync'],
    message: 'Use execFile or spawn with explicit argument arrays instead of shell-invoking exec/execSync.',
  },
  {
    name: 'child_process',
    message: 'Use node:child_process (execFile or spawn) instead of bare child_process.',
  },
];

const webviewSinkRules = {
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-restricted-properties': [
    'error',
    { property: 'innerHTML', message: 'Use DOM node creation and textContent instead of innerHTML.' },
    { property: 'outerHTML', message: 'Use DOM node creation and textContent instead of outerHTML.' },
    { property: 'insertAdjacentHTML', message: 'Use DOM node creation instead of insertAdjacentHTML.' },
    { object: 'document', property: 'write', message: 'Do not use document.write in webviews.' },
    { object: 'document', property: 'writeln', message: 'Do not use document.writeln in webviews.' },
  ],
};
const webviewBoundary = { regex: '^(?:\\.\\./)+webview(?:/|$)', message: 'Keep browser code in src/webview.' };

export default defineConfig([
  { ignores: ['dist/**', 'media/modules/**'] },
  {
    files: ['src/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', unusedOptions],
      // Template-method base hooks and lock callbacks intentionally return Promises without local awaits.
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-restricted-imports': ['error', { paths: childProcessRestrictions }],
    },
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vscode', message: 'src/shared must remain independent of the VS Code API.' },
            ...builtinModules.map(name => ({ name, message: 'src/shared must remain pure and independent of Node.js APIs.' })),
          ],
          patterns: [
            { group: ['node:*'], message: 'src/shared must remain pure and independent of Node.js APIs.' },
            { group: ['../runtime', '../runtime/*', '../extension', '../extension/*'], message: 'src/shared cannot depend on src/runtime or src/extension.' },
            webviewBoundary,
          ],
        },
      ],
    },
  },
  {
    files: ['src/runtime/**/*.ts'],
    // The standalone runtime loads provider and transport modules on demand.
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vscode', message: 'src/runtime must stay usable with VS Code closed.' },
            ...childProcessRestrictions,
          ],
          patterns: [
            { group: ['../extension', '../extension/*', '../../extension', '../../extension/*'], message: 'src/runtime cannot depend on src/extension.' },
            webviewBoundary,
          ],
        },
      ],
    },
  },
  {
    files: ['src/runtime/hooks/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vscode', message: 'src/runtime must stay usable with VS Code closed.' },
            { name: 'node:http', message: 'Keep node:http off the hot hook dispatch path; load transport modules lazily.', allowTypeImports: true },
            { name: 'node:https', message: 'Keep node:https off the hot hook dispatch path; load transport modules lazily.', allowTypeImports: true },
            ...childProcessRestrictions,
          ],
          patterns: [
            {
              group: ['../sources', '../sources/*'],
              message: 'Keep src/runtime/sources off the hot hook dispatch path; lazy-load on demand.',
              allowTypeImports: true,
            },
            { group: ['../../extension', '../../extension/*'], message: 'src/runtime cannot depend on src/extension.' },
            webviewBoundary,
          ],
        },
      ],
    },
  },
  {
    files: ['src/extension/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'node:fs', message: 'Keep direct filesystem access in src/runtime.' },
            { name: 'node:fs/promises', message: 'Keep direct filesystem access in src/runtime.' },
            { name: 'fs', message: 'Keep direct filesystem access in src/runtime.' },
            { name: 'fs/promises', message: 'Keep direct filesystem access in src/runtime.' },
            ...childProcessRestrictions,
          ],
          patterns: [webviewBoundary],
        },
      ],
    },
  },
  {
    files: ['scripts/**/*.cjs', 'test/**/*.cjs'],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
    rules: { 'no-unused-vars': ['error', unusedOptions] },
  },
  {
    files: ['src/webview/**/*.ts'],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { projectService: false, project: './tsconfig.webview.json' },
    },
    rules: {
      ...webviewSinkRules,
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: ['vscode', ...builtinModules],
        patterns: [
          { group: ['node:*'] },
          { regex: '^(?:\\.\\./)+(?:runtime|extension)(?:/|$)' },
        ],
      }],
    },
  },
]);
