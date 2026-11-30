// A file imported with Vite's ?raw suffix is its text (guide.mts: AGENTS.md and the skill, bundled into dist/setup.mjs).
declare module '*.md?raw' {
  const text: string;
  export default text;
}
