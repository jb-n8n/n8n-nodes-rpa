// Types for scripts/no-playwright.mjs (used by test/cli.test.ts).
import type { Plugin } from 'vite';
export declare const noPlaywright: Plugin;
export declare function playwrightRefused(what: string): Error;
export declare function playwrightFolders(folders: string[]): string[];
