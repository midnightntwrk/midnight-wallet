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
 * The SDK's factories return a class whose static methods build every wallet with the class they were written in, so a
 * subclass changes no wallet. This changes the wallets instead, as each is started or restored.
 */
import { Either } from 'effect';

/** The static methods of a wallet class that give a wallet. */
const GIVES_A_WALLET = /^(start|restore$|tryRestore$)/;

/**
 * `walletClass`, with `prepare` run on every wallet its static methods start or restore, before the caller has it.
 *
 * @param prepare Changes the wallet it is given.
 * @returns The class in every other respect: the same wallets, statics and `instanceof`.
 */
export const withPreparedWallets = <WalletClass extends object, Wallet extends object>(
  walletClass: WalletClass,
  prepare: (wallet: Wallet) => void,
): WalletClass => {
  const prepared = (given: unknown): unknown => {
    if (given instanceof Promise) return given.then(prepared);
    if (Either.isEither(given)) return Either.map(given, prepared);
    // Type cast required because: a static method of an SDK class that starts or restores gives that class's wallet,
    // which TypeScript cannot say of a method found by its name.
    prepare(given as Wallet);
    return given;
  };
  return new Proxy(walletClass, {
    get: (target, name): unknown => {
      const member: unknown = Reflect.get(target, name, target);
      if (typeof member !== 'function' || name === 'prototype') return member;
      const call = (...args: readonly unknown[]): unknown => Reflect.apply(member, target, args);
      return typeof name === 'string' && GIVES_A_WALLET.test(name)
        ? (...args: readonly unknown[]): unknown => prepared(call(...args))
        : call;
    },
  });
};

/** `walletClass` with `statics` in the place of its own. */
export const withStatics = <WalletClass extends object>(
  walletClass: WalletClass,
  statics: Partial<WalletClass>,
): WalletClass =>
  new Proxy(walletClass, {
    get: (target, name): unknown =>
      Object.hasOwn(statics, name) ? Reflect.get(statics, name) : Reflect.get(target, name),
  });

/** Puts `methods` on one wallet, over those its class gives it. */
export const setMethods = <Wallet extends object>(wallet: Wallet, methods: Partial<Wallet>): void =>
  void Object.assign(wallet, methods);
