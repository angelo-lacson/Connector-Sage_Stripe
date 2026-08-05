import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules/**', 'dist/**', 'coverage/**'] },
  js.configs.recommended,
  // Deliberately the non-type-checked rule set. `tsc --noEmit` already runs as a
  // separate check, and the type-aware rules that would add value here
  // (no-floating-promises, no-misused-promises) have nothing to inspect while
  // packages/core is entirely synchronous and pure. Enabling them costs minutes
  // per run for zero findings.
  //
  // TODO: switch to recommendedTypeChecked and re-enable the promise rules when
  // apps/ingress and apps/worker land — that is the point at which an unhandled
  // rejection could silently drop a financial event.
  ...tseslint.configs.recommended,
  {
    rules: {
      // Non-null assertions are used on parsed CSV fields whose arity is already
      // validated, and on fixture indexing in tests.
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'always'],
      'no-console': 'warn',
    },
  },
  {
    // scripts/ are operator-facing CLIs; printing to stdout is the whole point.
    files: ['scripts/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
);
