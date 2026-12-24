const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['coverage/'] },
  js.configs.recommended,
  {
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
  },
  {
    files: ['src/__tests__/**'],
    languageOptions: { globals: globals.jest },
  },
];
