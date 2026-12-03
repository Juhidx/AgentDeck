import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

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

export default defineConfig([
  { ignores: ['dist/**'] },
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
          ],
          patterns: [
            { group: ['node:*'], message: 'src/shared must remain pure and independent of Node.js APIs.' },
            { group: ['../runtime', '../runtime/*', '../extension', '../extension/*'], message: 'src/shared cannot depend on src/runtime or src/extension.' },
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
    files: ['media/**/*.js'],
    extends: [js.configs.recommended],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser, acquireVsCodeApi: 'readonly' },
    },
    rules: {
      'no-unused-vars': ['error', unusedOptions],
      ...webviewSinkRules,
    },
  },
  // The dashboard loads these as classic scripts with a shared global scope.
  {
    files: ['media/accounts.js'],
    languageOptions: { globals: { feedbackText: 'readonly' } },
  },
  {
    files: ['media/dashboard.js'],
    languageOptions: { globals: { AccountPanel: 'readonly', dashboardActivity: 'readonly' } },
  },
  {
    files: ['media/activity.js'],
    languageOptions: {
      globals: {
        antigravityPools: 'readonly',
        feedbackText: 'readonly',
        providerDisplayName: 'readonly',
        providerPresentation: 'readonly',
        vscode: 'readonly',
      },
    },
  },
]);
