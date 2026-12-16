import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    // All child processes in the main process must go through the sbx microVM.
    files: ['src/electron/**/*.ts'],
    ignores: ['src/electron/sandbox.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'child_process',
              message: 'Use sandboxSpawn() from ./sandbox.js so processes run in the sbx microVM.',
            },
            {
              name: 'node:child_process',
              message: 'Use sandboxSpawn() from ./sandbox.js so processes run in the sbx microVM.',
            },
          ],
        },
      ],
    },
  },
])
