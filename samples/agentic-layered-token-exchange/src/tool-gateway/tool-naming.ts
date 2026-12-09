// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * How a declared tool name becomes a gateway target and an MCP tool name.
 *
 * A target name is letters, digits and single hyphens (the AgentCore reference,
 * the same rule as the agent gateway's, open-questions Q-10). A tool name may
 * hold underscores and dots (`ToolDeclaration.name`), so the target is the tool
 * name with every other run of characters turned into one hyphen.
 *
 * The gateway lists a target's tool as `<target name>___<operation id>`
 * (three underscores, from the AgentCore documentation; no deploy has shown
 * it). `ToolDeclaration.name` is "the name as the gateway lists it", so a name
 * that already holds `___` is taken as that listed name: the part before it is
 * the target, the part after it the operation id. A bare name is accepted as it
 * is and also as the name the gateway will list.
 */

/** Separator the gateway puts between a target name and a tool name. */
export const TARGET_PREFIX_SEPARATOR = '___';

const TARGET_NAME = /^[0-9A-Za-z]+(-[0-9A-Za-z]+)*$/;
const MAX_TARGET_NAME = 100;

export interface ToolNaming {
  /** The gateway target's name. */
  readonly targetName: string;
  /** The OpenAPI operation id: the tool's name inside the target. */
  readonly operation: string;
  /** Every name the interceptor accepts for this tool. */
  readonly listedNames: readonly string[];
}

export function toolNaming(declared: string): ToolNaming {
  const split = declared.indexOf(TARGET_PREFIX_SEPARATOR);
  if (split > 0) {
    const targetName = declared.slice(0, split);
    const operation = declared.slice(split + TARGET_PREFIX_SEPARATOR.length);
    if (!TARGET_NAME.test(targetName) || targetName.length > MAX_TARGET_NAME || operation === '') {
      throw new Error(`Tool name '${declared}': the part before '${TARGET_PREFIX_SEPARATOR}' must be a gateway target name (letters, digits, single hyphens)`);
    }
    return { targetName, operation, listedNames: [declared] };
  }
  const targetName = declared.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-|-$/g, '');
  if (!TARGET_NAME.test(targetName) || targetName.length > MAX_TARGET_NAME) {
    throw new Error(`Tool name '${declared}' cannot be turned into a gateway target name`);
  }
  return { targetName, operation: declared, listedNames: [declared, `${targetName}${TARGET_PREFIX_SEPARATOR}${declared}`] };
}
