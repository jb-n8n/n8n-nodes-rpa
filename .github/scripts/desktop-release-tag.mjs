// The version and tag rule of the Windows package's release workflow (.github/workflows/desktop-release.yml), in one place.
//
// The <Version> of desktop/Directory.Build.props is the whole version of the package, and it is a version the MSI can
// carry (desktop/installer/msi/RpaMsi.Version.ps1, which a Pester test holds to this rule):
//   - a release, X.Y.Z: X and Y at most 255, Z below 9000;
//   - a pre-release, X.Y.0-beta.N: X and Y at most 255 (not 0.0), Z is 0, N from 1 to 999.
// No number has a leading zero, and no other suffix is accepted. A release is made from a pushed tag that is exactly
// desktop-v<version>, and it is a prerelease exactly when the version has -beta.N.
//
// The check job runs this file (env REF is the ref, env VERSION the props version; `version` as the argument checks only
// the version, for a dry run). The release job has no checkout and repeats the pattern and the limits inline; the guard
// test in .github/scripts/test holds the pattern to the same text and the two to the same answers.
import { fileURLToPath } from 'node:url';

/** The version's shape, in a spelling that is the same for JavaScript and for bash's [[ =~ ]] (POSIX ERE). The limits (255, 9000) are checked after it. */
export const VERSION_ERE = '^(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,3})(-beta\\.[1-9][0-9]{0,2})?$';

/** The tag ref: desktop-v and a version. Group 1 is the version; groups 2 to 4 its numbers, group 5 its -beta.N suffix, if any. `$` is the end of the string, not of a line. */
export const TAG_ERE = '^refs/tags/desktop-v((0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,3})(-beta\\.[1-9][0-9]{0,2})?)$';

const VERSION = new RegExp(VERSION_ERE);
const TAG = new RegExp(TAG_ERE);

const REFUSAL = (ref) => `the Windows package is released only from a desktop-v<major>.<minor>.<patch> or desktop-v<major>.<minor>.<patch>-beta.<N> tag, not from ${ref}`;

/**
 * Why a version is not one the Windows package (and its MSI) can have, as a sentence that says which part is wrong;
 * null when it is one.
 */
export function versionProblem(version) {
  if (typeof version !== 'string') return 'the version is missing';
  const m = /^([0-9]+)\.([0-9]+)\.([0-9]+)(-[\s\S]*)?$/.exec(version);
  if (!m) return `the version ${JSON.stringify(version)} is not major.minor.patch, or major.minor.patch-beta.N`;
  const [, major, minor, patch, suffix] = m;
  const shown = JSON.stringify(version).slice(1, -1); // a newline in it stays on one line in the message
  for (const [name, digits] of [['major', major], ['minor', minor], ['patch', patch]]) {
    if (digits.length > 1 && digits.startsWith('0')) return `the ${name} number ${digits} of ${shown} has a leading zero`;
  }
  let beta = null;
  if (suffix !== undefined) {
    const n = /^-beta\.([0-9]+)$/.exec(suffix);
    if (!n) return `the suffix ${JSON.stringify(suffix)} of ${shown} is not -beta.N: no other suffix is accepted`;
    if (n[1].length > 1 && n[1].startsWith('0')) return `the beta number ${n[1]} of ${shown} has a leading zero`;
    if (n[1] === '0') return `the beta number of ${shown} must be 1 or higher`;
    beta = Number(n[1]);
    if (beta > 999) return `the beta number ${beta} of ${shown} is above 999, the most an MSI version carries`;
  }
  if (Number(major) > 255) return `the major number ${major} of ${shown} is above 255, the most an MSI version carries`;
  if (Number(minor) > 255) return `the minor number ${minor} of ${shown} is above 255, the most an MSI version carries`;
  if (beta !== null) {
    if (patch !== '0') return `the patch number of the beta version ${shown} must be 0: a beta is X.Y.0-beta.N`;
    if (major === '0' && minor === '0') return `${shown} is not a beta version an MSI can carry: the version before 0.0.0 does not exist`;
  } else if (Number(patch) >= 9000) {
    return `the patch number ${patch} of ${shown} is not below 9000, which an MSI version keeps for betas`;
  }
  if (!VERSION.test(version)) return `the version ${JSON.stringify(version)} is not major.minor.patch, or major.minor.patch-beta.N`;
  return null;
}

/**
 * The MSI version of a package version (desktop/installer/msi/RpaMsi.Version.ps1, ConvertTo-RpaMsiVersion): a release
 * X.Y.Z is X.Y.Z, a beta X.Y.0-beta.N comes before it as X.(Y-1).(9000+N), and X.0.0-beta.N as (X-1).255.(9000+N).
 * Throws for a version versionProblem refuses. The release workflow's msi_version (bash) gives the same answers.
 */
export function msiVersion(version) {
  const problem = versionProblem(version);
  if (problem) throw new Error(problem);
  const [, major, minor, patch, beta] = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-beta\.([0-9]+))?$/.exec(version).map(Number);
  if (Number.isNaN(beta)) return `${major}.${minor}.${patch}`;
  return minor > 0 ? `${major}.${minor - 1}.${9000 + beta}` : `${major - 1}.255.${9000 + beta}`;
}

/**
 * Checks the ref against the props version. Returns the tag name and whether it makes a prerelease, or throws an
 * Error whose message says why the ref (or the version) is refused.
 */
export function checkRef(ref, version) {
  const problem = versionProblem(version);
  if (problem) throw new Error(`desktop/Directory.Build.props: ${problem}`);
  if (typeof ref !== 'string' || !ref.startsWith('refs/tags/desktop-v')) throw new Error(REFUSAL(typeof ref === 'string' ? ref : String(ref)));
  const tagVersion = ref.slice('refs/tags/desktop-v'.length);
  const tagProblem = versionProblem(tagVersion);
  if (tagProblem) throw new Error(`tag ${ref.slice('refs/tags/'.length)}: ${tagProblem}`);
  const m = TAG.exec(ref);
  if (!m) throw new Error(REFUSAL(ref));
  if (m[1] !== version) {
    throw new Error(`tag ${ref.slice('refs/tags/'.length)} does not match desktop/Directory.Build.props version ${version}`);
  }
  return { tag: ref.slice('refs/tags/'.length), prerelease: m[5] !== undefined };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { REF, VERSION: version } = process.env;
  try {
    if (process.argv[2] === 'version') {
      const problem = versionProblem(version);
      if (problem) throw new Error(`desktop/Directory.Build.props: ${problem}`);
      process.stdout.write(`${version}: a version the Windows package can have\n`);
    } else {
      const { tag, prerelease } = checkRef(REF, version);
      process.stdout.write(`${tag}: a ${prerelease ? 'prerelease' : 'release'}\n`);
    }
  } catch (error) {
    // One line, so a ref with a newline in it cannot start a workflow command of its own.
    process.stdout.write(`::error::${error.message.replace(/[\r\n]+/g, ' ')}\n`);
    process.exitCode = 1;
  }
}
