#!/usr/bin/env bash
# This file is part of MIDNIGHT-WALLET-SDK.
# Copyright (C) Midnight Foundation
# SPDX-License-Identifier: Apache-2.0
# Licensed under the Apache License, Version 2.0 (the "License");
# You may not use this file except in compliance with the License.
# You may obtain a copy of the License at
# http://www.apache.org/licenses/LICENSE-2.0
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Build the state translation WASM artifact that this package loads: the ledger's v8-to-v9 and v9-to-v10 translations.
#
# Output: wasm/pkg/, which is exactly where the loader looks by default. Run from anywhere; paths are resolved relative
# to this script.
#
# Requires a Rust toolchain with the wasm32-unknown-unknown target, wasm-bindgen 0.2.108, and wasm-opt. See ../README.md.
set -euo pipefail

package_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
crate_dir="$package_dir/wasm"
# The crate is a member of the repository-root Cargo workspace, so the lockfile and target directory are the root's.
repo_root="$(cd "$package_dir/../.." && pwd)"
out_dir="$crate_dir/pkg"
vendor_dir="$crate_dir/.vendor"
crate_lib=state_translation_wasm

# `wasm-bindgen` must match the `wasm-bindgen` crate version pinned in Cargo.toml exactly; it rejects a .wasm produced
# by any other version, so fail here with a clear reason rather than mid-build.
required_bindgen=0.2.108
for tool in cargo wasm-bindgen wasm-opt; do
  command -v "$tool" >/dev/null || {
    echo "error: $tool not found on PATH. See $package_dir/README.md for the toolchain." >&2
    exit 1
  }
done
have_bindgen="$(wasm-bindgen --version | awk '{print $2}')"
[ "$have_bindgen" = "$required_bindgen" ] || {
  echo "error: wasm-bindgen $required_bindgen required, found $have_bindgen." >&2
  echo "       cargo install wasm-bindgen-cli --version $required_bindgen --locked" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Vendor `midnight-storage` with the wasm-safe clock patch, once per storage major a translation runs in.
#
# Its metered translation loop calls `std::time::Instant::now()`, which is unimplemented on wasm32-unknown-unknown and
# traps. Each translation runs in the storage of the ledger it translates into — 3 for ledger-v9, 4 for ledger-v10 —
# so until a release carries the fix, both sources are fetched and patched here, and the root `Cargo.toml`'s
# `[patch.crates-io]` points at the results. Delete a block, its patch and its `[patch]` entry once a release has it.
#
# If a patch stops applying, its source has moved and the patch needs regenerating — a hard failure rather than a
# silently unpatched build. Both sources are checked before anything is extracted, because they are compiled into the
# WASM the package ships.
# ---------------------------------------------------------------------------
sha256_of() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | awk '{print $1}'; }

# Applies `$2` to the source just placed in `$1` and stamps it with `$3`, or fails naming the source.
patch_and_stamp() {
  local dir="$1" patch_file="$2" stamp_value="$3"
  patch -p1 -s -d "$dir" <"$patch_file" || {
    echo "error: $patch_file does not apply to $dir." >&2
    echo "       Its source has moved; regenerate the patch (see ../wasm/README.md) or drop it if the fix is released." >&2
    exit 1
  }
  echo "$stamp_value" >"$dir/.patched-version"
}

# The stamp covers the patch as well as the source: editing a patch without the source moving would otherwise keep
# building from the previously patched tree until `.vendor` was deleted by hand.
is_stamped() { [ "$(cat "$1/.patched-version" 2>/dev/null || true)" = "$2" ]; }

# midnight-storage 3, where the v8-to-v9 translation runs: the published crate, the release the ledger-v9 crates
# resolve to on crates.io, so the vendored copy differs from what they would otherwise build against by the patch alone.
# The archive is checked against the checksum the crates.io index records for that version. Moving to a new version
# means updating both, the checksum from the `cksum` field of that version's line in
# `curl -s https://index.crates.io/mi/dn/midnight-storage`.
storage3_version=3.1.0
storage3_sha256=4dc34b5e07c91b3a0fa6de295c76586a1264786e45802e3bf0e99814c4f07a7c
storage3_patch="$crate_dir/patches/midnight-storage-3-wasm-instant.patch"
storage3_dir="$vendor_dir/midnight-storage-3"
storage3_stamp="$storage3_version $storage3_sha256 $(sha256_of "$storage3_patch")"
if ! is_stamped "$storage3_dir" "$storage3_stamp"; then
  echo "vendoring midnight-storage $storage3_version from crates.io with the wasm clock patch"
  rm -rf "$storage3_dir"
  mkdir -p "$storage3_dir"
  archive="$vendor_dir/midnight-storage-$storage3_version.crate"
  curl -sSfL "https://static.crates.io/crates/midnight-storage/midnight-storage-${storage3_version}.crate" -o "$archive"
  have_sha256="$(sha256_of "$archive")"
  [ "$have_sha256" = "$storage3_sha256" ] || {
    echo "error: midnight-storage $storage3_version downloaded with sha256 $have_sha256, expected $storage3_sha256." >&2
    rm -f "$archive"
    exit 1
  }
  tar xzf "$archive" -C "$storage3_dir" --strip-components=1
  rm -f "$archive"
  patch_and_stamp "$storage3_dir" "$storage3_patch" "$storage3_stamp"
