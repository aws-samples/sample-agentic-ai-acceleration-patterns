// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Token } from 'aws-cdk-lib';
import { AGENT_RESOURCE_SERVER } from './shared/types';
import { LayeredTokenExchangeProps } from './props';

/** Cognito allows 100 scopes in one resource server. */
const MAX_TOOLS = 100;
/** The agent and tool name patterns of the Smithy model (`AgentName`, `ToolName`). */
const AGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** A scope name inside a resource server: no slash, so `<audience>/<scope>` is unambiguous. */
const SCOPE_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const CLAIM_NAME = /^[A-Za-z_][A-Za-z0-9_:.-]{0,63}$/;
const AUDIENCE = /^[A-Za-z0-9._-]{1,100}$/;
const CLIENT_ID = /^[A-Za-z0-9]{1,128}$/;
/** A DNS host name, no scheme and no path. */
const HOST_NAME = /^(?=.{4,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

/** Thrown at synth. The message starts with the prop path so a reader sees which input is wrong. */
export class PropsValidationError extends Error {
  public constructor(
    /** The prop, for example `tools[1].scope`. */
    public readonly prop: string,
    reason: string,
  ) {
    super(`LayeredTokenExchange props.${prop}: ${reason}`);
    this.name = 'PropsValidationError';
  }
}

/**
 * Validates the props and throws a {@link PropsValidationError} naming the
 * first invalid one (standard §4.5). Values that are CDK tokens are skipped:
 * they have no value at synth.
 */
export function validateProps(props: LayeredTokenExchangeProps): void {
  const fail = (prop: string, reason: string): never => {
    throw new PropsValidationError(prop, reason);
  };

  // userPool
  const domain = props.userPool?.managedLoginDomain;
  if (props.userPool?.pool === undefined) {
    fail('userPool.pool', 'the consumed user pool is required');
  }
  if (typeof domain !== 'string' || domain.trim() === '') {
    fail('userPool.managedLoginDomain', 'the pool needs a managed login domain (version 2): the token exchange runs at its token endpoint');
  } else if (!Token.isUnresolved(domain) && !HOST_NAME.test(domain)) {
    fail('userPool.managedLoginDomain', `'${domain}' is not a host name: give the host only, without a scheme or a path`);
  }

  // signInClientIds
  if (!Array.isArray(props.signInClientIds) || props.signInClientIds.length === 0) {
    fail('signInClientIds', 'at least one sign-in client is required: the agent ingress accepts tokens from these clients only');
  }
  props.signInClientIds.forEach((id, i) => {
    if (!Token.isUnresolved(id) && !CLIENT_ID.test(id)) fail(`signInClientIds[${i}]`, 'not a Cognito app client id');
  });

  // tenantClaim, audience
  if (props.tenantClaim !== undefined && !CLAIM_NAME.test(props.tenantClaim)) {
    fail('tenantClaim', `'${props.tenantClaim}' is not a valid claim name`);
  }
  if (props.audience !== undefined) {
    if (!AUDIENCE.test(props.audience)) fail('audience', `'${props.audience}' is not a valid resource server identifier`);
    if (props.audience === AGENT_RESOURCE_SERVER) {
      fail('audience', `'${AGENT_RESOURCE_SERVER}' is the identifier of the agents' own resource server`);
    }
  }

  // tools
  if (!Array.isArray(props.tools) || props.tools.length === 0) {
    fail('tools', 'at least one tool is required');
  }
  if (props.tools.length > MAX_TOOLS) {
    fail('tools', `${props.tools.length} tools: a Cognito resource server holds at most ${MAX_TOOLS} scopes`);
  }
  const toolNames = new Map<string, number>();
  const scopes = new Map<string, string>();
  props.tools.forEach((tool, i) => {
    if (!TOOL_NAME.test(tool.name)) fail(`tools[${i}].name`, `'${tool.name}' is not a valid tool name`);
    if (toolNames.has(tool.name)) fail(`tools[${i}].name`, `'${tool.name}' is declared twice`);
    toolNames.set(tool.name, i);
    if (!SCOPE_NAME.test(tool.scope)) {
      fail(`tools[${i}].scope`, `'${tool.scope}' is not a valid scope name (letters, digits, '.', '_' and '-'; no '/')`);
    }
    const other = scopes.get(tool.scope);
    if (other !== undefined) {
      fail(`tools[${i}].scope`, `scope '${tool.scope}' is shared by tools '${other}' and '${tool.name}': a scope is the only thing that tells tools apart`);
    }
    scopes.set(tool.scope, tool.name);
    if (tool.target === undefined) fail(`tools[${i}].target`, 'the tool needs a target function');
  });

  // agents
  if (!Array.isArray(props.agents) || props.agents.length === 0) {
    fail('agents', 'at least one agent is required');
  }
  const agentNames = new Set<string>();
  props.agents.forEach((agent, i) => {
    if (!AGENT_NAME.test(agent.name)) {
      fail(`agents[${i}].name`, `'${agent.name}' is not a valid agent name (lower-case letters, digits and '-', at most 32)`);
    }
    if (agentNames.has(agent.name)) fail(`agents[${i}].name`, `'${agent.name}' is declared twice`);
    agentNames.add(agent.name);
    if (agent.tools.length === 0) fail(`agents[${i}].tools`, `agent '${agent.name}' names no tool: its hop-1 token would hold no scope`);
    agent.tools.forEach((name, j) => {
      if (!toolNames.has(name)) fail(`agents[${i}].tools[${j}]`, `agent '${agent.name}' names tool '${name}', which is not declared in tools`);
    });
  });

  // accessTokenValidity
  if (props.accessTokenValidity !== undefined && !props.accessTokenValidity.isUnresolved()) {
    const ms = props.accessTokenValidity.toMilliseconds();
    if (ms < 5 * 60_000 || ms > 60 * 60_000 || ms % 60_000 !== 0) {
      fail('accessTokenValidity', 'must be a whole number of minutes from 5 minutes to 1 hour');
    }
  }

  // tokenCacheCutoffSeconds: below the validity (default 5 minutes)
  if (props.tokenCacheCutoffSeconds !== undefined) {
    const validitySeconds = props.accessTokenValidity?.isUnresolved() ? undefined : (props.accessTokenValidity?.toSeconds() ?? 300);
    const cutoff = props.tokenCacheCutoffSeconds;
    if (!Number.isInteger(cutoff) || cutoff < 0) {
      fail('tokenCacheCutoffSeconds', 'must be a whole number of seconds, 0 or more');
    }
    if (validitySeconds !== undefined && cutoff >= validitySeconds) {
      fail('tokenCacheCutoffSeconds', `${cutoff} s is not below accessTokenValidity (${validitySeconds} s): no token would ever be cached`);
    }
  }

  // ingressThrottle
  if (props.ingressThrottle !== undefined) {
    const { rate, burst } = props.ingressThrottle;
    if (!Number.isFinite(rate) || rate <= 0) fail('ingressThrottle.rate', 'must be a positive number of requests per second');
    if (!Number.isInteger(burst) || burst < 1) fail('ingressThrottle.burst', 'must be a whole number of requests, 1 or more');
  }
}
