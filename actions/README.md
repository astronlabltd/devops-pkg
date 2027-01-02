# Reusable actions

These composite actions provide general CI steps. Pin callers to a reviewed 40-character commit.

| Step | Inputs | Outputs |
| --- | --- | --- |
| `checkout` | `commit` (required), `directory` (`.`), `token` (`github.token`), `keep-git` (`false`), `extra-commits` (empty) | absolute `directory`, verified `commit` |
| `check-digests` | `directory`, `list`, optional `list-sha256` | `sha256` of the list |
| `prepare-tools` | multiline `archives`, `directory` | absolute `directory` |
| `run-program` | `program`, `args-file`, `working-directory` (`.`), `timeout-seconds`, `output-file`, `show-output` (`false`), `allow-failure` (`false`) | `exit-status`, `timed-out`, absolute `output-file` |
| `pack` | `directory`, `archive` | absolute `archive`, `sha256` |
| `store` | `name`, `archive`, `sha256`, `retention-days` (`1`) | none |
| `fetch` | `name`, `sha256`, new `archive` path, `wait-seconds` (`0`), `poll-seconds` (empty, calculated); or, instead of `sha256` and `archive`: `allow-unknown-sha256` (`false`), `directory`, `max-archive-bytes`, `max-unpacked-bytes` | absolute `archive` or `directory`, `sha256` of the archive |

## Example

One job packs the caller's exact commit and stores it. A second job fetches it, checks its digest and unpacks it.

```yaml
name: CI
on: workflow_dispatch
permissions:
  contents: read
jobs:
  package:
    runs-on: ubuntu-24.04
    outputs:
      sha256: ${{ steps.packed.outputs.sha256 }}
    steps:
      - id: source
        uses: astronlabltd/devops-pkg/actions/checkout@<40-character commit id>
        with:
          commit: ${{ github.sha }}
          directory: source
      - id: packed
        uses: astronlabltd/devops-pkg/actions/pack@<40-character commit id>
        with:
          directory: source
          archive: ${{ runner.temp }}/source.tar
      - uses: astronlabltd/devops-pkg/actions/store@<40-character commit id>
        with:
          name: source
          archive: ${{ steps.packed.outputs.archive }}
          sha256: ${{ steps.packed.outputs.sha256 }}
  use:
    needs: package
    runs-on: ubuntu-24.04-arm
    steps:
      - uses: astronlabltd/devops-pkg/actions/fetch@<40-character commit id>
        with:
          name: source
          sha256: ${{ needs.package.outputs.sha256 }}
          archive: ${{ runner.temp }}/source.tar
      - uses: astronlabltd/devops-pkg/actions/prepare-tools@<40-character commit id>
        with:
          archives: ${{ needs.package.outputs.sha256 }}  ${{ runner.temp }}/source.tar
          directory: unpacked
```

The files are then in `unpacked/source.tar/`.

## Notes

- GitHub prints every `with:` input and every job environment value in normal and debug logs. Only registered secrets are masked. `run-program` therefore takes arguments from a JSON file; it has no arguments input.
- `run-program` is not a sandbox. The program runs as the same user as the job. Put untrusted programs in their own job.
- Git LFS files remain pointer files after `checkout`.
- `prepare-tools` can extract an archive created by `pack`.
- `check-digests` compares files, so it does not report an extra empty folder.
- By default `checkout` removes `.git` after its checks. `keep-git` accepts only `true` or `false`. With `keep-git: true`, it keeps the fetched objects and local checkout metadata, with no remote, branch, tag or credential; hooks are disabled and attribute conversion is off. `extra-commits` accepts full lowercase 40-character commit IDs or `full`. `full` fetches the complete history of the input commit and listed extra commits, not all branches or tags. Submodules are refused.
- With kept `.git`, `pack` and `check-digests` treat its files like any other files under the selected directory.
- `fetch` checks up to 30 times. `poll-seconds` must be 5 through 3600 and large enough to stay within 30 looks; an invalid interval reports the smallest allowed value. If omitted, the interval is `max(10, ceil(wait-seconds / 29))`. Waiting adds billed job time and needs no extra permission or token. The waiting job must already know the SHA-256: outputs of the storing job are readable only through `needs`, which waits for that job to end.
- `actions/pinned/<action>-<commit>.sha256` lists every file digest for the exact artifact action commit used by `store` or `fetch`, including `action.yml` and its `dist/` main file. Check a list by checking out that action repository at the named commit and running `sha256sum -c <list-file>` from its root.
- `pack` refuses links and files of 8 GiB or more.
- `store` skips archives inside a hidden folder (a name that starts with `.`), and the step then fails. Anyone who can read the repository can download the artifact.
- `FILES.sha256` lists every other file under `actions/`. It cannot hold its own digest: the commit ID fixes it, and the commit message records its SHA-256. To check a commit, run `sha256sum FILES.sha256` and `sha256sum -c FILES.sha256` in `actions/`.

## Fetching an archive without a known digest

Set `allow-unknown-sha256` to `'true'`, give a new or empty real `directory` (not a link), and set both byte limits:

```yaml
- uses: astronlabltd/devops-pkg/actions/fetch@<40-character commit id>
  with:
    name: build-output
    allow-unknown-sha256: 'true'
    directory: restored
    max-archive-bytes: '104857600'
    max-unpacked-bytes: '100000000'
```

The `directory` output is absolute, `archive` is empty, and `sha256` is the digest of the archive that arrived. The content is untrusted: this digest identifies what arrived, not who stored it or whether it is safe. Any job in the run can store under the artifact name. Check the content before running or sourcing it, or before passing it to a privileged job.

The download action fetches the stored file before this action can inspect it and provides no size limit or size output. An oversized stored file can use disk and time before the step rejects it and removes its private copy. `skip-decompress` keeps that action from unpacking the stored ZIP, so only the stored compressed file lands before its size check. The inflation stream then stops when it exceeds `max-archive-bytes`. The archive from `pack` is not compressed inside the stored ZIP, so `max-archive-bytes` must cover the full size of the files plus their headers. `max-unpacked-bytes` is enforced before each file write.

This mode accepts only the single-file ZIP and tar form produced by `pack` and stored with `store`. It refuses links, unsupported entries, unsafe paths, malformed archives, and conflicting paths. Empty files and folders do not count toward `max-unpacked-bytes`; each still uses at least 512 bytes of `max-archive-bytes`.
