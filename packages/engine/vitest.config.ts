import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// `--shard` (ci.yml's engine job) splits the files by a hash of each path. A browser test's path is hashed without its
// `.browser` (the browser tests were named <name>.test.ts before), so that renaming moved no test to the other shard.
class Sequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const keys = files.map((spec, i) => ({ moduleId: spec.moduleId.replace(/\.browser\.test\.ts$/, '.test.ts'), i }));
    const picked = (await super.shard(keys as unknown as TestSpecification[])) as unknown as typeof keys;
    return picked.map(({ i }) => files[i]!);
  }
}

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // expect.poll waits on a browser (a route handler, a watchdog closing the session). 1 s, the default, is too short on
    // a shared CI runner with Chromium in several workers.
    expect: { poll: { timeout: 10_000 } },
    sequence: { sequencer: Sequencer },
  },
});
