import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Existing violations from before CI was added. They are reported as warnings
  // in these files only; every other file still fails on them.
  // Remove a file from this list once it is fixed.
  {
    files: [
      "src/app/page.tsx",
      "src/app/renewals/page.tsx",
      "src/app/settings/page.tsx",
      "src/app/components/subscriptions/FilterBar.tsx",
      "src/app/components/subscriptions/UpdateSubscriptionModal.tsx",
    ],
    rules: {
      "react-hooks/immutability": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/static-components": "warn",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
