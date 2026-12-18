# state-translation-wasm

WASM bindings for the ledger's state translations, from ledger-v8 to ledger-v9 and from ledger-v9 to ledger-v10. Two
exports, one per translation:

```typescript
export function translate_v8_to_v9_ledger_state(v8_bytes: Uint8Array): Uint8Array;
export function translate_v9_to_v10_ledger_state(v9_bytes: Uint8Array): Uint8Array;
```

Built by `../scripts/build-wasm.sh` into `pkg/`, which `../src/` imports directly. A member of the workspace defined by
the repository-root `Cargo.toml`; nothing here is published.

## Why the bindings live here and not in `midnight-ledger`

The translations themselves are normal Rust crates (`v8-to-v9-state-translation`, `v9-to-v10-state-translation`) and
stay in the ledger repository. The _bindings_ are a wallet concern: the wallet is what needs the translations reachable
from JavaScript, so it owns the `wasm-bindgen` wrapper and the packaging. That keeps the ledger repository free of a
wasm target it has no use for, and means changing the binding does not need a PR against someone else's release branch.

The dependencies are therefore ordinary crate dependencies. Neither crate is released, so each is pinned by commit — the
commits node 3.0.0-beta.1 builds against: the v8-to-v9 table at the `state-translation-v8-v9-node-2.1.101` tag, which is
the translation node 2.1.101 ran at the v9 fork, and the v9-to-v10 table at the isolated commit whose ledger-v10 side
resolves through version dependencies. Once they reach crates.io each becomes a plain `version` and nothing else
changes.

Both translations share one dependency graph, as they do in the node: both read ledger-v9 on `midnight-storage` 3, and
every ledger's storage builds on one `midnight-storage-core`, the arena a translation reads one ledger's nodes from and
writes the next's into. Ledger-v8's and ledger-v9's crates resolve to their crates.io releases. Ledger-v10's release
candidate is not on crates.io, so its crates — and the shared `midnight-storage-core` 1.3.0 — resolve from the isolate
tags node 3.0.0-beta.1 uses, through the `[patch.crates-io]` block of the **repository-root `Cargo.toml`**. Cargo only
honours `[patch]` there, which is also why the `wasm` profile lives at the root. The two `midnight-storage` entries in
that block are the patched copies described below.

## Moving a pin

The build script runs `cargo build --locked`: it compiles the graph the committed root `Cargo.lock` records and fails if
the manifests ask for anything else, so a moved tag or an edited pin cannot change what is built unreviewed. To move a
pin, edit the manifest, run the build script once — it vendors the patched storages and then stops at the lock — and
update the lock from this directory, where the vendored copies now resolve:

```bash
cargo update -p <crate>    # or a bare `cargo update` to re-resolve everything
```

Then rebuild through the script and commit the manifest and `Cargo.lock` together.

## Iterating against a local checkout

Cargo's `paths` override swaps in a local copy without touching `Cargo.toml`. Create a gitignored `.cargo/config.toml`
here (the build script runs cargo from this directory, so it is picked up):

```toml
paths = ["/path/to/midnight-ledger/v9-to-v10-state-translation"]
```

## The vendored `midnight-storage` patches — temporary, and why they exist

`midnight-storage`'s `src/state_translation.rs` imports `std::time::Instant` and calls `Instant::now()` in the metered
loop, including inside `run()`. That intrinsic is unimplemented on `wasm32-unknown-unknown` and traps, so the first
`run()` takes a translation down as `RuntimeError: unreachable` — the crate links fine and then dies on the first real
state. Each translation runs in the storage of the ledger it translates into, so both storages need the fix: 3 for the
v8-to-v9 translation, 4 for the v9-to-v10 one. Neither `midnight-storage` 3.1.0 nor 4.0.0-rc.0 carries it.

