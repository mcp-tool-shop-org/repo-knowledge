import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['dist/', 'node_modules/', 'test/fixtures/', 'src/**/*.js', 'scripts/'],
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSAsExpression > CallExpression[callee.property.name=/^(get|all|iterate)$/][callee.object.callee.property.name="prepare"]',
          message: 'Use typed query helpers (queryOne/queryAll/queryCount/decodeRepoRow) instead of casting raw better-sqlite3 .get()/.all()/.iterate() results.',
        },
        {
          selector: 'TSAsExpression > CallExpression[callee.property.name=/^(get|all|iterate)$/][callee.object.name=/stmt/i]',
          message: 'Use typed query helpers (queryOne/queryAll/queryCount/decodeRepoRow) instead of casting prepared statement .get()/.all()/.iterate() results.',
        },
      ],
    },
  },
);
