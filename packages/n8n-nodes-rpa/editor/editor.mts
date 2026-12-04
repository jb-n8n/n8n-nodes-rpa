// The step editor page's script (scripts/build-editor.mjs bundles it into editor/editor.html). A person reviewing a bot
// opens its steps here (from the review page's link, whose fragment #steps=… carries them, by pasting, or from a file),
// edits, removes, duplicates and moves steps, and sees at once what the engine's step check says: the same function
// `npx n8n-nodes-rpa steps check` runs (checkDocument). The edited steps leave only through Copy and Download, for the
// import form, which checks them again and asks for a new approval.
//
// What it must never do: run text from the steps, or reach anything outside the page. Step text goes into the page only
// as textContent or a textarea's value (never as HTML); the page makes no request (its Content-Security-Policy refuses
// every one); and it opens no steps unless it runs in an origin of its own (n8n's sandbox), where n8n's session is out
// of its reach.
import { MAX_IMPORT_JSON_BYTES } from '../../engine/src/import/read.js';
import { rowTargetWords } from '../../engine/src/desktop/rows.js';
import { checkDocument, type DocumentCheck, type Problem } from '../../engine/src/steps/check.js';
import { shownUrl } from '../../engine/src/steps/urls.js';
import { reviewSteps } from '../nodes/Playwright/format.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The start of the fragment of the review page's link: the steps document after it, URI-encoded. */
export const FRAGMENT = '#steps=';

/** The steps document a link's fragment carries, as text; undefined when the fragment carries none. */
export function fromFragment(hash: string): { text: string } | { error: string } | undefined {
  if (!hash.startsWith(FRAGMENT)) return undefined;
  try {
    return { text: decodeURIComponent(hash.slice(FRAGMENT.length)) };
  } catch {
    return { error: 'The steps in this link could not be read: the link was cut short or changed. Open the steps another way below.' };
  }
}

/** A steps document's JSON, or why not: larger than an import takes (5 MiB), or not JSON. */
export function parseDocument(text: string): { doc: unknown } | { error: string } {
  if (new TextEncoder().encode(text).length > MAX_IMPORT_JSON_BYTES) {
    return { error: `The steps are larger than ${MAX_IMPORT_JSON_BYTES / 1024 / 1024} MiB, so they were not opened (as the import). Give smaller steps: at most 200.` };
  }
  try {
    return { doc: JSON.parse(text) };
  } catch {
    return { error: 'The steps are not valid JSON. Give them as the import takes them: { "startUrl": "https://…", "steps": [ … ] }.' };
  }
}

/** The check of a steps document: exactly what `steps check` runs. */
export const check = (doc: unknown): DocumentCheck => checkDocument(doc);

/** A steps document as the page edits it: its own fields (null for a bare list of steps) and its steps. */
export interface Parts { settings: Obj | null; steps: unknown[] }
export function split(doc: unknown): Parts {
  if (Array.isArray(doc)) return { settings: null, steps: [...doc] };
  if (isObj(doc)) {
    const { steps, ...settings } = doc;
    return { settings, steps: Array.isArray(steps) ? [...steps] : [] };
  }
  return { settings: {}, steps: [] };
}
export const joined = (p: Parts): unknown => (p.settings === null ? p.steps : { ...p.settings, steps: p.steps });

