// Types for scripts/build-editor.mjs (used by test/step-editor.test.ts).
export declare const EDITOR: string;
export declare function editorPolicy(scriptText: string, styleText: string): string;
export declare function buildEditorPage(): Promise<string>;
