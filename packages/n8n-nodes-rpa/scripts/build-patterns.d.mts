// Types for scripts/build-patterns.mjs (used by test/patterns.test.ts and test/patterns-shared.test.ts).
import type { WorkflowBuilder } from '@n8n/workflow-sdk';

export declare const PATTERNS: string;
export declare const SHARED: string;
export declare const RUN_LOG_EXPRESSIONS: string[];
export declare function readShared(expressions: Record<string, unknown>, text?: string): Map<string, string>;
export declare function withShared(code: string, blocks: Map<string, string>, file?: string): string;
export declare function stripImports(code: string): string;
export declare function builderOf(code: string): WorkflowBuilder;
export declare function buildPattern(code: string): Record<string, unknown>;
export declare function patternJson(name: string, code: string, version?: string): Record<string, unknown>;
export declare function patternNames(): string[];
export declare function readPatterns(): { name: string; code: string; file: string; before: string; after: string }[];
