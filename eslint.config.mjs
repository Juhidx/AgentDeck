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

export default defineConfig([
  { ignores: ['dist/**'] },
  {
    files: ['src/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.node },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', unusedOptions],
    },
  },
  {
    files: ['src/runtime/**/*.ts'],
    // The standalone runtime loads provider and transport modules on demand.
    rules: { '@typescript-eslint/no-require-imports': 'off' },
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
    rules: { 'no-unused-vars': ['error', unusedOptions] },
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
