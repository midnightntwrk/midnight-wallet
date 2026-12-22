# Developer Guide

This document is intended for maintainers and contributors to the **Midnight Wallet** repository.  
It describes the internal development and **release management** process used to maintain consistent, automated
versioning and publishing.

> 💡 Using Claude Code on this repo? Recommended personal permission settings (secret-read denies, gated git/gh
> commands) are documented in [`docs/ClaudeCode.md`](docs/ClaudeCode.md).

---

## 📚 Overview

We use **[Changesets](https://github.com/changesets/changesets)** to handle versioning and changelog generation, and the
**[Changesets GitHub Action](https://github.com/changesets/action)** to automate the creation of release pull requests
and publishing to our package registry.

This setup ensures that:

- Each meaningful change is explicitly versioned.

- Changelogs are consistent and automatically generated.

- Releases are automated, reproducible, and traceable.

---

## Branching Strategy

We use a simple, linear workflow. Branch names are not enforced, but the strongly recommended pattern is:

```
<type>/<ticket>-<short-description>
```

- `<type>` is a [Conventional Commits](https://www.conventionalcommits.org/) type: `feat`, `fix`, `docs`, `style`,
  `refactor`, `perf`, `test`, `build`, `ci`, `chore`.

- `<ticket>` is the issue number, when there is one (omit if there genuinely isn't).

- `<short-description>` is kebab-case.

Examples: `feat/123-optional-balancing`, `docs/576-restructure-docs-and-claude`, `chore/bump-ledger-v9`.

**Rules**

- Open PRs from these branches → merge into `main` after review and green CI.

- Do **not** bump versions or edit changelogs manually — Changesets handles this.

Reserved branch (automated):

- `changeset-release/main` → Created and maintained by the **Changesets GitHub Action**.  
  This branch is used to automatically generate a **“chore: release”** pull request containing:
  - Version bumps for affected packages

  - Updated changelogs

  - (Normally) removal of processed `.changeset` files once a stable release is made

  When this **release PR** is merged into `main`, the same GitHub Action:
  - Publishes new versions to the package registry

  - Pushes git tags for each released version

  - Commits changelog and version updates back to `main`

Behavior of the Automated Release Pull Request:

The Changesets GitHub Action maintains a single automated pull request, typically named `chore: release` — or
`chore: release (<tag>)` during pre-release mode (for example, `chore: release (beta)` or `chore: release (rc)`). It is
created from the latest commit on `main` as a new branch named `changeset-release/main`, which the action updates
automatically to stay in sync with ongoing changes.

**When Left Open**

If the release PR remains open, subsequent merges into main (that include new .changeset files) will automatically
trigger the workflow to update the same PR. In most cases, you won’t see additional commits appear in the PR history —
instead, the existing “version bump” commit is force-pushed with updated content. This happens because the Changesets
Action regenerates the release commit and changelog each time to reflect the latest changes. The PR effectively stays in
sync with main, always representing the next release version.

💡 This is expected behavior — it ensures that you always have a single, up-to-date release PR, rather than many
separate ones.

**When Closed**

If you manually close the release PR without merging, the release branch (`changeset-release/main`) still exists
remotely. The next time the GitHub Action runs (for example, after new commits land on `main`), it will detect that
there are unreleased changes and automatically recreate the PR.

In practice, there’s rarely a reason to close the PR manually — since it will simply be recreated on the next run. The
only valid reason to close it might be to temporarily disable automated releases or clean up stale state — but the PR
will return as soon as the release workflow runs again.

> 💡 During **pre-release (beta) mode**, the `.changeset` files are **not removed** after publishing.  
> They remain in place so that subsequent beta releases (e.g., `1.0.0-beta.1`, `1.0.0-beta.2`, etc.) can be generated
> incrementally.  
> Once the repository exits beta mode, the next stable release will remove all processed `.changeset` files as usual.

---

## Release Lines: `main` (2.x), `v3` (3.x) and `v1` (1.x)

The SDK had **two release lines**, because the 2.x line migrated from `@midnight-ntwrk/ledger-v8` to
`@midnightntwrk/ledger-v9` (a breaking change). 2.x was built on a `v2` branch until it merged into `main`; that branch
is retired. 2.0.0 was released on 2026-11-05, and 2.x owns the `latest` dist-tag. The 1.x line on `v1` is retired too:
1.x gets no more releases.

The 3.x line adds `@midnightntwrk/ledger-v10` (a breaking change) and is built the same way, on a `v3` branch until it
merges into `main`. Its release candidates are released from `v3`, so `main` can still ship 2.x releases meanwhile.

| Branch | Line | Ledger                              | Publishes as                                                                |
| ------ | ---- | ----------------------------------- | --------------------------------------------------------------------------- |
| `main` | 2.x  | v8 below `forks.v9`, v9 from it     | `latest` dist-tag, `rc` during a release candidate, canaries under `canary` |
| `v3`   | 3.x  | as `main`, and v10 from `forks.v10` | `rc` dist-tag, canaries under `canary-v3`                                   |
| `v1`   | 1.x  | v8                                  | retired: no more releases; nothing is pushed to `v1`                        |

How releases work:

- `main` releases stable versions under `latest`. To put a release candidate out first, enter pre-release mode with
  `yarn changeset pre enter rc` (see [Pre-release (Beta) Mode](#pre-release-beta-mode)): releases are then versioned
  `X.Y.Z-rc.N` and published under the `rc` dist-tag, and `yarn changeset pre exit` makes the next release the stable
  one. A stable release does not move the `rc` dist-tag, so it keeps pointing at the last release candidate.
- Switching the tag in the middle of a cycle does not restart the counter (`2.0.0-beta.4` would become `2.0.0-rc.5`), so
  the first release PR after a switch is renumbered to `-rc.0` by hand, in package versions, internal dependency ranges
  and changelogs. Switching the tag alone releases nothing: the PR that switches it must also carry a changeset that
  `patch`-bumps every published package, or no release PR opens.
- `v1` is the retired 1.x branch. It is kept as it was, and nothing is pushed to it: its own `.github/workflows/cd.yml`
  still publishes on a push to `v1`, including the retired `@midnight-ntwrk` alias, so a push there would release 1.x
  again.
- `v3` is in `rc` pre-release mode, and its release PR (`changeset-release/v3`) releases `X.Y.Z-rc.N` under `rc`. For
  `v3` only, `.changeset/config.json` has `"baseBranch": "v3"` and `.github/workflows/cd.yml` lists `v3`, so that CD
  runs there; both go back to `main` when `v3` merges, with `yarn changeset pre exit` for the stable 3.0.0.
- All work targets `main`, apart from ledger-v10 work, which targets `v3` until it merges.

## Known Install Warnings

`yarn install` currently ends with `Done with warnings` because of one unresolved peer range. It is expected, and it is
not a sign of a broken install:

```
YN0060: graphql is listed by your project with version 17.0.2, which doesn't satisfy
        what graphql-config (via @graphql-codegen/cli) and other dependencies request
        (^15.10.1 || ^16.0.0).
```

`packages/indexer-client` runs **graphql 17** deliberately. The narrow range comes from `graphql-config`, pulled in
transitively by `@graphql-codegen/cli`, which is a codegen-time devDependency. `graphql-config` has not yet published a
release that declares graphql 17 support, and its latest version still caps at `^16`.

The skew is cosmetic in practice. Running `yarn workspace @midnightntwrk/wallet-sdk-indexer-client gql:codegen` against
graphql 17 succeeds and reproduces byte-identical generated output.

Two things that do **not** work, so please do not re-attempt them:

- A `packageExtensions` entry in `.yarnrc.yml` widening the range. Yarn ignores it, because package extensions add
  missing metadata rather than replace an existing peer range.
- Bumping `graphql-tag` to 2.12.7, which does declare graphql 17. `graphql-config` alone still caps the combined range
  at `^16`, so the warning stays.

Clearing it properly needs an upstream `graphql-config` release, or a local `yarn patch`. A patch was judged not worth
the maintenance cost for a cosmetic warning. Revisit when `graphql-config` ships graphql 17 support.

---

## Testing Tiers & CI

Tests are split by **filename suffix** so each tier can run independently:

- **Unit** — `*.test.ts`: pure, no Docker/network/external services. `yarn test:unit`.
- **Integration** — `*.integration.test.ts`: require infra (Docker/testcontainers, indexer, node, prover).
  `yarn test:integration`.
- **End-to-end** — full wallet flows through the public API live in the `e2e-tests` package as `*.undeployed.test.ts`
  and run via `turbo test-undeployed` (smoke subset on PRs, full suite nightly). The docs-snippets runner is also e2e
  and runs in that lane while staying in its own package.
- **Fork crossing** — a fourth e2e sub-project, `fork` (`*.fork.test.ts`, `yarn turbo test-fork`): boots a chain from
  the ledger-v8 node's spec, runs it on the ledger-v10 binary, and enacts the real ledger 8 → 9 and then 9 → 10 runtime
  upgrades so a wallet crosses both actual protocol boundaries — something no other lane does, since every other stack
  is on ledger-v10 from block 1. It is in neither the PR smoke lane nor the nightly undeployed run; it has its own
  nightly/dispatch workflow, `.github/workflows/e2e-hard-fork.yml`, and is documented in `packages/e2e-tests/README.md`.

In CI, unit tests run as a fast early gate. Integration tests run as a **matrix with one job per file** (own runner +
own Docker stack), so no two files contend for infra and a failing file never cancels the rest. The file list is
discovered dynamically from `*.integration.test.ts` — adding a test automatically gets it its own parallel CI job, and
wall-clock time stays at the slowest single file regardless of how files are distributed across packages. The matrix
lives in a reusable workflow (`.github/workflows/integration.yml`) invoked as a single `Integration Tests` job, so
GitHub nests the per-file jobs under one collapsible check.

The required status check for merge is the aggregate **`Tests`** job. It always requires `Test Scope`, Build and General
Checks to pass. When `Test Scope` decides the tests run, `Tests` passes only when **all** tiers pass — unit,
integration, smoke e2e and the serialization-format check. When `Test Scope` decides they are skipped, `Tests` passes
only when every one of those jobs was skipped. These rules live in `.github/scripts/ci-tests-gate.sh`, pinned by its
table test `.github/scripts/ci-tests-gate.test.sh`, which `Test Scope` runs.

**PRs to `main` that change no code skip the test jobs.** `Test Scope` runs alongside Build and diffs the PR branch
against its merge-base with `main`. When every changed file is on the skip list, Build and General Checks still run (the
format check and the fork-vocabulary check read Markdown), but Build WASM Translation, Unit Tests, Integration Tests,
Smoke E2E, Serialization Formats, Build for Publishing and Publish Checks are skipped, and `Tests` passes.

The source of truth for the skip list is `.github/scripts/ci-test-scope.sh`; the list below is a copy for reading. To
change it, edit the script and its table test `.github/scripts/ci-test-scope.test.sh` (which `Test Scope` runs), then
update this copy. The skip list:

- any `*.md` file, at any depth (READMEs, changesets, `CHANGELOG.md`)
- `docs/**`
- `.changeset/pre.json` and `.changeset/config.json`
- `.claude/**`, `LICENSE`, `.github/ISSUE_TEMPLATE/**`

Any other file, in any amount, runs everything. Only a PR that targets `main` can skip: a PR to any other base (a
stacked PR, say), pushes to `main`, manual runs and the changesets release PRs (`changeset-release/*`) always run
everything. `Test Scope` runs the copy of the script from the PR's base, not the branch's, so a change to the skip list
takes effect once it is on `main` and cannot skip the tests of the PR that makes it. That guards against accidents, not
intent: a branch can still edit `.github/workflows/ci.yml`, so review of changes there is what keeps the gate honest.
The `Test Scope` log lists the files that decided it.

To force a full run on a skipped branch, start CI by hand: **Actions → CI → Run workflow**, picking the branch
(`workflow_dispatch`). The manual run and the PR run sit in separate concurrency groups, so neither cancels the other.

**Local setup:** `nvm use && corepack enable`, then `yarn` (or `nix develop` with direnv). For tests requiring
infrastructure: `cp .env.example .env` and set `APP_INFRA_SECRET` (e.g. `openssl rand -hex 32`).

**Web packaging note:** browser builds require polyfills for Node's `Buffer` and `assert`.

---

## Versioning with Changesets

We use **[Semantic Versioning (SemVer)](https://semver.org/)**:

MAJOR.MINOR.PATCH

| Type    | Example | When                               |
| ------- | ------- | ---------------------------------- |
| `major` | `2.0.0` | Breaking changes                   |
| `minor` | `1.2.0` | Backwards-compatible features      |
| `patch` | `1.2.1` | Bug fixes or internal improvements |

---

### How We Manage Versions and Releases

We use the **[Changesets](https://github.com/changesets/changesets)** library to automate versioning and releases.

Changesets helps us:

- Track what changed between releases

- Automatically determine version bumps (major/minor/patch)

- Generate changelogs

- Create automated release pull requests

- Publish new versions

In short, it removes manual version management — developers just describe their changes, and Changesets does the rest.

---

### What Is a “Changeset”?

A **changeset** is a small Markdown file that describes what changed and how it should affect versioning.  
Each changeset acts as a lightweight _"release note draft"_ for the automation system and is stored inside the
`.changeset/` directory.

When you create a changeset using `yarn changeset add`, it automatically generates a uniquely named file (e.g.
`.changeset/bright-shoes-add.md`).

The name is randomly generated to avoid collisions and has no special meaning — the content of the file is what defines
the actual versioning behavior.

Each changeset tells Changesets:

- Which package(s) were affected

- What type of version bump to apply

- A short summary for the changelog

For example:

```markdown
---
'@midnightntwrk/wallet-sdk-shielded': patch
---

feat: remove new coins from shielded tx balancer api
```

When merged into main, these .changeset files are picked up by the GitHub Action to:

Generate or update the automated `chore: release` pull request

- Update changelogs

- Prepare new version tags

- Publish packages once the release PR is merged

---

### Adding a Changeset

When your PR introduces a change that should be released, you need to create a Changeset:

```bash
yarn changeset add
```

This is an interactive command that guides you through selecting the affected packages and defining how the release
should behave.

---

Selecting Packages:

When prompted, you’ll see two groups: `changed packages` and `unchanged packages`.

```
🦋  Which packages would you like to include? …
◉ changed packages
  ◉ @midnightntwrk/wallet-sdk-shielded
◯ unchanged packages
  ◯ @midnightntwrk/wallet-sdk-abstractions
  ◯ @midnightntwrk/wallet-sdk-address-format
  ◯ @midnightntwrk/wallet-sdk-capabilities
  ◯ @midnightntwrk/wallet-sdk-dust-wallet
  ◯ @midnightntwrk/wallet-sdk-facade
  ◯ @midnightntwrk/wallet-sdk-hd
  ◯ @midnightntwrk/wallet-sdk-indexer-client
  ◯ @midnightntwrk/wallet-sdk-node-client
  ◯ @midnightntwrk/wallet-sdk-prover-client
```

You should generally select only the main parent changed packages. Changesets automatically includes all dependent
internal packages where required.

> ⚠️ While you can select unchanged packages to force a release, this is almost never needed. Changesets automatically
> detects which packages have changed by analyzing their package.json and source content.

Packages that are private or explicitly ignored in the .changeset/config.json will not be included. For example, we
currently ignore test-related packages:

```json
"ignore": ["@midnight/wallet-e2e-tests", "@midnightntwrk/wallet-integration-tests"],
```

---

Choosing the Version Bump

After selecting packages, you’ll choose the version bump type:

- major → breaking change

- minor → new feature (backwards-compatible)

- patch → small fix or internal improvement

Then you’ll add a short summary, which will later appear in the generated `CHANGELOG.md` files.

---

### Important: What Happens (and What Doesn’t)

At this stage, no actual version numbers are changed — the .changeset file you create is simply a record of what should
happen during the next release.

When the Changesets GitHub Action later generates the automated release PR (`chore: release`):

- It applies the recorded version bumps to the relevant packages.

- It updates each package’s CHANGELOG.md.

- It also updates dependent packages (if any) to reference the newly bumped versions.

> 💡 Running `yarn changeset add` only creates the release instructions. The real version and dependency updates happen
> automatically inside the release PR.

---

### Running the Check for Missing Changesets

You should generally run `yarn changeset add` at the very end of your PR, once your code changes are complete and ready
for review.

There is a GitHub workflow that validates this — it will fail your PR if changes are detected but no changeset is
present.

You can also verify this locally:

```bash
yarn changeset:check
```

Internally, this runs:

```bash
yarn changeset status --since=origin/main --verbose
```

If packages have changed but no changeset was added, you'll see an error like:

```
🦋  error Some packages have been changed but no changesets were found. Run `changeset add` to resolve this error.
🦋  error If this change doesn't need a release, run `changeset add --empty`.

```

---

### Empty Changesets

If your change doesn’t require a new release — for example, documentation updates, typo fixes, or internal-only changes
— you can add an empty changeset:

```bash
yarn changeset add --empty

```

An empty changeset acts as an explicit acknowledgment that "these changes do not warrant a version bump." It allows CI
checks to pass while keeping release history accurate and intentional.

---

### Pre-release (Beta) Mode

In some cases, we need to publish **pre-release (beta)** versions before making a full stable release — for example, to
share early builds for testing or internal validation.

Changesets supports this workflow through **pre-release mode**, which allows versions such as:

```
1.0.0-beta.1
1.0.0-beta.2
1.0.0-beta.3
```

These are normal semantic versions, but with a pre-release tag (`-beta` in this case).  
This lets us release and iterate on beta versions before promoting the same code to a stable version.

---

#### Checking If You’re in Pre-release Mode

There isn’t a dedicated CLI command that explicitly reports “pre-release mode,” but you can easily verify it by
inspecting the `.changeset/pre.json` file:

```bash
cat .changeset/pre.json
```

- If the file exists and "mode" is set to "pre", the repository is currently in pre-release mode — new versions will be
  published with a prerelease tag (e.g., -beta). The prerelease tag can be confirmed by checking the contents of the
  "tag" attribute in the JSON.

- If the file exists and "mode" is set to "exit", prerelease mode has been exited, and the next release will be a normal
  stable release. The `.changeset/pre.json` file will remain until the next stable release is published, at which point
  it is automatically deleted.

- If the file does not exist, the repository is not in prerelease mode, and all releases are standard stable versions.

---

#### Entering Pre-release Mode

To start publishing beta versions, run:

```bash
yarn changeset pre enter beta
```

The final argument (beta in this case) defines the tag name used for prerelease versions — both for the version suffix
(e.g. `1.0.0-beta.1`) and for the package repository dist-tag. You can use any tag name such as alpha, rc, next, or
preview, depending on your release strategy.

> ⚠️ **Note**: You can only enter prerelease mode if the repository is not already in prerelease mode. If you try to run
> this command while already in prerelease mode, you’ll see an error like:

```
🦋  error `changeset pre enter` cannot be run when in pre mode
🦋  info If you're trying to exit pre mode, run `changeset pre exit`
```

In that case, you must exit pre-release mode first by following the instructions below, under the section _Exiting
Pre-release Mode_.

This command performs the following:

- Enables pre-release mode for the repository.

- Adds a `.changeset/pre.json` file which marks that the project is in pre-release state.

- Tells Changesets and the GitHub Action that all future version bumps should use the selected prerelease suffix (e.g.,
  -beta, -alpha, -rc).

- Keeps `.changeset` files after each release so that new beta versions can continue building on the same set of
  changes.

While in pre-release mode, when the Changesets GitHub Action runs, it will:

- Create or update the automated `chore: release` PR as usual.

- The GitHub Action will create or update the release PR with a title that includes the prerelease tag (e.g.,
  `chore: release (beta)`), indicating that the repository is in prerelease mode.

- Apply version bumps that include the pre-release tag (e.g., 1.3.0-beta.1 → 1.3.0-beta.2).

- Not remove any `.changeset` files after merging — they remain for future beta iterations.

- Publish new versions to the registry using the same tag name for both the version suffix and the npm dist-tag  
  (e.g., a prerelease entered with `beta` produces versions like `1.3.0-beta.1` published under the `beta` dist-tag).

This allows a continuous stream of beta versions without consuming your pending .changeset files.

---

#### Exiting Pre-release Mode

Once you are ready to move from a pre-release version to a stable release, run:

```bash
yarn changeset pre exit
```

This command:

- Updates `.changeset/pre.json` to set "mode": "exit", marking that prerelease mode has been exited.
- Stops generating further prerelease (-beta, -alpha, etc.) versions.
- Prepares the next release to be a normal stable release (no prerelease suffix).

What happens next (on the next stable release PR):

- The Changesets GitHub Action creates a standard `chore: release` PR with stable SemVer versions (e.g., 1.3.0 instead
  of 1.3.0-beta.3).

- The release PR title no longer includes the prerelease tag — it will simply be `chore: release`, indicating a normal
  stable release.

- All relevant `.changeset` files are consumed and removed as part of that PR.

- After the PR is merged and publish completes, `.changeset/pre.json` is deleted automatically  
  _(the file remains with `"mode": "exit"` until that stable release is merged)._

- Packages are published under the default latest dist-tag.

You can re-enter prerelease mode later (for example, starting a new beta, rc or next cycle) by following the section
_Entering Pre-release Mode_.

---

### Simulating the Release Process (Locally)

It can sometimes be helpful to preview what the automated release PR will look like — including version bumps and
generated changelogs — before the GitHub Action runs.

#### ⚠️ Important Notes

Before running any simulation commands, please read carefully:

- **Run on a clean working tree.**  
  Ensure there are no uncommitted changes before running. This command modifies multiple files (`package.json`,
  `CHANGELOG.md`, etc.).

- **Never commit or push these changes.**  
  The simulation is for **local inspection only** and should not be checked in.  
  The real version bumps and changelog updates are applied automatically by the GitHub Action when the release PR is
  created.

- After reviewing the output, you can safely revert your workspace:

  ```bash
  git reset --hard
  ```

### Running the Simulation

You can simulate the release process locally using:

```bash
yarn changeset:version
```

or directly with:

```bash
yarn changeset version
```

This command takes all pending .changeset files and applies the exact same logic that the Changesets GitHub Action would
during the creation of the automated `chore: release` PR. It will:

- Update version numbers in the affected package.json files.

- Update or generate the corresponding CHANGELOG.md entries.

- (In a monorepo) bump any dependent packages automatically.

- (`changeset:version` only) Re-resolve every `@midnightntwrk/wallet-sdk-*` entry in `yarn.lock` with `yarn up -R`. A
  published release that `serialization-tests` installs can ask for a range of an SDK package, such as
  `@midnightntwrk/wallet-sdk-utilities@^1.2.0`, that the workspace satisfies only once its version leaves pre-release.
  `yarn install --mode=update-lockfile` keeps the old npm resolution for that range, and CI's hardened install then
  fails on it with `YN0078 Invalid resolution`.

This allows you to review exactly what will happen once the release PR is created — without pushing or triggering any
automated workflows.

> 💡 This is a great way to verify version bump behavior and generated changelogs before merging your PR — especially
> when working with multiple interdependent packages.
