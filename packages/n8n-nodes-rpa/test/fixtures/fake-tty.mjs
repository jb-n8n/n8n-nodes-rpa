// Preloaded (node --import) by runAtTerminal (test/fixtures/fake-n8n-api.ts), for the setup tests: the setup command sees a terminal on piped stdin and stdout, so its
// prompts can be answered by the test. Test-only: the command itself is unchanged.
Object.defineProperty(process.stdin, 'isTTY', { value: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true });
process.stdin.setRawMode = () => process.stdin;
