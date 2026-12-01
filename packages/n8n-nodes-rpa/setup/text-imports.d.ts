// A file imported with Vite's ?raw suffix is its text (guide.mts: AGENTS.md and the skill, bundled into dist/setup.mjs).
declare module '*.md?raw' {
  const text: string;
  export default text;
}
// The workflow patterns (patterns.mts): each one's Workflow SDK code and its JSON, as text.
declare module '*.js?raw' {
  const text: string;
  export default text;
}
declare module '*.json?raw' {
  const text: string;
  export default text;
}
