import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const ignores = { ignores: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**'] };

const scripts = {
  files: ['**/*.{js,mjs}'],
  ...js.configs.recommended,
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    globals: { ...globals.node, ...globals.browser },
  },
};

const tsConfigs = tseslint.configs.recommended.map((config) => ({
  ...config,
  files: ['**/*.{ts,tsx}'],
}));

const tsRules = {
  files: ['**/*.{ts,tsx}'],
  languageOptions: { globals: { ...globals.node, ...globals.browser } },
  rules: {
    'no-undef': 'off',
    '@typescript-eslint/no-unused-vars': [
      'error',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
    ],
  },
};

export default [ignores, scripts, ...tsConfigs, tsRules];
