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
 * SHA-256 of the two WebAssembly files under `vendor/universal-client`, compiled into the build: a loader checks the
 * bytes it read or fetched against these, never against a digest that came with them.
 */
export const wasmDigests = {
  'ipir-sp-client.wasm': '1d01ff7e4462e3d6feeef9040d848e7d16a9c58e2195034b83efe416eb102f39',
  'pss-kernel.wasm': 'b34f9b0003e1b1f96b8c46cdc6acaf5e98ff9a07ba1106bad2babdf79fbcfe36',
} as const;

/** The same for the constants the WebGPU scan is set up with. */
export const poseidonConstantsDigest = '6ba446f6f296d88cab177dac47fd2deeed22ed33da61cd7631d42c3a678b4d04';
