// The tag rule of the Windows package's release workflow (.github/workflows/desktop-release.yml), in one place.
//
// The <Version> of desktop/Directory.Build.props is the whole version of the package: major.minor.patch, or
// major.minor.patch-beta.<N> (N a number without leading zeros, 1 or higher) for a pre-release. A release is made
// from a pushed tag that is exactly desktop-v<version>, and it is a prerelease exactly when the version has -beta.<N>.
// No other suffix is accepted.
//
// The check job runs this file (env REF is the ref, env VERSION the props version). The release job has no checkout
// and repeats the pattern inline; the guard test in .github/scripts/test holds the two to the same text.
import { fileURLToPath } from 'node:url';

/** The version, in a spelling that is the same for JavaScript and for bash's [[ =~ ]] (POSIX ERE). `$` is the end of the string, not of a line. */
export const VERSION_ERE = '^[0-9]+\\.[0-9]+\\.[0-9]+(-beta\\.[1-9][0-9]*)?$';

/** The tag ref: desktop-v and a version. Group 1 is the version, group 2 its -beta.<N> suffix, if any. */
export const TAG_ERE = '^refs/tags/desktop-v([0-9]+\\.[0-9]+\\.[0-9]+(-beta\\.[1-9][0-9]*)?)$';

const VERSION = new RegExp(VERSION_ERE);
const TAG = new RegExp(TAG_ERE);

const REFUSAL = (ref) => `the Windows package is released only from a desktop-v<major>.<minor>.<patch> or desktop-v<major>.<minor>.<patch>-beta.<N> tag, not from ${ref}`;

/**
 * Checks the ref against the props version. Returns the tag name and whether it makes a prerelease, or throws an
 * Error whose message says why the ref is refused.
 */
export function checkRef(ref, version) {
  if (typeof version !== 'string' || !VERSION.test(version)) {
    throw new Error('desktop/Directory.Build.props must hold exactly one <Version>major.minor.patch</Version> or <Version>major.minor.patch-beta.N</Version>');
  }
  const m = typeof ref === 'string' ? TAG.exec(ref) : null;
  if (!m) throw new Error(REFUSAL(typeof ref === 'string' ? ref : String(ref)));
  if (m[1] !== version) {
    throw new Error(`tag ${ref.slice('refs/tags/'.length)} does not match desktop/Directory.Build.props version ${version}`);
  }
  return { tag: ref.slice('refs/tags/'.length), prerelease: m[2] !== undefined };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { REF, VERSION: version } = process.env;
  try {
    const { tag, prerelease } = checkRef(REF, version);
    process.stdout.write(`${tag}: a ${prerelease ? 'prerelease' : 'release'}\n`);
  } catch (error) {
    // One line, so a ref with a newline in it cannot start a workflow command of its own.
    process.stdout.write(`::error::${error.message.replace(/[\r\n]+/g, ' ')}\n`);
    process.exitCode = 1;
  }
}
