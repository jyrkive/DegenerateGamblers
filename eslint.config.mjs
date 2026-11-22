// @ts-check
import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const sharedRules = {
  // Shadowing is banned outright: no reuse of any outer or global name,
  // including names hoisted from later in the same scope.
  "@typescript-eslint/no-shadow": [
    "error",
    {
      hoist: "all",
      builtinGlobals: true,
      ignoreTypeValueShadow: false,
      ignoreFunctionTypeParameterNameValueShadow: false,
    },
  ],
  "no-shadow": "off",
  "no-var": "error",
  "prefer-const": "error",
  eqeqeq: ["error", "always"],
  curly: ["error", "all"],
  "no-param-reassign": ["error", { props: true }],
  "no-console": "off",
  "@typescript-eslint/explicit-function-return-type": [
    "error",
    { allowExpressions: true, allowTypedFunctionExpressions: true },
  ],
  "@typescript-eslint/explicit-module-boundary-types": "error",
  "@typescript-eslint/switch-exhaustiveness-check": "error",
  "@typescript-eslint/no-non-null-assertion": "error",
  "@typescript-eslint/no-unnecessary-condition": "error",
  "@typescript-eslint/prefer-readonly": "error",
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/consistent-type-imports": "error",
  "@typescript-eslint/no-import-type-side-effects": "error",
  "@typescript-eslint/naming-convention": [
    "error",
    { selector: "default", format: ["camelCase"] },
    { selector: "variable", format: ["camelCase", "UPPER_CASE"] },
    { selector: "typeLike", format: ["PascalCase"] },
    { selector: "enumMember", format: ["PascalCase"] },
  ],
};

export default tseslint.config(
  {
    ignores: ["dist/**", "output/**", "node_modules/**", "eslint.config.mjs"],
  },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    files: ["src/**/*.ts"],
    ignores: ["src/viewer/web/**", "src/repl/guest/**"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: sharedRules,
  },
  {
    // The root vitest config is typed through its own tsconfig, with the same rules.
    files: ["vitest.config.ts"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: globals.node,
      parserOptions: {
        project: ["./tsconfig.tooling.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: sharedRules,
  },
  {
    // The guest prelude runs inside the isolate: no node or browser globals, and its own tsconfig.
    files: ["src/repl/guest/**/*.ts"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {},
      parserOptions: {
        project: ["./src/repl/guest/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: sharedRules,
  },
  {
    // The viewer page runs in the browser, with its own tsconfig (DOM lib) and the same rules.
    files: ["src/viewer/web/**/*.ts"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: globals.browser,
      parserOptions: {
        project: ["./tsconfig.web.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: sharedRules,
  },
);
