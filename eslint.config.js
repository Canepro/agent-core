import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

// Static I/O fence replacing the deleted io-manifest AST snapshot rig.
const ioFenceSyntax = [
  { selector: "CallExpression[callee.object.name='Reflect'][arguments.0.name=/^(?:globalThis|process)$/]", message: "No Reflect access on globalThis or process in production code." },
  { selector: "MemberExpression[computed=true][object.name=/^(?:globalThis|process)$/]", message: "No computed member access on globalThis or process in production code." },
  { selector: "MemberExpression[computed=true]:not([property.type='Literal'])[object.name=/^(?:pg|pool|client)$/]", message: "No dynamic member access on pg clients in production code." },
  { selector: "ImportExpression[source.value=/(?:^|\\/)matcher(?:\\.[cm]?[jt]s)?$/]", message: "Import secret matching through service/secrets/registered.ts, not dynamically from matcher.ts." },
  { selector: "ImportExpression[source.type='TemplateLiteral'][source.expressions.length=0][source.quasis.0.value.cooked=/(?:^|\\/)matcher(?:\\.[cm]?[jt]s)?$/]", message: "Import secret matching through service/secrets/registered.ts, not dynamically from matcher.ts." },
];

export default defineConfig([
  globalIgnores(["**/node_modules/**", ".runtime/**", ".skills/**", "**/*.zip"]),
  js.configs.recommended,
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: globals.node,
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-nocheck": true, "ts-ignore": true, "ts-expect-error": "allow-with-description" }],
    },
  },
  {
    // Mastra deprecates the memory option lastMessages in favour of messageHistory, a token budget with no message
    // count. The engine sets both to keep its 40-message cap (docs/how-it-works.md), so only this file may use it.
    files: ["service/agent.ts"],
    rules: {
      "@typescript-eslint/no-deprecated": ["error", { allow: [{ from: "package", package: "@mastra/memory", name: "MemoryOptions" }] }],
    },
  },
  {
    files: ["**/*.test.ts", "service/test/**"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: ["**/*.ts"],
    ignores: ["**/*.test.ts", "service/test/**", "tools/test/**", "service/secrets/registered.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: [{
        regex: "(^|/)secrets/matcher(\\.[cm]?[jt]s)?$|^\\./matcher(\\.[cm]?[jt]s)?$",
        allowTypeImports: true,
        message: "Import secret matching through service/secrets/registered.ts, not matcher.ts directly.",
      }] }],
    },
  },
  {
    files: ["**/*.ts"],
    ignores: ["**/*.test.ts", "service/test/**", "tools/test/**"],
    rules: {
      "no-eval": "error",
      "no-new-func": "error",
      "no-restricted-syntax": ["error",
        { selector: 'Identifier[name="whileCurrent"]', message: "Only the control boundary may call whileCurrent." },
        { selector: 'Literal[value="whileCurrent"]', message: "Only the control boundary may call whileCurrent." },
        { selector: 'TemplateLiteral[expressions.length=0][quasis.0.value.cooked="whileCurrent"]', message: "Only the control boundary may call whileCurrent." },
        ...ioFenceSyntax,
        { selector: "ImportExpression[source.value=/^unpdf(?:\\/|$)/]", message: "Import only getDocumentProxy from unpdf, statically (unpack-worker.ts)." },
        { selector: "ImportExpression[source.type='TemplateLiteral'][source.expressions.length=0][source.quasis.0.value.cooked=/^unpdf(?:\\/|$)/]", message: "Import only getDocumentProxy from unpdf, statically (unpack-worker.ts)." },
      ],
    },
  },
  {
    // The PDF text read keeps unpdf's image decoders unregistered; registering them is process-wide and would run the
    // JBIG2 and OpenJPEG decoders on images inside a hostile PDF's font glyphs. Only getDocumentProxy is imported.
    rules: {
      "no-restricted-imports": ["error", {
        paths: [{ name: "unpdf", allowImportNames: ["getDocumentProxy"], message: "Only getDocumentProxy is imported from unpdf: its other methods register the image decoders (unpack-worker.ts)." }],
        patterns: [{ group: ["unpdf/*"], message: "Import only getDocumentProxy from unpdf; its pdfjs build is not used directly (unpack-worker.ts)." }],
      }],
    },
  },
  {
    files: ["**/*.js"],
    languageOptions: { globals: globals.node },
  },
]);