`patches/midnight-storage-3-wasm-instant.patch` and `patches/midnight-storage-4-wasm-instant.patch` are the same
cfg-gated switch to [`web-time`](https://crates.io/crates/web-time), which re-exports `std::time` on non-wasm targets
and backs `Instant` with `performance.now()` on wasm — so every other target is byte-identical. The storage-4 patch also
spells out the `license` and `repository` fields the crate inherits from the ledger workspace, since the vendored copy
is built outside it.

`../scripts/build-wasm.sh` applies them into `.vendor/` (gitignored), and the root `Cargo.toml`'s `[patch.crates-io]`
points there:

- **Storage 3** is the published crate, the release ledger-v9 resolves to: the script downloads the version named by
  `storage3_version` and checks it against `storage3_sha256`, the checksum the crates.io index records for it.
- **Storage 4** is ledger-v10's release candidate, which is not on crates.io: the script fetches only `storage/` from
  the midnight-ledger commit `storage4_commit` names — the one the `storage-4.0.0-rc.0` tag points at — and checks that
  this is the commit it got. A commit id names its content, so that is the integrity check.

**Drive cargo through the script**; a bare `cargo build` fails on the missing directories, which is deliberate — the
alternative is silently producing a wasm that traps.
`yarn workspace @midnightntwrk/wallet-sdk-state-translation verify:wasm` runs both translations on a real state, and
says which one traps if one does.

If a patch stops applying, its source has moved. Regenerate it against the new source rather than working around it, and
move the version and checksum (or the commit) with it:

```bash
# storage 3, from crates.io
curl -sSfL https://static.crates.io/crates/midnight-storage/midnight-storage-<version>.crate | tar xz
cp -R midnight-storage-<version> a && cp -R midnight-storage-<version> b
# storage 4, from the commit its tag names: copy the ledger repository's storage/ into a and b instead
# edit b/Cargo.toml and b/src/state_translation.rs, then (only the two edited files belong in the patch):
diff -u a/Cargo.toml b/Cargo.toml > wasm/patches/midnight-storage-<major>-wasm-instant.patch
diff -u a/src/state_translation.rs b/src/state_translation.rs >> wasm/patches/midnight-storage-<major>-wasm-instant.patch
```

**The real fix has to be released, not just committed to the ledger repository** — this crate takes each
`midnight-storage` from a release or a release candidate's tagged commit, which is what every other crate in the graph
builds against. Once one does carry it, delete that storage's patch, its entry in the root `Cargo.toml`'s
`[patch.crates-io]`, and its vendoring block in the build script; once both do, this section goes too.

## Two things worth knowing before editing `src/lib.rs`

1. **Serialize inside the translation's lifetime.** Returning the translated state and serializing after the
   `TypedTranslationState` drops panics with
   `storage-core/src/arena.rs: "Arena should contain current serialization target"` — the translated nodes live in the
   arena the translation owns. With `panic = "abort"` the first panic also leaves an arena `RefCell` borrowed, so every
   later call fails with a misleading `RefCell already borrowed`; chase the first panic, not the repeat.
2. **The panic hook is load-bearing.** The `wasm` profile aborts on panic, so without `console_error_panic_hook` every
   failure reaches JavaScript as a bare `RuntimeError: unreachable`. Both bugs above were undiagnosable until it was
   added.

## Toolchain

```bash
brew install rustup binaryen llvm
rustup default stable
cargo install wasm-bindgen-cli --version 0.2.108 --locked
```

- `rustup`, not brew's `rust` — the latter cannot add targets, so no `wasm32-unknown-unknown` std.
- No `rustup target add` needed: the root `rust-toolchain.toml` pins the toolchain and lists the target, so rustup
  installs both on the first `cargo` invocation.
- `wasm-bindgen` must be exactly `0.2.108`, matching the `Cargo.toml` pin; the CLI rejects a `.wasm` built by another
  version. Brew's is newer, so install it via cargo.
- **`llvm` is required on macOS.** Apple's clang has no wasm32 target, so `blst`'s C build fails with
  `unable to create target`. The build script wires `CC_wasm32_unknown_unknown` to it automatically.
- `git`, for the storage-4 source.
