import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import unusedImportsPlugin from "eslint-plugin-unused-imports";
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const authzPlugin = require("./tools/eslint-rules/authz.cjs");
const emailDoorPlugin = require("./tools/eslint-rules/email-door.cjs");
const moduleBoundariesPlugin = require("./tools/eslint-rules/module-boundaries.cjs");

export default [
  {
    ignores: ["node_modules/", "dist/", "build/", ".next/", "coverage/", "*.config.js"]
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2020,
        sourceType: "module"
      }
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
      "unused-imports": unusedImportsPlugin,
      "email-door": emailDoorPlugin,
      "module-boundaries": moduleBoundariesPlugin
    },
    rules: {
      "prefer-const": "error",
      "email-door/no-direct-email-helper": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": ["warn", {
        args: "all",
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_"
      }],
      "unused-imports/no-unused-imports": "error",

      "no-trailing-spaces": "error",
      "eol-last": ["error", "always"],
      "quotes": ["error", "double", { avoidEscape: true, allowTemplateLiterals: true }],
      "semi": ["error", "always"],
      "comma-dangle": ["error", "never"],
      "indent": ["warn", 2, { SwitchCase: 1 }],
      "comma-spacing": ["error", { before: false, after: true }],
      "key-spacing": ["error", { beforeColon: false, afterColon: true, mode: "strict" }],
      "keyword-spacing": ["error", { before: true, after: true }],
      "space-infix-ops": "error",
      "no-multi-spaces": ["error", { ignoreEOLComments: true }],
      "block-spacing": ["error", "always"],

      "brace-style": ["error", "1tbs", { allowSingleLine: true }],
      curly: ["error", "multi-line"],
      "nonblock-statement-body-position": ["error", "beside"],

      "object-curly-spacing": ["error", "always"],
      "object-curly-newline": ["error", {
        ObjectExpression: { multiline: true },
        ObjectPattern: { multiline: true },
        ImportDeclaration: { multiline: true },
        ExportDeclaration: { multiline: true }
      }],
      "object-property-newline": ["error", { allowAllPropertiesOnSameLine: true }],

      "array-bracket-spacing": ["error", "never"],
      "array-bracket-newline": ["error", { multiline: true, minItems: 8 }],
      "array-element-newline": ["error", { ArrayExpression: "consistent", ArrayPattern: { minItems: 8 } }],

      "function-paren-newline": ["error", "consistent"],
      "function-call-argument-newline": ["error", "consistent"],

      "max-len": ["warn", {
        code: 250,
        ignoreStrings: true,
        ignoreTemplateLiterals: true,
        ignoreComments: true,
        ignoreUrls: true,
        ignoreRegExpLiterals: true
      }],

      "module-boundaries/no-cross-module-import": "error"
    }
  },
    {
    files: ["src/modules/**/controllers/**/*.ts"],
    plugins: { authz: authzPlugin },
    rules: {
      // ponytail: backlog cleared — all handlers gated or // authz-exempt annotated; rules now enforcing
      "authz/require-checkaccess": "error",
      "authz/no-untrusted-churchid": "error"
    }
  },
  {
    // Special rules for files that need cross-module access
    files: [
      "src/app.ts",
      "src/routes.ts",
      "src/lambda/**/*.ts",
      "src/shared/infrastructure/RepoManager.ts",
      "src/shared/helpers/StripeHelper.ts",
      "src/modules/*/index.ts"
    ],
    rules: {
      "module-boundaries/no-cross-module-import": "off"
    }
  }
];
