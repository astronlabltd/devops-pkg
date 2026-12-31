# Reusable actions

These composite actions provide general CI steps. Pin callers to a reviewed 40-character commit.

| Step | Inputs | Outputs |
| --- | --- | --- |
| `checkout` | `commit` (required), `directory` (`.`), `token` (`github.token`) | absolute `directory`, verified `commit` |
| `check-digests` | `directory`, `list`, optional `list-sha256` | `sha256` of the list |
| `prepare-tools` | multiline `archives`, `directory` | absolute `directory` |
| `run-program` | `program`, `args-file`, `working-directory` (`.`), `timeout-seconds`, `output-file`, `show-output` (`false`), `allow-failure` (`false`) | `exit-status`, `timed-out`, absolute `output-file` |
| `pack` | `directory`, `archive` | absolute `archive`, `sha256` |
| `store` | `name`, `archive`, `sha256`, `retention-days` (`1`) | none |
| `fetch` | `name`, `sha256`, new `archive` path | absolute `archive` |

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
- `checkout` removes `.git` after its checks, so later steps cannot run Git commands there. Submodules are refused.
- `pack` refuses links and files of 8 GiB or more.
- `store` skips archives inside a hidden folder (a name that starts with `.`), and the step then fails. Anyone who can read the repository can download the artifact.
- `FILES.sha256` lists every other file under `actions/`. It cannot hold its own digest: the commit ID fixes it, and the commit message records its SHA-256. To check a commit, run `sha256sum FILES.sha256` and `sha256sum -c FILES.sha256` in `actions/`.
