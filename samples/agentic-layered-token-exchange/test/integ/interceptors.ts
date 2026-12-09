// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Code of the test-only interceptors of integration step 17. None of them is
 * the sample's own, and none is used by a deployment: only the integration app
 * creates them.
 */

/**
 * A call that carries the header `x-integ-control` gets a working forward (the
 * same request, rewritten as the sample's own interceptor would write it: only
 * `content-type`, `accept`, a session id of 33 characters or more and a user
 * id), so the run can show, on the very gateway under test, that a call which
 * does reach the Runtime is recorded in its log. Every other call hits the failure.
 */
const AGENT_CONTROL_FORWARD = `
function isControl(event) {
  const headers = event.http.gatewayRequest.headers || {};
  return Object.keys(headers).some((name) => name.toLowerCase() === 'x-integ-control');
}
function forward(event) {
  const incoming = event.http.gatewayRequest.headers || {};
  const headers = {};
  for (const name of Object.keys(incoming)) {
    const lower = name.toLowerCase();
    if (lower === 'content-type' || lower === 'accept') headers[lower] = incoming[name];
  }
  headers['X-Amzn-Bedrock-AgentCore-Runtime-Session-Id'] = 'integ-control-session-0000000000000000000';
  headers['X-Amzn-Bedrock-AgentCore-Runtime-User-Id'] = 'integ-control-user';
  return {
    interceptorOutputVersion: '1.0',
    http: { transformedGatewayRequest: { headers, body: event.http.gatewayRequest.body } },
  };
}
`;

/** Throws on every call without the control header. */
export const AGENT_THROW_INTERCEPTOR = `${AGENT_CONTROL_FORWARD}
exports.handler = async (event) => {
  if (isControl(event)) return forward(event);
  throw new Error('integ: the interceptor throws');
};
`;

/** Sleeps well past the function's timeout of 3 seconds on every call without the control header. */
export const AGENT_SLEEP_INTERCEPTOR = `${AGENT_CONTROL_FORWARD}
exports.handler = async (event) => {
  if (isControl(event)) return forward(event);
  await new Promise((resolve) => setTimeout(resolve, 20000));
  return forward(event);
};
`;

/**
 * The test-only tool interceptor: the environment value MODE picks `forward`
 * (the request goes on unchanged, so the target sees the gateway's own
 * fallback credential and refuses it: the control that shows the gateway calls
 * the target when its interceptor answers), `throw` or `sleep`. The run sets
 * MODE through the function configuration, so one gateway shows all three.
 */
export const TOOL_MODE_INTERCEPTOR = `
exports.handler = async (event) => {
  const mode = process.env.MODE || 'forward';
  if (mode === 'throw') throw new Error('integ: the tool interceptor throws');
  if (mode === 'sleep') await new Promise((resolve) => setTimeout(resolve, 20000));
  return { interceptorOutputVersion: '1.0', mcp: { transformedGatewayRequest: { body: event.mcp.gatewayRequest.body } } };
};
`;
