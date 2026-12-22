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
/** Where an application in a browser can keep what a wallet's `save` gives. */

/** One value a key, each written whole or not at all. */
export interface WalletStore {
  /** False when the browser refused IndexedDB: the values are then gone with the page. */
  readonly isPersistent: boolean;
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  close(): void;
}

const TABLE = 'wallets';

const settled = <Value>(request: IDBRequest<Value>): Promise<Value> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB refused a request'));
  });

/** Resolves once the transaction is on disk as a whole; a request that succeeded inside it is not that yet. */
const written = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB wrote nothing'));
  });

const inMemory = (): WalletStore => {
  const values = new Map<string, Uint8Array>();
  return {
    isPersistent: false,
    get: (key) => Promise.resolve(values.get(key)?.slice()),
    put: (key, value) => Promise.resolve(void values.set(key, value.slice())),
    delete: (key) => Promise.resolve(void values.delete(key)),
    close: () => values.clear(),
  };
};

const inIndexedDb = (database: IDBDatabase): WalletStore => {
  const write = (work: (table: IDBObjectStore) => void): Promise<void> => {
    const transaction = database.transaction(TABLE, 'readwrite', { durability: 'strict' });
    const done = written(transaction);
    work(transaction.objectStore(TABLE));
    return done;
  };
  return {
    isPersistent: true,
    // Type cast required because: IndexedDB does not know what was stored; only `put` below writes this table.
    get: (key) =>
      settled(database.transaction(TABLE).objectStore(TABLE).get(key) as IDBRequest<Uint8Array | undefined>),
    put: (key, value) => write((table) => void table.put(value, key)),
    delete: (key) => write((table) => void table.delete(key)),
    close: () => database.close(),
  };
};

/**
 * Opens the store: IndexedDB, or memory where the browser refuses it (a private window, a full disk).
 *
 * @example
 *   ```typescript
 *   const store = await openWalletStore('my-wallet');
 *   await store.put(accountId, await umbra.save());
 *   ```;
 *
 * @param name The database's name.
 */
export const openWalletStore = async (name: string): Promise<WalletStore> => {
  try {
    const opening = indexedDB.open(name, 1);
    opening.onupgradeneeded = () => void opening.result.createObjectStore(TABLE);
    const database = await settled(opening);
    // Another tab that opens a later version must not wait for this one.
    database.onversionchange = () => database.close();
    return inIndexedDb(database);
  } catch {
    return inMemory();
  }
};
