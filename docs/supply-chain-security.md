# Supply-chain security

CI controls from F1.12 for this repository. The workflow is `.github/workflows/supply-chain.yml`.

**Status: built, not yet run on GitHub Actions.** Each tool was run locally and the decision scripts have unit
tests. Until the first green run on GitHub this is not "done".

## Controls

| Control | What it does | Blocks | Where |
|---|---|---|---|
| Actions pinned by SHA | Every external `uses:` carries the 40-character commit SHA and the version in a comment | Review | all files in `.github/workflows/` |
| Least privilege | `permissions: {}` at workflow level, `contents: read` per job, `persist-credentials: false` on checkout. Only `sbom-release` has `contents: write` | Review | all workflows |
| `npm audit` | High and critical advisories in `package-lock.json`, dev dependencies included | Yes | job `npm-audit` |
| Secret scan | gitleaks on the working tree and on the commits of each push or pull request | Yes | job `secrets` |
| Licenses | Lockfile licenses against `.github/license-allowlist.txt` | Yes | job `licenses` |
| DCO | `Signed-off-by` on every commit of a pull request | Yes (PRs only) | job `dco`, `scripts/check-dco.sh` |
| SBOM | CycloneDX JSON from `syft`, uploaded as a run artifact and attached to each published release | n/a | jobs `sbom`, `sbom-release` |
| Expiring exceptions | A finding is tolerated only by an entry naming its id, reason, owner and expiry date | Yes | `.github/security-exceptions.yml`, `scripts/vuln_gate.py` |
| Dependabot | Weekly update PRs for actions, npm, terraform and the Dockerfile | No | `.github/dependabot.yml` |

The workflow runs on pull requests to `main`, pushes to `main`, Mondays 06:17 UTC (new advisories without a code
change), published releases and manual dispatch. It does not use `pull_request_target`.

## Deploy workflow

`deploy.yml` authenticates to Google Cloud with the `GCP_SA_KEY` service-account key (`credentials_json`), so no
job needs `id-token: write`. Jobs get `contents: read` only. Secret values reach shell steps through `env:`,
not through `${{ }}` text inside `run:`. Runs are serialized (`concurrency`, no cancel in progress) because
cancelling `terraform apply` or `helm upgrade` halfway is worse than waiting. Deploy behavior is otherwise unchanged.

## Secret scan scope and commit 69c652d

Commit `69c652d` contains a Dynatrace API token. Its revocation and the history rewrite are handled in a separate
change, so this workflow scans the working tree and the commit range of each change, not the full history.
gitleaks 8.30.1 with default rules reported no leak over the full history of `origin/main` when measured on
2026-12-09, so the narrower scope does not hide something the tool can detect. After the rewrite is merged, switch
the range scan to `gitleaks git .` (full history). Never put the token value in an allowlist.

## Tool versions

Versions and checksums are at the top of `supply-chain.yml`. Change a version and its checksum together.
gitleaks 8.30.1 and syft 1.57.2 are release binaries verified by SHA-256 with `scripts/install-verified.sh`.
Nothing is piped into a shell.

## Updating action SHAs

1. `git ls-remote https://github.com/OWNER/ACTION refs/tags/vX.Y.Z "refs/tags/vX.Y.Z^{}"`
2. Use the `^{}` line when it exists (annotated tag), otherwise the single line.
3. Write `uses: OWNER/ACTION@<sha40> # vX.Y.Z`. Dependabot normally does this.

Check: `grep -rn 'uses:' .github/workflows | grep -vE '@[0-9a-f]{40} # '` prints nothing.

## Exceptions

`.github/security-exceptions.yml` is the only way to tolerate a finding. One entry per id and tool, no wildcards,
`expires` at most 90 days ahead. An expired entry fails the job even if the finding is gone. Delete an entry as
soon as the fix lands (the gate warns when an entry matches nothing).

## What this does not cover

- No image or Terraform scanning (Trivy, tfsec). The Dockerfile and `terraform/` are only watched by Dependabot.
- No artifact signing or SLSA provenance. The SBOM is not signed.
- No Go or Rust code here, so no `govulncheck` or `cargo audit`.
- `npm audit` sees known advisories only. Typosquats and malicious new releases are not detected.
- DCO checks that the trailer matches the author or committer email. It does not verify identity. The bot exemption needs both an exact dependabot or renovate noreply author email and `noreply@github.com` as committer, but git metadata is free text, so someone who forges both still skips the check. Review and branch protection remain the control.
- Releases are not gated on the scan. ``deploy.yml`` does not depend on `supply-chain.yml`, so a tag cut on a red `main` still ships. Branch protection on `main` (required status checks) is the only barrier, and it is a repository setting.
- Exceptions are keyed by advisory id and tool, not by package or path. An entry written for a dev dependency also covers the same id if it later shows up in a production dependency. Name the package in `reason` and review entries when dependencies move.
- License data comes from the lockfile. Packages without a license field fail until reviewed.