fi

# midnight-storage 4, where the v9-to-v10 translation runs: ledger-v10's release candidate, which is not on crates.io,
# so it comes from the midnight-ledger commit its `storage-4.0.0-rc.0` tag names — the source node 3.0.0-beta.1 builds.
# A commit id names its content, so fetching that exact commit is the check; only `storage/` is checked out. The patch
# also spells out the two fields the crate inherits from the ledger's workspace, since the copy is built outside it.
storage4_commit=c93146e687114f1e2e410b47b5f617f0d70088f3
storage4_patch="$crate_dir/patches/midnight-storage-4-wasm-instant.patch"
storage4_dir="$vendor_dir/midnight-storage-4"
storage4_stamp="$storage4_commit $(sha256_of "$storage4_patch")"
if ! is_stamped "$storage4_dir" "$storage4_stamp"; then
  echo "vendoring midnight-storage 4.0.0 from midnight-ledger@$storage4_commit with the wasm clock patch"
  rm -rf "$storage4_dir"
  checkout="$vendor_dir/midnight-ledger-checkout"
  rm -rf "$checkout"
  git init -q "$checkout"
  git -C "$checkout" remote add origin https://github.com/midnightntwrk/midnight-ledger
  git -C "$checkout" fetch -q --depth 1 --filter=blob:none origin "$storage4_commit"
  git -C "$checkout" sparse-checkout set --no-cone /storage/
  git -C "$checkout" checkout -q FETCH_HEAD
  [ "$(git -C "$checkout" rev-parse HEAD)" = "$storage4_commit" ] || {
    echo "error: fetched midnight-ledger at $(git -C "$checkout" rev-parse HEAD), expected $storage4_commit." >&2
    rm -rf "$checkout"
    exit 1
  }
  cp -R "$checkout/storage" "$storage4_dir"
  rm -rf "$checkout"
  patch_and_stamp "$storage4_dir" "$storage4_patch" "$storage4_stamp"
fi

# The stack protector pulls in OS code that does not exist on wasm — the same reason midnight-ledger's nix build
# disables it. Apple's clang additionally cannot target wasm32 at all, so the C dependencies (blst) need an LLVM that
# can; Linux distributions' clang already does.
export CFLAGS_wasm32_unknown_unknown="${CFLAGS_wasm32_unknown_unknown:--fno-stack-protector}"
if [ "$(uname -s)" = "Darwin" ] && [ -z "${CC_wasm32_unknown_unknown:-}" ]; then
  llvm_prefix="$(brew --prefix llvm 2>/dev/null || true)"
  [ -x "$llvm_prefix/bin/clang" ] || {
    echo "error: a wasm32-capable clang is required; Apple's has no wasm32 target. Try: brew install llvm" >&2
    exit 1
  }
  export CC_wasm32_unknown_unknown="$llvm_prefix/bin/clang"
  export AR_wasm32_unknown_unknown="$llvm_prefix/bin/llvm-ar"
fi

echo "building $crate_lib for wasm32-unknown-unknown"
# Run from the crate directory, not with --manifest-path: Cargo discovers `.cargo/config.toml` from the working
# directory, and the crate's config may carry local dependency overrides. `--locked` because several dependencies are
# git tags, which can move: the build compiles exactly the graph the committed Cargo.lock records, and a manifest the
# lock no longer satisfies fails here instead of resolving something nobody reviewed. Moving a pin: wasm/README.md.
(cd "$crate_dir" && cargo build --locked --target wasm32-unknown-unknown --profile wasm)

# Clear the generated files only. `$out_dir` also holds the hand-written `.d.ts` that the loader's static import types
# against, which is committed (see .gitignore) so `typecheck`, `lint` and `dist` need no Rust toolchain.
rm -f "$out_dir"/*.js "$out_dir"/*.wasm "$out_dir"/package.json
wasm-bindgen "$repo_root/target/wasm32-unknown-unknown/wasm/$crate_lib.wasm" \
  --out-dir "$out_dir" --target experimental-nodejs-module --weak-refs --reference-types --no-typescript

wasm-opt "$out_dir/${crate_lib}_bg.wasm" -Os --enable-reference-types -o "$out_dir/${crate_lib}_bg.wasm"

echo "built $out_dir ($(wc -c <"$out_dir/${crate_lib}_bg.wasm" | tr -d ' ') bytes of wasm)"
