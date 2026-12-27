/**
 * Lint rules for the scripts here. The root `eslint.config.js` leaves out these files. Only rules that find real
 * mistakes, none about style.
 *   npx eslint --config scripts/eslint.config.mjs "scripts/*.cjs"
 */
export default [
    {
        files: ['**/*.cjs'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'commonjs',
            globals: {
                require: 'readonly',
                module: 'writable',
                exports: 'writable',
                process: 'readonly',
                console: 'readonly',
                Buffer: 'readonly',
                __dirname: 'readonly',
                __filename: 'readonly',
                setTimeout: 'readonly',
                clearTimeout: 'readonly',
                setInterval: 'readonly',
                clearInterval: 'readonly',
                URL: 'readonly',
                TextEncoder: 'readonly',
                TextDecoder: 'readonly',
                fetch: 'readonly',
                AbortController: 'readonly',
                structuredClone: 'readonly',
                // Used only inside `page.evaluate(...)`, which runs in the page. ESLint can't tell those callbacks
                // apart, so a wrong use of `document` elsewhere is not found.
                window: 'readonly',
                document: 'readonly',
                localStorage: 'readonly',
                sessionStorage: 'readonly',
                indexedDB: 'readonly',
                Event: 'readonly',
                MouseEvent: 'readonly',
                KeyboardEvent: 'readonly',
                HTMLElement: 'readonly',
                navigator: 'readonly',
                location: 'readonly',
            },
        },
        rules: {
            'no-undef': 'error',
            'no-unused-vars': ['error', { args: 'none' }],
            'no-dupe-keys': 'error',
            'no-dupe-args': 'error',
            'no-duplicate-case': 'error',
            'no-unreachable': 'error',
            'no-constant-condition': 'error',
            'no-func-assign': 'error',
            'no-import-assign': 'error',
            'no-self-assign': 'error',
            'no-sparse-arrays': 'error',
            'no-cond-assign': 'error',
            'no-dupe-else-if': 'error',
            'no-unsafe-negation': 'error',
            'use-isnan': 'error',
            'valid-typeof': 'error',
        },
    },
];
