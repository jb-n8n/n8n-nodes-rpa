declare module 'n8n-rpa-sandbox/testing.js' {
  export interface SandboxPortal {
    url: string;
    host: string;
    port: number;
    setState(change: Record<string, unknown>): Record<string, unknown>;
    reset(): Record<string, unknown>;
    state(): Record<string, unknown> & { logins: number; deletes: number; widgetPosts: number };
    close(): Promise<void>;
  }
  export const SANDBOX: {
    username: string; password: string; totpSecret: string; bulletins: string[];
    accounts: {
      lakeside: { username: string; password: string; totpSecret: string; name: string; partner: string };
      harbor: { username: string; password: string; name: string; partner: string };
    };
    codeMail: { from: string; subject: string; to: Record<'summit-ops' | 'lakeside-ops' | 'harbor-ops', string>; page: string };
    erp: {
      header: string; company: string; from: string; to: string; rowsInSeptember1000: number;
      emptyFrom: string; emptyTo: string; idPattern: string; webguiPath: string; fioriPath: string;
      readPosts(host: string): { host: string; path: string }[];
    };
  };
  export function startPortal(opts?: { sap?: 'light' | 'realistic'; sapLogin?: 'sap' | 'sso' | 'sso2' }): Promise<SandboxPortal>;
  /** A small SMTP server for the sample site's code mails (PORTAL_SMTP = address). */
  export function startMailbox(): Promise<{
    address: string; mails: { from: string; to: string; data: string; at: number }[]; codes(to: string): string[]; close(): Promise<void>;
  }>;
}
declare module 'n8n-rpa-sandbox/server.js' {
  export const server: import('node:http').Server;
  /** The release the admin page's Shuffle gives for a seed (the same seed, the same release). */
  export function shuffled(seed: number): Record<string, unknown>;
}
declare module 'n8n-rpa-gate' {
  export const MIN_TOKEN_LENGTH: number;
  export interface GateStats {
    active: number; capacity: number; draining: boolean; sessionsTotal: number;
    refused: { capacity: number; draining: number; unauthorized: number; forbidden: number; bad_request: number };
  }
  /**
   * With `tls` the server is an https.Server (clients connect with wss); `tlsRequestDeadlineMs` is for tests. With
   * `requirePolicy` (BROWSER_GATE_REQUIRE_POLICY) an upgrade without X-RPA-Policy-Hash gets 403 `rpa-browser policy_invalid`.
   */
  export function createGate(opts: {
    token: string; upstreamHost?: string; upstreamPort: number; upstreamPath: string; maxSessions?: number;
    tls?: { key: string; cert: string }; tlsRequestDeadlineMs?: number; requirePolicy?: boolean;
  }): import('node:http').Server & { stats(): GateStats; drain(timeoutMs: number): Promise<'idle' | 'timeout'> };
}
declare module 'n8n-rpa-gate/selfsigned' {
  /** A fresh P-256 key and its self-signed certificate (both PEM), with the certificate's SHA-256 fingerprint as uppercase hex pairs joined by colons. */
  export function selfSignedCert(opts?: { commonName?: string; years?: number }): { key: string; cert: string; fingerprint: string };
  export function fingerprintOfPem(certPem: string): string;
}
