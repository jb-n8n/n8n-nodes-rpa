/** One `{{...}}` template in a string: where it starts, where it ends (exclusive) and what it holds, trimmed. */
export interface TemplateSpan {
  start: number;
  end: number;
  expr: string;
}

/**
 * Every `{{...}}` template of `s`, left to right: from a `{{` to the first `}` after it, when another `}` follows that
 * one (what `/\{\{\s*([^}]*?)\s*\}\}/g` finds). One pass over `s`, so the time is linear in its length; that regular
 * expression backtracks for minutes on a long run of spaces or braces in a step value.
 */
export function templateSpans(s: string): TemplateSpan[] {
  const out: TemplateSpan[] = [];
  let from = 0;
  for (;;) {
    const start = s.indexOf('{{', from);
    if (start < 0) return out;
    const close = s.indexOf('}', start + 2);
    if (close < 0) return out;
    // No template starts before `close` either: every `{{` between start and close reaches the same `}` first.
    if (s[close + 1] !== '}') {
      from = close + 1;
      continue;
    }
    out.push({ start, end: close + 2, expr: s.slice(start + 2, close).trim() });
    from = close + 2;
  }
}

/** `s` with each `{{...}}` template (as templateSpans finds them) replaced by what `by` returns for its expression. */
export function replaceTemplates(s: string, by: (expr: string) => string): string {
  let out = '';
  let at = 0;
  for (const t of templateSpans(s)) {
    out += s.slice(at, t.start) + by(t.expr);
    at = t.end;
  }
  return out + s.slice(at);
}