/** The steps with step `i` moved by `by` (-1 up, 1 down), duplicated or removed. */
export function moved(steps: readonly unknown[], i: number, by: -1 | 1): unknown[] {
  const j = i + by;
  if (i < 0 || j < 0 || i >= steps.length || j >= steps.length) return [...steps];
  const out = [...steps];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
export const duplicated = (steps: readonly unknown[], i: number): unknown[] => [...steps.slice(0, i + 1), structuredClone(steps[i]), ...steps.slice(i + 1)];
export const removed = (steps: readonly unknown[], i: number): unknown[] => steps.filter((_, j) => j !== i);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The first line `steps check` prints: how many steps, and how many errors and warnings. */
export function summary(r: DocumentCheck): string {
  const errors = r.problems.filter((p) => p.level === 'error').length;
  const warnings = r.problems.length - errors;
  const counts = [errors ? plural(errors, 'error') : '', warnings ? plural(warnings, 'warning') : ''].filter(Boolean).join(' and ');
  return `${plural(r.steps, `${r.surface} step`)}: ${counts || 'no problems'}.`;
}

/** How far the import's test run goes, as `steps check` says it; nothing while there are errors. */
export function tryLines(r: DocumentCheck): string[] {
  if (r.problems.some((p) => p.level === 'error')) return [];
  if (r.surface === 'desktop') return ['The import runs no desktop step: a desktop step set goes to approval as written.'];
  const { upTo, notTried } = r.tryable;
  return [
    upTo === 0 ? 'The import\'s test run runs no step.' : upTo === r.steps ? 'The import\'s test run runs every step.' : `The import's test run runs steps 1 to ${upTo}.`,
    ...notTried.map((n) => `Not tried: step ${n.step}: ${n.why}`),
  ];
}

/** One problem in words: its level, its field, what is wrong. */
export const problemLine = (p: Problem) => `${p.level === 'error' ? 'Error' : 'Warning'}${p.field ? ` (${p.field})` : ''}: ${p.message}`;

/** A step in plain words, as the review page says it: its sentence, the author's description when it differs, its marks. */
export function stepWords(step: unknown, desktop: boolean, startUrl?: string): { said: string; describedAs?: string; marks: string[] } {
  try {
    const [r] = desktop ? reviewSteps([step], { desktop: true, rowWords: rowTargetWords }) : reviewSteps([step], { desktop: false, shownUrl, ...(startUrl ? { startUrl } : {}) });
    return { said: r.text, ...(r.describedAs !== undefined ? { describedAs: r.describedAs } : {}), marks: r.marks };
  } catch {
    return { said: isObj(step) && typeof step.intent === 'string' ? step.intent : 'A step this page cannot put in words: read its JSON.', marks: [] };
  }
}

/** The name the downloaded file gets: the steps' name, made safe for a file name. */
export function fileNameOf(p: Parts): string {
  const name = String(p.settings?.name ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60);
  return `${name || 'edited'}.steps.json`;
}

/** The steps as the page gives them back: JSON, two spaces a level. */
export const textOf = (p: Parts) => JSON.stringify(joined(p), null, 2);

// ---- The page. Every text from the steps goes in through textContent or a textarea's value, never as HTML. ----

type Kid = Node | string;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, o: { cls?: string; text?: string } = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (o.cls) e.className = o.cls;
  if (o.text !== undefined) e.textContent = o.text;
  for (const k of kids) e.append(typeof k === 'string' ? document.createTextNode(k) : k);
  return e;
}
function button(label: string, onClick: () => void, o: { main?: boolean; disabled?: boolean } = {}): HTMLButtonElement {
  const b = h('button', { text: label, ...(o.main ? { cls: 'main' } : {}) });
  b.type = 'button';
  b.disabled = o.disabled === true;
  b.addEventListener('click', onClick);
  return b;
}
function area(cls: string, value: string, label: string): HTMLTextAreaElement {
  const t = h('textarea', { cls });
  t.value = value;
  t.spellcheck = false;
  t.setAttribute('aria-label', label);
  return t;
}
const problemsOf = (ps: readonly Problem[]) => ps.map((p) => h('p', { cls: `problem ${p.level}` }, problemLine(p), ...(p.fix ? [h('span', { cls: 'fix', text: ` Fix: ${p.fix}` })] : [])));

