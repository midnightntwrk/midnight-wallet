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
 * The messages the in-process prover and its proof workers exchange. They are kept apart from the prover, which starts
 * the workers: a worker that imported it would lead back to itself, and bundlers refuse such a worker.
 */
import { Schema } from 'effect';

export const CheckOperationSchema = Schema.Struct({
  op: Schema.Literal('check'),
  args: Schema.Tuple(Schema.Uint8Array),
});
export type CheckOperationSchema = Schema.Schema.Type<typeof CheckOperationSchema>;

export const ProveOperationSchema = Schema.Struct({
  op: Schema.Literal('prove'),
  args: Schema.Tuple(Schema.Uint8Array, Schema.Union(Schema.BigIntFromSelf, Schema.Undefined)),
});
export type ProveOperationSchema = Schema.Schema.Type<typeof ProveOperationSchema>;

export const LookupKeyRequestSchema = Schema.Struct({
  op: Schema.Literal('lookupKey'),
  keyLocation: Schema.String,
});

export const GetParamsRequestSchema = Schema.Struct({
  op: Schema.Literal('getParams'),
  k: Schema.Number,
});

/** What a worker sends once it is listening; a request sent any earlier could be lost. */
export const WorkerReadySchema = Schema.Struct({
  op: Schema.Literal('ready'),
});

export const ResponseFromWorkerSchema = Schema.Struct({
  op: Schema.Literal('result'),
  value: Schema.Union(Schema.Uint8Array, Schema.Array(Schema.Union(Schema.BigIntFromSelf, Schema.Undefined))),
});

/** What a worker sends when it cannot complete a request; a browser does not report a rejected promise to the page. */
export const WorkerFailureSchema = Schema.Struct({
  op: Schema.Literal('failure'),
  message: Schema.String,
});

const ProvingKeyMaterialSchema = Schema.Struct({
  proverKey: Schema.Uint8Array,
  verifierKey: Schema.Uint8Array,
  ir: Schema.Uint8Array,
});

export const LookupKeyOperationResultSchema = Schema.Struct({
  op: Schema.Literal('lookupKey'),
  keyLocation: Schema.String,
  result: Schema.optional(ProvingKeyMaterialSchema),
});

export const GetParamsOperationResultSchema = Schema.Struct({
  op: Schema.Literal('getParams'),
  k: Schema.Number,
  result: Schema.Uint8Array,
});
