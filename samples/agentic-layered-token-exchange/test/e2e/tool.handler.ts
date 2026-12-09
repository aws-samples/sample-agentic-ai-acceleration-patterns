// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Test-only tool handler of the live end-to-end run. The sample's demo data is
// keyed by the tenant ids `A` and `B`, but the producer generates tenant ids, so
// this entry point maps the two real tenant ids (E2E_TENANT_A, E2E_TENANT_B) to
// the same synthetic records. Every check is the sample's own createToolHandler.

import { createToolHandler, DEMO_TOOL_DATA, ToolEvent, ToolHandler, ToolResponse } from '../../src/tool-gateway/tool-core';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`missing environment value ${name}`);
  return value;
}

let tool: ToolHandler | undefined;

export async function handler(event: ToolEvent): Promise<ToolResponse> {
  if (tool === undefined) {
    const name = required('TOOL_NAME');
    const source = DEMO_TOOL_DATA[name] ?? {};
    tool = createToolHandler({
      tool: name,
      scope: required('TOOL_SCOPE'),
      audience: required('TOOL_AUDIENCE'),
      expectedClientId: required('TOOL_EXPECTED_CLIENT_ID'),
      tenantClaim: required('TOOL_TENANT_CLAIM'),
      data: { [required('E2E_TENANT_A')]: source.A, [required('E2E_TENANT_B')]: source.B },
    });
  }
  return tool(event);
}
