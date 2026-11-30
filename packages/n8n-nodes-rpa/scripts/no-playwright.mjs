// The setup bundle (scripts/build-setup.mjs) works without a browser: the engine's step parser comes in from its own
// files (setup/check.mts), and nothing may reach Playwright (the engine's index does). A vite plugin that stops the build
// at the first import of Playwright, and the check of the bundled packages after it.
const PLAYWRIGHT = /^(playwright|playwright-core|@playwright\/[^/]+)(\/|$)/;
export const playwrightRefused = (what) => new Error(`dist/setup.mjs reaches Playwright (${what}): import the engine's modules that do not, never its index.`);
export const noPlaywright = {
  name: 'no-playwright',
  enforce: 'pre',
  resolveId(source, importer) {
    if (PLAYWRIGHT.test(source)) throw playwrightRefused(`${source}, from ${importer}`);
    return null;
  },
};
/** The bundled package folders (under node_modules) that are Playwright's. */
export const playwrightFolders = (folders) => folders.filter((folder) => /\/node_modules\/(playwright|playwright-core|@playwright\/[^/]+)$/.test(folder));
