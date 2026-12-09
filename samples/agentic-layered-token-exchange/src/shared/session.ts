// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHash } from 'node:crypto';
import { CONVERSATION_ID_PATTERN, DEFAULT_CONVERSATION_ID } from './types';

/**
 * The session id and user id derivations of spec R-16, as pure functions that
 * the agent interceptor and the integration test share.
 *
 * Every field that goes into a hash is length-prefixed: written as the length
 * of its UTF-8 encoding in bytes, in decimal, then a colon, then the value, and
 * the fields are concatenated. No value, whatever characters it holds, can shift
 * a field boundary, so no two different field lists give the same input.
 */

/** One length-prefixed field: `<byte length>:<value>`. */
function field(value: string): string {
  return `${Buffer.byteLength(value, 'utf8')}:${value}`;
}

/** Lower-case hex SHA-256 (64 characters) of the length-prefixed fields, in order. */
function digest(fields: readonly string[]): string {
  return createHash('sha256').update(fields.map(field).join(''), 'utf8').digest('hex');
}

/**
 * The Runtime session id: the digest of `tenant`, `sub`, the agent's client id
 * and the conversation id, in that order. The conversation id is last, so the
 * three leading fields keep their meaning. Call it with verified values only.
 */
export function deriveSessionId(tenant: string, sub: string, agentClientId: string, conversationId: string): string {
  return digest([tenant, sub, agentClientId, conversationId]);
}

/**
 * The Runtime user id: the digest of `tenant` and `sub`. It has a fixed length
 * and character set and carries no tenant or user value into platform logs.
 */
export function deriveUserId(tenant: string, sub: string): string {
  return digest([tenant, sub]);
}

/**
 * Reads the client's `X-Conversation-Id` (spec R-16). `null` (no header)
 * gives `default`. A value that matches `^[A-Za-z0-9_-]{1,64}$` is returned
 * as is. Anything else returns `undefined`: an empty or over-long value, a
 * character outside the set, or a repeated header (two or more values). The
 * caller answers `invalid conversation id` (400).
 *
 * The parameter is `null` for "header not sent", so that `undefined` is free
 * to mean refused in the return type.
 */
export function readConversationId(header: string | readonly string[] | null): string | undefined {
  if (header === null) return DEFAULT_CONVERSATION_ID;
  const value = typeof header === 'string' ? header : header.length === 1 ? header[0] : undefined; // two or more values: repeated
  return value !== undefined && CONVERSATION_ID_PATTERN.test(value) ? value : undefined;
}
