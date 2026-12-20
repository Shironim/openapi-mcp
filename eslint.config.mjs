import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import importX from "eslint-plugin-import-x";
import unusedImports from "eslint-plugin-unused-imports";

const isFast = process.env.ESLINT_FAST === "1";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "build/**",
      "coverage/**",
      ".verity/**",
      ".septum/**",
      ".strata/**",
      "docs/**",
      "scripts/**",
      "tests/**",
      "eslint.config.mjs",
    ],
  },
  js.configs.recommended,
  ...(isFast
    ? tseslint.configs.recommended
    : tseslint.configs.strictTypeChecked),
  {
    languageOptions: isFast
      ? {}
      : {
          parserOptions: {
            projectService: true,
            tsconfigRootDir: import.meta.dirname,
          },
        },
    plugins: { "import-x": importX, "unused-imports": unusedImports },
    settings: {
      "import-x/resolver": { typescript: { alwaysTryTypes: true }, node: true },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": "off",
      "unused-imports/no-unused-imports": "error",
      ...(isFast ? {} : { "import-x/no-cycle": "error" }),
      "import-x/no-duplicates": "error",
      "import-x/no-restricted-paths": [
        "error",
        {
          zones: [
            {
              target: "./src/telemetry",
              from: ["./src/engine", "./src/cli", "./src/mcp"],
              message: "Layer violation: src/telemetry must not depend on engine/cli/mcp.",
            },
            {
              target: "./src/engine",
              from: ["./src/cli", "./src/mcp"],
              message: "Layer violation: src/engine must not depend on cli/mcp.",
            },
          ],
        },
      ],
      "no-debugger": "error",
      "no-empty": ["error", { allowEmptyCatch: false }],
    },
  },
  {
    // Legacy quarantine: keep non-layer rules non-blocking while locking layer boundaries hard.
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/use-unknown-in-catch-callback-variable": "off",
      "@typescript-eslint/no-dynamic-delete": "off",
      "@typescript-eslint/no-deprecated": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "no-useless-escape": "off",
      "@typescript-eslint/no-extraneous-class": "off",
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
      "prefer-const": "off",
    },
  },
  prettier,
);
