// Builds the step editor page: editor/editor.html with editor/editor.css and editor/editor.mts (bundled with the
// engine's own step check, the one `steps check` runs) put inside it, and a Content-Security-Policy meta tag that lets
// only that one script and that one style run. scripts/build-templates.mjs writes the page into RPA: Import and approve
// a bot (the Step editor page node), where n8n serves it; test/step-editor.test.ts checks the page.
//
// The page takes in no package: every import must be a file of this repository, so the page holds no code from npm.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const EDITOR = join(ROOT, 'editor');

/** A vite plugin that stops the build at an import of anything but a file: the page bundles no package. */
const filesOnly = {
  name: 'files-only',
  enforce: 'pre',
  resolveId(source, importer) {
    if (importer && !source.startsWith('.') && !source.startsWith('/') && !source.startsWith('\0')) {
      throw new Error(`the step editor page imports "${source}" (from ${importer}): it may import only files of this repository`);
    }
    return null;
  },
};

/** The bundled script: editor.mts and what it imports, minified, as one classic script. */
async function script() {
  const out = await build({
    root: ROOT,
    configFile: false,
    logLevel: 'warn',
    plugins: [filesOnly],
    build: {
      write: false,
      minify: true,
      target: 'es2022',
      lib: { entry: join(EDITOR, 'editor.mts'), formats: ['iife'], name: 'rpaStepEditor', fileName: () => 'editor.js' },
    },
  });
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output).filter((c) => c.type === 'chunk');
  if (chunks.length !== 1) throw new Error(`the step editor bundles into ${chunks.length} chunks, not one`);
  const code = chunks[0].code.trim();
  // The script sits inside <script>…</script>: nothing in it may end that element or open an HTML comment there.
  if (/<\/script|<!--/i.test(code)) throw new Error('the step editor script holds "</script" or "<!--"');
  return code;
}

const sha256 = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/** The page's Content-Security-Policy: only its own script and style, no request of any kind. */
export function editorPolicy(scriptText, styleText) {
  return [
    "default-src 'none'", `script-src ${sha256(scriptText)}`, `style-src ${sha256(styleText)}`,
    "connect-src 'none'", "img-src 'none'", "form-action 'none'", "base-uri 'none'",
  ].join('; ');
}

/** The whole page, as n8n serves it. */
export async function buildEditorPage() {
  const html = readFileSync(join(EDITOR, 'editor.html'), 'utf8').replace(/\r\n/g, '\n');
  const style = readFileSync(join(EDITOR, 'editor.css'), 'utf8').replace(/\r\n/g, '\n').trim();
  const code = await script();
  const parts = html.split(/(<!-- POLICY -->|<!-- STYLE -->|<!-- SCRIPT -->)/);
  if (parts.length !== 7) throw new Error('editor/editor.html must hold <!-- POLICY -->, <!-- STYLE --> and <!-- SCRIPT --> once each');
  const fill = {
    '<!-- POLICY -->': `<meta http-equiv="Content-Security-Policy" content="${editorPolicy(code, style)}">`,
    '<!-- STYLE -->': `<style>${style}</style>`,
    '<!-- SCRIPT -->': `<script>${code}</script>`,
  };
  return parts.map((p) => fill[p] ?? p).join('').trim();
}
