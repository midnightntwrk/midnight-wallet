// This file is part of MIDNIGHT-WALLET-SDK.
// Copyright (C) Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
// http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
/**
 * Under this package a snapshot's position is a height, or a position the package counts; under the SDK's own sync it
 * is an indexer's index. A snapshot given to the wrong one would resume at a wrong place, so a wallet of this package
 * writes and takes none by itself: they go in the envelope, which names them.
 */
import { Data, Either } from 'effect';
import { firstValueFrom, map, type Observable } from 'rxjs';
import { setMethods, withPreparedWallets, withStatics } from './instances.js';

/** A wallet of this package was asked for a plain snapshot, or given one. */
export class PlainSnapshotError extends Data.TaggedError('UmbraDb.PlainSnapshot')<{ readonly message: string }> {}

interface SnapshotState {
  readonly serialize: () => string;
}

interface SnapshotWallet {
  readonly state: Observable<SnapshotState>;
  serializeState(): Promise<string>;
}

interface SnapshotWalletClass {
  restore(snapshot: string): SnapshotWallet;
  tryRestore(snapshot: string): Either.Either<SnapshotWallet, unknown>;
}

/** The package's own way to the snapshots its envelope holds. */
export interface OwnSnapshots<Wallet> {
  readonly restore: (snapshot: string) => Wallet;
  /** The snapshot of the wallet's newest state. */
  readonly serialize: (wallet: Wallet) => Promise<string>;
}

const refusal = (use: string): PlainSnapshotError =>
  new PlainSnapshotError({
    message: `a wallet synchronized from UmbraDB has no snapshot of its own part: ${use}`,
  });
const onSave = (): PlainSnapshotError => refusal('save the whole wallet, which gives one value for its three parts');
const onRestore = (): PlainSnapshotError => refusal('restore the whole wallet from the value its save gave');

/**
 * `walletClass`, whose `restore`, `tryRestore` and `serializeState`, and whose states' `serialize`, refuse and say what
 * to use instead; with the originals for the package itself.
 */
export const refusePlainSnapshots = <WalletClass extends SnapshotWalletClass & object>(
  walletClass: WalletClass,
): {
  readonly walletClass: WalletClass;
  readonly snapshots: OwnSnapshots<ReturnType<WalletClass['restore']>>;
} => {
  type Wallet = ReturnType<WalletClass['restore']>;
  const states = new WeakMap<SnapshotWallet, Observable<SnapshotState>>();
  const guarded = withPreparedWallets(walletClass, (wallet: SnapshotWallet) => {
    states.set(wallet, wallet.state);
    setMethods(wallet, {
      state: wallet.state.pipe(map(refusingToSerialize)),
      serializeState: () => Promise.reject(onSave()),
    });
  });
  const refused: Pick<SnapshotWalletClass, 'restore' | 'tryRestore'> = {
    restore: () => {
      throw onRestore();
    },
    tryRestore: () => Either.left(onRestore()),
  };
  return {
    // Type cast required because: TypeScript does not see that a class with these two methods takes them.
    walletClass: withStatics(guarded, refused as Partial<WalletClass>),
    snapshots: {
      // Type cast required because: the class's own `restore` gives its own wallet.
      restore: (snapshot) => guarded.restore(snapshot) as Wallet,
      serialize: async (wallet) => serializeOf(await firstValueFrom(states.get(wallet) ?? wallet.state)),
    },
  };
};

/** The state itself, with `serialize` refusing. Its class's own `serialize` stays where it was. */
const refusingToSerialize = <State extends SnapshotState>(state: State): State =>
  Object.defineProperty(state, 'serialize', {
    configurable: true,
    value: () => {
      throw onSave();
    },
  });

/** A state's own `serialize`, whether or not the state was given out before. */
const serializeOf = (state: SnapshotState): string => {
  // Type cast required because: a prototype is `unknown` to TypeScript; every state's class has the method.
  const { serialize } = Reflect.getPrototypeOf(state) as SnapshotState;
  return Reflect.apply(serialize, state, []);
};
