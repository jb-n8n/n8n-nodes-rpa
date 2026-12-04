import { configs } from '@n8n/eslint-plugin-community-nodes';
import tseslint from 'typescript-eslint';

const base = configs.recommendedWithoutN8nCloudSupport;
const rules = {
  ...base.rules,
  // The engine (and playwright-core) are runtime dependencies by design: this is an unverified,
  // self-hosted-only package. CONTRIBUTING.md lists what n8n's full scan reports. n8n Cloud cannot run it.
  '@n8n/community-nodes/no-runtime-dependencies': 'off',
  // usableAsTool is omitted on purpose: tool conversion drops the model input and the
  // extra outputs, and n8n-workflow only allows `usableAsTool: true`, so it cannot be set to false.
  '@n8n/community-nodes/node-usable-as-tool': 'off',
  // The n8n-workflow peer names the n8n versions the node supports (docs/reference/compatibility.md, tested by
  // .github/workflows/n8n-compat.yml) instead of "*". It is optional, so npm never installs it: n8n's own copy is used.
  '@n8n/community-nodes/valid-peer-dependencies': 'off',
  // The node takes several credentials at once, and they belong to different people: the browser service or RPA Control
  // (whoever runs the installation), a site login (the bot's account), the key that approves steps (approvers only) and
  // the public keys that check approvals (every bot). One credential would hand the approval key to every workflow
  // that runs a bot.
  '@n8n/community-nodes/single-credential-per-node': 'off',
};

export default [
  { ignores: ['dist/**', 'node_modules/**', 'test/**', 'scripts/**', 'templates/**', 'template-src/**', 'vitest.config.mts', 'eslint.config.mjs'] },
  { files: ['**/*.ts'], plugins: base.plugins, languageOptions: { parser: tseslint.parser }, rules },
  {
    files: ['package.json'],
    plugins: base.plugins,
    languageOptions: { parser: tseslint.parser, parserOptions: { extraFileExtensions: ['.json'] } },
    rules,
  },
];
