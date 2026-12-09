// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createToolHandler, DEMO_TOOL_DATA, ToolEvent, ToolHandler, ToolResponse } from './tool-core';

/**
 * Lambda entry point of a demo tool (spec R-11). The settings are environment
 * values that `ToolApi` writes onto the tool's function: the tool's scope, the
 * audience, the tenant claim and the tool-ingress client id. `TOOL_NAME` picks
 * the synthetic data set. A function that is missing a value refuses every call.
 */

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`missing environment value ${name}`);
  return value;
}

let tool: ToolHandler | undefined;

export async function handler(event: ToolEvent): Promise<ToolResponse> {
  if (tool === undefined) {
    const name = required('TOOL_NAME');
    tool = createToolHandler({
      tool: name,
      scope: required('TOOL_SCOPE'),
      audience: required('TOOL_AUDIENCE'),
      expectedClientId: required('TOOL_EXPECTED_CLIENT_ID'),
      tenantClaim: required('TOOL_TENANT_CLAIM'),
      data: DEMO_TOOL_DATA[name] ?? {},
    });
  }
  return tool(event);
}
