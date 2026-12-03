# Functions only (no param block, no other statements), so that Build-Msi.ps1, the desktop workflow and the tests can
# dot-source it without changing the caller's variables.

# The numeric version of an MSI (major.minor.build, at most 255.255.65535) for a release version. A release X.Y.Z is
# X.Y.Z. A pre-release X.Y.0-beta.N comes before X.Y.0 and after every X.(Y-1).Z, so it is X.(Y-1).(9000+N):
# 0.3.0-beta.1 is 0.2.9001, 0.3.0-beta.12 is 0.2.9012, and 0.3.0 itself is 0.3.0. (X.0.0-beta.N is
# (X-1).255.(9000+N).) So the version rises with each build a fleet gets, as MajorUpgrade needs, and a release keeps
# its patch number below 9000. Any other form is refused.
function ConvertTo-RpaMsiVersion([string]$Version) {
  if ($Version -cmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    $major = [int]$Matches[1]; $minor = [int]$Matches[2]; $patch = [int]$Matches[3]
    if ($major -gt 255 -or $minor -gt 255 -or $patch -ge 9000) { throw ('{0} is outside what an MSI version can carry (at most 255.255.8999 for a release).' -f $Version) }
    return '{0}.{1}.{2}' -f $major, $minor, $patch
  }
  if ($Version -cmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.0-beta\.([1-9][0-9]{0,2})$') {
    $major = [int]$Matches[1]; $minor = [int]$Matches[2]; $beta = [int]$Matches[3]
    if ($major -gt 255 -or $minor -gt 255) { throw ('{0} is outside what an MSI version can carry.' -f $Version) }
    if ($minor -gt 0) { return '{0}.{1}.{2}' -f $major, ($minor - 1), (9000 + $beta) }
    if ($major -gt 0) { return '{0}.255.{1}' -f ($major - 1), (9000 + $beta) }
  }
  throw ('{0} is not a version the MSI takes: X.Y.Z, or X.Y.0-beta.N with N from 1 to 999.' -f $Version)
}