/** Refuses to open steps outside a sandbox: here script would run with the n8n session of whoever opened the page. */
function refuse(app: HTMLElement): void {
  app.replaceChildren(h('section', { cls: 'refused' },
    h('h2', { text: 'This page is not running in a sandbox, so it opens no steps' }),
    h('p', { text: 'n8n serves webhook pages in an origin of their own, a sandbox, unless an administrator turned that off (N8N_INSECURE_DISABLE_WEBHOOK_IFRAME_SANDBOX). Without it, this page would run with your n8n session, so it does not open the steps.' }),
    h('p', { text: 'Ask your administrator to turn the sandbox back on. Until then, check edited steps with npx n8n-nodes-rpa steps check <file> and import them on the import form.' })));
}

function start(): void {
  const app = document.getElementById('app');
  if (!app) return;
  if (self.origin !== 'null') {
    refuse(app);
    return;
  }
  let parts: Parts | null = null;
  let editing = -1;
  let opened = '';

  const load = (text: string, from: string): string | undefined => {
    const r = parseDocument(text);
    if ('error' in r) return r.error;
    parts = split(r.doc);
    editing = -1;
    opened = from;
    render();
    return undefined;
  };

  const openSection = (message?: string): HTMLElement => {
    const say = h('p', { cls: 'problem error', text: message ?? '' });
    const paste = area('doc-json', '', 'Steps to open (JSON)');
    const file = h('input');
    file.type = 'file';
    file.accept = '.json,application/json';
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      if (!f) return;
      if (f.size > MAX_IMPORT_JSON_BYTES) {
        say.textContent = `The file is larger than ${MAX_IMPORT_JSON_BYTES / 1024 / 1024} MiB, so it was not opened.`;
        return;
      }
      void f.text().then((t) => {
        say.textContent = load(t, `the file ${f.name}`) ?? '';
      });
    });
    return h('section', {},
      h('h2', { text: parts ? 'Open other steps' : 'Open steps' }),
      h('p', { cls: 'note', text: 'Paste a steps document (JSON), or open a file. It stays in this page: nothing is sent anywhere.' }),
      paste,
      h('div', { cls: 'buttons' }, button('Open these steps', () => {
        say.textContent = load(paste.value, 'pasted steps') ?? '';
      }), h('label', {}, 'Or open a file: ', file)),
      say);
  };

  const render = (): void => {
    const p = parts;
    if (!p) {
      app.replaceChildren(openSection());
      return;
    }
    const doc = joined(p);
    const r = check(doc);
    const desktop = r.surface === 'desktop';
    const startUrl = typeof p.settings?.startUrl === 'string' ? p.settings.startUrl : undefined;
    const errors = r.problems.some((x) => x.level === 'error');
    const sections: HTMLElement[] = [];

    sections.push(h('section', {},
      h('h2', { text: 'What the check says' }),
      h('p', { cls: errors ? 'error' : 'ok', text: summary(r) }),
      ...problemsOf(r.problems.filter((x) => x.step === undefined)),
      ...tryLines(r).map((l) => h('p', { cls: 'note', text: l })),
      h('p', { cls: 'note', text: `Opened from ${opened}. The check is the one npx n8n-nodes-rpa steps check runs; the import runs it again.` })));

    if (p.settings !== null) {
      const box = area('doc-json', JSON.stringify(p.settings, null, 2), 'The document\'s own fields (JSON)');
      const say = h('p', { cls: 'problem error' });
      sections.push(h('section', {},
        h('h2', { text: 'Document settings' }),
        h('p', { cls: 'note', text: desktop ? 'The steps\' own fields: the app they start, and the others. The steps are below.' : 'The steps\' own fields: where they start (startUrl), the pop-ups they close (interrupts), and the others. The steps are below.' }),
        box,
        h('div', { cls: 'buttons' }, button('Apply', () => {
          try {
            const v: unknown = JSON.parse(box.value);
            if (!isObj(v) || Object.hasOwn(v, 'steps')) throw new Error();
            p.settings = v;
            render();
          } catch {
            say.textContent = 'Give a JSON object of the document\'s fields, without "steps".';
          }
        })),
        say));
    }

    const list = h('ol');
    p.steps.forEach((step, i) => {
      const words = stepWords(step, desktop, startUrl);
      const li = h('li', { cls: 'step' },
        h('div', { cls: 'said', text: words.said }),
        ...(words.describedAs !== undefined ? [h('div', { cls: 'described', text: `Described as: ${words.describedAs}` })] : []),
        ...(words.marks.length ? [h('div', { cls: 'marks', text: words.marks.join('; ') })] : []),
        ...problemsOf(r.problems.filter((x) => x.step === i + 1)));
      if (editing === i) {
        const box = area('step-json', JSON.stringify(step, null, 2), `Step ${i + 1} (JSON)`);
        const say = h('p', { cls: 'problem error' });
        li.append(box, h('div', { cls: 'buttons' },
          button('Save', () => {
            try {
              p.steps[i] = JSON.parse(box.value) as unknown;
            } catch {
              say.textContent = 'This step is not valid JSON: correct it, or Cancel.';
              return;
            }
            editing = -1;
            render();
          }, { main: true }),
          button('Cancel', () => {
            editing = -1;
            render();
          })), say);
      } else {
        li.append(h('div', { cls: 'buttons' },
          button('Edit', () => {
            editing = i;
            render();
          }),
          button('Duplicate', () => {
            p.steps = duplicated(p.steps, i);
            editing = -1;
            render();
          }),
          button('Up', () => {
            p.steps = moved(p.steps, i, -1);
            render();
          }, { disabled: i === 0 }),
          button('Down', () => {
            p.steps = moved(p.steps, i, 1);
            render();
          }, { disabled: i === p.steps.length - 1 }),
          button('Remove', () => {
            p.steps = removed(p.steps, i);
            editing = -1;
            render();
          })));
      }
      list.append(li);
    });
    sections.push(h('section', {}, h('h2', { text: 'The steps' }), p.steps.length ? list : h('p', { text: 'No steps.' })));

    const text = textOf(p);
    const out = area('out', text, 'The edited steps (JSON)');
    out.readOnly = true;
    const say = h('p', { cls: 'note' });
    sections.push(h('section', {},
      h('h2', { text: 'The edited steps' }),
      h('p', { cls: errors ? 'error' : 'note', text: errors ? 'Fix the errors above first: the import refuses steps with errors, so Copy and Download are off.' : 'Take them back to the import, which checks them again and asks for a new approval:' }),
      ...(errors ? [] : [h('ol', {},
        h('li', { text: 'a new import: on its review page, paste them in the box "Edited steps (JSON)" and choose "Check the edited steps instead";' }),
        h('li', { text: 'an approved bot: on the import form leave Bot file empty and type its name, choose "Change the steps as JSON" and paste them;' }),
        h('li', { text: 'or Download them and upload the file on the import form, under the same name.' }))]),
      out,
      h('div', { cls: 'buttons' },
        button('Copy', () => {
          void copy(text, out, (m) => {
            say.textContent = m;
          });
        }, { main: true, disabled: errors }),
        button('Download', () => download(text, fileNameOf(p)), { disabled: errors })),
      say));

    sections.push(openSection());
    app.replaceChildren(...sections);
  };

  const link = fromFragment(location.hash);
  if (link && 'error' in link) {
    app.replaceChildren(openSection(link.error));
    return;
  }
  const failed = link ? load(link.text, 'the review page\'s link') : undefined;
  if (failed || !link) app.replaceChildren(openSection(failed));
}

async function copy(text: string, box: HTMLTextAreaElement, say: (m: string) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    say('Copied.');
    return;
  } catch {
    // No clipboard here (a page over plain http, or a browser that refuses it): select the text instead.
  }
  box.focus();
  box.select();
  let done = false;
  try {
    done = document.execCommand('copy');
  } catch {
    done = false;
  }
  say(done ? 'Copied.' : 'The text is selected: copy it with Ctrl+C (Cmd+C on a Mac).');
}

function download(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = h('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

if (typeof document !== 'undefined') start();
