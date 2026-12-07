# Installing and upgrading with no internet access

**For:** the administrator of a site with no internet access. **What:** how to install and upgrade n8n, the browser service, RPA Control and the Windows machines from a mirror inside the site.

This page is for a site where n8n, the browser service, RPA Control and the Windows machines cannot reach the
internet. One machine that can (the mirror side) downloads each file of a release, checks it, and copies it into your
own file share and image registry (the mirror). Everything else installs from there. The installers take files and
images from the mirror as they are today; section 6 lists what still needs the internet.

## 1. What to mirror

A release has three tags of the same version on [GitHub](https://github.com/jb-n8n/n8n-nodes-rpa/releases):
`v<version>` (the node), `desktop-v<version>` (Windows) and `browser-v<version>` (the three images). Mirror the files of
the parts you run:

| Part | Files or images | Where from |
| --- | --- | --- |
| The node | `n8n-nodes-rpa-<version>.tgz` and `n8n-nodes-rpa-<version>.tgz.sha256` | GitHub Release `v<version>` |
| The browser service | `ghcr.io/jb-n8n/rpa-browser`, by digest | GitHub's registry, tag `<version>` |
| RPA Queue | `ghcr.io/jb-n8n/rpa-queue`, by digest | GitHub's registry, tag `<version>` |
| RPA Control | `ghcr.io/jb-n8n/rpa-control`, by digest | GitHub's registry, tag `<version>` |
| A Windows machine by hand | `Get-Rpa.ps1`, `rpa-windows-x64.zip` and `rpa-windows-x64.zip.sha256` | GitHub Release `desktop-v<version>` |
| The browser on Windows | `rpa-browser-windows-x64.zip` and `rpa-browser-windows-x64.zip.sha256` | GitHub Release `desktop-v<version>` |
| Windows machines with the MSI | `rpa-windows-x64.msi` and `rpa-windows-x64.msi.sha256` | GitHub Release `desktop-v<version>` |

`Get-Rpa.ps1` has no `.sha256` file: its build attestation is its check, and the script names the SHA-256 of each zip
of its release. The node's `playwright-core` must match the browser image's Playwright
([Compatibility](../reference/compatibility.md#the-browser-service)): mirror the image of the same release.

The release and the files are not code-signed. Check each file's SHA-256 and its build attestation as below, on the
mirror side, before it goes into the mirror.

## 2. Download and check the files

On the mirror side, with the [GitHub CLI](https://cli.github.com/) signed in:

```sh
v=<version>
repo=jb-n8n/n8n-nodes-rpa
gh release download "v$v" --repo "$repo" --pattern "n8n-nodes-rpa-$v.tgz*"
gh attestation verify "n8n-nodes-rpa-$v.tgz" --repo "$repo" \
  --signer-workflow "$repo/.github/workflows/publish.yml" --source-ref "refs/tags/v$v"
sha256sum -c "n8n-nodes-rpa-$v.tgz.sha256"   # macOS: shasum -a 256 -c

gh release download "desktop-v$v" --repo "$repo" --pattern 'Get-Rpa.ps1' --pattern 'rpa-windows-x64.zip*' \
  --pattern 'rpa-browser-windows-x64.zip*' --pattern 'rpa-windows-x64.msi*'
for f in Get-Rpa.ps1 rpa-windows-x64.zip rpa-browser-windows-x64.zip rpa-windows-x64.msi; do
  gh attestation verify "$f" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/desktop-release.yml" --source-ref "refs/tags/desktop-v$v"
done
sha256sum -c rpa-windows-x64.zip.sha256 rpa-browser-windows-x64.zip.sha256 rpa-windows-x64.msi.sha256
sha256sum Get-Rpa.ps1
```

Copy a file into the mirror only when every command above succeeded for it. With `--signer-workflow` and
`--source-ref`, `gh` accepts only an attestation that this repository's release workflow made for that version's tag.
The attestation shows which workflow, tag and commit built each file. It does not show that the commit was reviewed.
Note the SHA-256 of `Get-Rpa.ps1` (the last line): the script prints its own when it starts, so you can compare.

**To check a file again inside the site**, where `gh` cannot reach GitHub, take the attestation and GitHub's trust
root along. On the mirror side, for each file:

```sh
gh attestation download "n8n-nodes-rpa-$v.tgz" --repo "$repo"   # writes the attestation, named after its digest
gh attestation trusted-root > trusted_root.jsonl
```

Then, inside the site, with `gh` and no sign-in:

```sh
gh attestation verify "n8n-nodes-rpa-$v.tgz" --repo jb-n8n/n8n-nodes-rpa \
  --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/publish.yml --source-ref "refs/tags/v$v" \
  --bundle <the file gh attestation download wrote> --custom-trusted-root trusted_root.jsonl
```

For a Windows file, give `desktop-release.yml` and `refs/tags/desktop-v$v` as in the loop above.

## 3. Copy the images by digest

Each image is one index for linux/amd64 and linux/arm64. Take its digest, check that digest's attestation, and copy
the index as it is, so it keeps that digest in your registry (here `registry.example.com/rpa`):

```sh
for name in rpa-browser rpa-queue rpa-control; do
  d="$(docker buildx imagetools inspect "ghcr.io/jb-n8n/$name:$v" --format '{{.Manifest.Digest}}')"
  gh attestation verify "oci://ghcr.io/jb-n8n/$name@$d" --repo jb-n8n/n8n-nodes-rpa \
    --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/browser-image.yml --source-ref "refs/tags/browser-v$v" &&
  docker buildx imagetools create --tag "registry.example.com/rpa/$name:$v" "ghcr.io/jb-n8n/$name@$d" &&
  docker buildx imagetools inspect "registry.example.com/rpa/$name@$d" --format '{{.Manifest.Digest}}'
done
```

The last command prints the digest only when your registry holds exactly that content: note it, and pin each install
to it. Docker checks what it pulls against the digest, so a pull by digest needs no other check. Where no
machine reaches both GitHub's registry and yours, copy through a file with a tool that keeps the digest, for example
`skopeo copy --all --preserve-digests`.

## 4. Install and upgrade from the mirror

### The node

npm installs the package's runtime dependencies (`playwright-core`, `fflate` and `redis`, at the exact versions the
package names, and what they depend on) from a registry. Inside the site, that is one of:

- **Your npm registry**, a mirror of `registry.npmjs.org`. Install the checked tarball from the file share into n8n's
  nodes folder, as the user n8n runs as, then restart n8n:

  ```sh
  npm install --registry https://npm.example.com/ --prefix ~/.n8n/nodes --omit=peer --ignore-scripts "./n8n-nodes-rpa-$v.tgz"
  ```

  The dependencies are what that registry serves, so mirror it from `registry.npmjs.org` only.
- **An n8n image you build on the mirror side**, where npm reaches its registry, from the checked tarball
  (`docker/n8n.Dockerfile` with `--build-arg RPA_PACKAGE=release --build-context rpa-release=<directory holding the
  tarball>`, [n8n operator reference](../reference/operator.md#install-the-node)). Push it to your registry and run it by
  digest.

To upgrade, install the new version the same way, then run the setup command of the installed package, not `npx`,
which would look for the package in the registry: `node ~/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`
with the options you set it up with ([Upgrade the node](../reference/operator.md#upgrade-the-node)). In a container:
`docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`.

### The browser service and RPA Control

Set the image's repository to your registry and pin the digest from section 3:

| Where it runs | The settings |
| --- | --- |
| The chart `deploy/helm/rpa-browser` | `image.repository` and `image.digest`; with RPA Control, `control.image.repository` and `control.image.digest`; with RPA Queue, `queue.image.repository` and `queue.image.digest` |
| The Terraform module `k8s-browser` | `image = { repository, digest }`; with RPA Control, `control.image` the same way; with RPA Queue, `queue.image` |
| Amazon ECS (`aws-ecs-browser`, `aws-ecs-control`, `aws-ecs-queue`) | `image = "<registry>/<name>@sha256:<digest>"` |
| Docker by hand | `docker run ... registry.example.com/rpa/rpa-browser@sha256:<digest>` ([n8n operator reference](../reference/operator.md#where-the-browser-runs)) |

The chart and the Terraform modules are folders of this repository, not files of the release: take them from the tag
`browser-v<version>` (`git clone --branch browser-v<version>`, or the tag's source archive on GitHub) and run
`helm upgrade --install` on the chart's folder, as [RPA Control on Kubernetes](rpa-control-kubernetes.md#5-install)
does. To upgrade, mirror the new images,
set the new digests and run `helm upgrade` or `terraform apply` again
([7. Upgrade and roll back](rpa-control-kubernetes.md#7-upgrade-and-roll-back)). Terraform's providers come from its
own registry; Terraform's `terraform providers mirror` copies them.

### A Windows machine by hand

Copy `Get-Rpa.ps1`, the zip and its `.sha256` from the file share into one folder on the machine (and the browser zip
with its `.sha256`, for the browser), then run it from there in an administrator Windows PowerShell:

```powershell
Get-FileHash .\Get-Rpa.ps1   # the SHA-256 you noted on the mirror side
.\Get-Rpa.ps1 -Zip .\rpa-windows-x64.zip -ControlUrl https://rpa.example.com -EnrollmentTokenFile <file>
```

For the browser on a machine that n8n connects to directly, add `-WithBrowser -BrowserZip .\rpa-browser-windows-x64.zip`.
A machine that dials out to RPA Control (`-ControlUrl`) has no browser. `Get-Rpa.ps1` compares each zip's
SHA-256 with its `.sha256` file and with the one the script names, and stops on a difference before anything is
unpacked. It cannot check the attestation where `gh` cannot reach GitHub: one line says so and it goes on, so leave out
`-RequireAttestation`, which would stop it. To upgrade, run the new release's `Get-Rpa.ps1` the same way, with
`-BrowserZip` too when the machine has the browser ([9. Upgrade and uninstall](windows.md#9-upgrade-and-uninstall)).

### Windows machines with the MSI

The MSI holds the package and downloads nothing. Put it in your management tool's content from the file share, as
[the fleet guide](windows-fleet.md) does: Intune and Configuration Manager carry it to each machine. To upgrade, push
the new MSI with the same command line ([6. Upgrade](windows-fleet.md#6-upgrade)). Besides the MSI, the machines need
only RPA Control's address.

## 5. Keep the mirror

Keep the files of each version you run, with their `.sha256` files and attestations, until no machine runs it: a
failed upgrade and a rollback go back to the previous version. Keep a version's images in your registry for the same
time, by digest.

## 6. What still needs the internet

These parts have no setting for a mirror today:

- **`Get-Rpa.ps1` without `-Zip`** downloads from the GitHub Release; its address is written in the script. Inside the
  site, give `-Zip` (and `-BrowserZip`) as in section 4.
- **`Get-Rpa.ps1`'s own attestation check and `-RequireAttestation`** reach GitHub. Check on the mirror side, or inside
  the site with the attestation file (section 2).
- **Settings → Community nodes → Install** in n8n installs from the npm registry. Use the tarball (section 4).
- **`docker/n8n.Dockerfile`** installs the node's dependencies from `registry.npmjs.org`, with no setting for another
  registry. Build it on the mirror side and copy the image.
- **The compose stack** (`docker-compose.yml`, [RPA Control: install](rpa-control.md)) builds its images
  from the repository's source, with the internet. Inside the site, run the images from your registry with the chart
  or the Terraform modules (section 4).
