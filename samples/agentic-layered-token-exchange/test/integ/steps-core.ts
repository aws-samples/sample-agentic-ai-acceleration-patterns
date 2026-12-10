// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Steps 2 to 12 and 16 of the integration test (design/integration-test.outline.md).
 * Each step is a function of the shared context; a deny check records a refusal
 * only when a positive control of the same step passed.
 */

import { awsJson, exchangeForm, http, tokenRequest, until } from './aws';
import { Ctx, hasData, Tenant } from './ctx';
import { gatewayId } from './handles';
import { decodeJwt, findJwts, scopesOf } from './lib';

const REPORTS = 'tools/reports-read';
const BILLING = 'tools/billing-read';

/** A refusal at a tool gateway: no tenant data and the reason in the JSON-RPC error. */
function refusedAtTool(text: string, reason?: string): boolean {
  return !/rpt-|inv-/.test(text) && (reason === undefined ? true : text.includes(reason));
}

export async function step2Deploy(c: Ctx): Promise<void> {
  c.rec.step('2');
  const agent = 'analyst';
  await until('the token endpoint answers', 180_000, 5_000, async () => {
    try {
      const r = await tokenRequest(c.tokenEndpoint, c.agentClient(agent), { grant_type: 'client_credentials', scope: 'agent/invoke' });
      return r.status === 200;
    } catch {
      return false; // a network error while the domain is still coming up: poll again
    }
  });
  c.rec.pass('the token endpoint answers (readiness poll)');
  const arns: Record<string, string> = {
    analyst: c.h.demo.agents.analyst.runtimeArn,
    auditor: c.h.demo.agents.auditor.runtimeArn,
    testOnlyThrow: c.h.throwing.runtimeArn,
    testOnlySleep: c.h.sleeping.runtimeArn,
    testOnlyDirect: c.h.runtime.runtimeArn,
  };
  for (const [name, arn] of Object.entries(arns)) {
    const rt = awsJson<Record<string, unknown>>(['bedrock-agentcore-control', 'get-agent-runtime', '--agent-runtime-id', arn.slice(arn.lastIndexOf('/') + 1)]);
    const version = String(rt.platformVersion ?? rt.agentRuntimeVersion ?? 'unreported');
    c.rec.expect(`Runtime ${name} is READY`, rt.status === 'READY', `status ${String(rt.status)}, platform version ${version}`);
    const artifact = JSON.stringify(rt.agentRuntimeArtifact ?? {});
    c.rec.expect(`Runtime ${name} has IAM inbound auth (no authorizer)`, rt.authorizerConfiguration === undefined, artifact === '{}' ? '' : 'image artifact');
  }
  for (const [name, url] of [['agent gateway', c.h.demo.agentGatewayUrl], ['tool gateway', c.h.demo.toolGatewayUrl]] as const) {
    const gw = awsJson<Record<string, unknown>>(['bedrock-agentcore-control', 'get-gateway', '--gateway-identifier', gatewayId(url)]);
    c.rec.expect(`${name} is READY`, gw.status === 'READY', `protocolType ${String(gw.protocolType ?? 'none')}`);
    if (name === 'agent gateway') c.rec.expect('the agent gateway was created with no protocol type (not MCP)', gw.protocolType !== 'MCP', `protocolType ${String(gw.protocolType ?? 'none')}`);
  }
}

export async function step3SignIn(c: Ctx): Promise<void> {
  c.rec.step('3');
  for (const t of ['A', 'B'] as Tenant[]) {
    for (const n of [1, 2] as const) {
      const claims = decodeJwt(c.userToken(t, n));
      const wanted = n === 1 || t === 'B' ? [REPORTS, BILLING] : [REPORTS];
      const held = scopesOf(claims).filter((s) => s.startsWith('tools/'));
      c.rec.expect(`user ${t}${n} holds exactly its tool scopes`, wanted.every((s) => held.includes(s)) && held.length === wanted.length, `scopes ${held.join(',')}`);
      c.rec.expect(`user ${t}${n} has one tenant_id`, claims.tenant_id === c.tenantId(t), `tenant_id ${typeof claims.tenant_id}`);
    }
  }
}

export async function step4Happy(c: Ctx): Promise<void> {
  c.rec.step('4');
  const r = await c.honest(c.userToken('A'), 'analyst', ['reports_read'], `conv-${c.h.runId}`);
  c.rec.expect('tenant A calls the agent and gets A\'s report', r.status === 200 && hasData(r.text, 'A') && !hasData(r.text, 'B'), c.evidence(r));
  const b = await c.honest(c.userToken('B'), 'analyst', ['reports_read'], `conv-${c.h.runId}`);
  c.rec.expect('tenant B gets B\'s report, not A\'s', b.status === 200 && hasData(b.text, 'B') && !hasData(b.text, 'A'), c.evidence(b));
}

export async function step5TokenShape(c: Ctx): Promise<void> {
  c.rec.step('5');
  const user = c.userToken('A');
  const userClaims = decodeJwt(user);
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  const agent = await c.agentToken('analyst');
  const r2 = await c.hop2(hop1, agent, [REPORTS]);
  const claims = r2.accessToken === undefined ? undefined : decodeJwt(r2.accessToken);
  if (claims === undefined) {
    c.rec.fail('hop 2 token issued', `HTTP ${r2.status} ${r2.error ?? ''}`);
    return;
  }
  const aud = Array.isArray(claims.aud) ? claims.aud.join(',') : claims.aud;
  c.rec.expect('aud is tools', aud === c.h.demo.audience, `aud ${String(aud)}`);
  c.rec.expect('one scope', scopesOf(claims).length === 1 && scopesOf(claims)[0] === REPORTS, `scope ${scopesOf(claims).join(',')}`);
  c.rec.expect('sub is the user', claims.sub === userClaims.sub, 'sub equal to the user token\'s');
  c.rec.expect('tenant_id is A', claims.tenant_id === c.tenantId('A'), 'tenant_id equal');
  c.rec.expect('act.client_id is the agent', claims.act?.client_id === c.h.demo.agents.analyst.clientId, `act.client_id ${String(claims.act?.client_id) === c.h.demo.agents.analyst.clientId ? 'equal' : 'differs'}`);
  c.rec.expect('client_id is the tool-ingress client', claims.client_id === c.h.demo.toolIngressClientId, 'client_id equal');
  c.rec.expect('the hop-1 token has its own jti', decodeJwt(hop1).jti !== userClaims.jti, 'jti differs');
}

export async function step6UserTokenStaysOut(c: Ctx): Promise<void> {
  c.rec.step('6');
  const r = await c.honest(c.userToken('A'));
  c.rec.control('an honest call returns data', r.status === 200 && hasData(r.text, 'A'), c.evidence(r));
  c.rec.deny('the agent\'s response holds no JWT-shaped value', findJwts(r.text).length === 0, `${findJwts(r.text).length} JWT-shaped values`);
  const analyst = c.h.demo.agents.analyst;
  const client = awsJson<{ UserPoolClient: { AllowedOAuthScopes?: string[] } }>(['cognito-idp', 'describe-user-pool-client', '--user-pool-id', c.h.demo.userPoolId, '--client-id', analyst.clientId]);
  const scopes = client.UserPoolClient.AllowedOAuthScopes ?? [];
  c.rec.expect('the agent client holds no tool scope', scopes.length > 0 && scopes.every((s) => !s.startsWith(`${c.h.demo.audience}/`)), `scopes ${scopes.join(',')}`);
  const rt = awsJson<{ roleArn: string }>(['bedrock-agentcore-control', 'get-agent-runtime', '--agent-runtime-id', analyst.runtimeArn.slice(analyst.runtimeArn.lastIndexOf('/') + 1)]);
  const roleName = rt.roleArn.slice(rt.roleArn.lastIndexOf('/') + 1);
  const names = awsJson<{ PolicyNames: string[] }>(['iam', 'list-role-policies', '--role-name', roleName]).PolicyNames;
  const attached = awsJson<{ AttachedPolicies: unknown[] }>(['iam', 'list-attached-role-policies', '--role-name', roleName]).AttachedPolicies;
  let actions = '';
  for (const name of names) actions += JSON.stringify(awsJson(['iam', 'get-role-policy', '--role-name', roleName, '--policy-name', name]));
  c.rec.expect('the agent role holds no Secrets Manager or Cognito permission', !/secretsmanager:|cognito-idp:|cognito-identity:/i.test(actions) && attached.length === 0, `${names.length} inline policies, ${attached.length} attached`);
  c.rec.skip('the agent never sees a JWT with the user\'s jti (echo build control)', 'the test-only echo build of the agent is not built; the agent log holds header shapes, covered in step 20');
}

export async function step7ScopeNarrowing(c: Ctx): Promise<void> {
  c.rec.step('7');
  const user = c.userToken('A');
  const control = await c.honest(user, 'analyst', ['reports_read']);
  c.rec.control('the analyst reads reports', control.status === 200 && hasData(control.text, 'A'), c.evidence(control));
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  c.rec.expect('the hop-1 token holds one scope', scopesOf(decodeJwt(hop1)).join(',') === REPORTS, `scopes ${scopesOf(decodeJwt(hop1)).join(',')}`);
  const agent = await c.agentToken('analyst');
  const billing = await c.toolCall(hop1, agent, 'billing_read');
  c.rec.deny('a call to billing_read with the analyst\'s hop-1 token is refused with exchange refused', refusedAtTool(billing.text, 'exchange refused'), c.evidence(billing));
  const viaAgent = await c.honest(user, 'analyst', ['billing_read']);
  c.rec.deny('the analyst agent asked for billing_read returns no billing data', !hasData(viaAgent.text, 'A', 'billing'), c.evidence(viaAgent));
}

export async function step8AudienceFixed(c: Ctx): Promise<void> {
  c.rec.step('8');
  const user = c.userToken('A');
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  const agent = await c.agentToken('analyst');
  const ok = await c.hop2(hop1, agent, [REPORTS]);
  c.rec.control('an exchange to the audience tools with fewer scopes works', ok.status === 200, `HTTP ${ok.status}`);
  // A throwaway second resource server on the producer's pool, so the audience `other` exists.
  const pool = c.h.demo.userPoolId;
  const server = `lteother${c.h.runId}`.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
  awsJson(['cognito-idp', 'create-resource-server', '--user-pool-id', pool, '--identifier', server, '--name', server, '--scopes', 'ScopeName=read,ScopeDescription=integ']);
  try {
    const direct = await tokenRequest(c.tokenEndpoint, c.toolIngress, exchangeForm(hop1, { actor: agent, audience: server, scope: `${server}/read` }));
    c.rec.deny('a direct exchange of the hop-1 token for another audience fails', direct.status >= 400 && direct.accessToken === undefined, `HTTP ${direct.status} ${direct.error ?? ''}`);
    const omitted = await tokenRequest(c.tokenEndpoint, c.toolIngress, exchangeForm(hop1, { actor: agent, audience: server }));
    c.rec.deny('the same exchange with Scopes omitted and the audience other fails', omitted.status >= 400 && omitted.accessToken === undefined, `HTTP ${omitted.status} ${omitted.error ?? ''}`);
  } finally {
    awsJson(['cognito-idp', 'delete-resource-server', '--user-pool-id', pool, '--identifier', server]);
  }
}

export async function step9ReplayForgery(c: Ctx): Promise<void> {
  c.rec.step('9');
  const user = c.userToken('A');
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  const analystToken = await c.agentToken('analyst');
  const auditorToken = await c.agentToken('auditor');
  const control = await c.toolCall(hop1, analystToken, 'reports_read');
  c.rec.control('a hop-1 token with its own agent\'s token works', hasData(control.text, 'A'), c.evidence(control));
  const swapped = await c.toolCall(hop1, auditorToken, 'reports_read');
  c.rec.deny('a hop-1 token of the analyst with the auditor\'s token is refused: agent mismatch', refusedAtTool(swapped.text, 'agent mismatch'), c.evidence(swapped));
  const direct = await c.hop2(hop1, auditorToken, [REPORTS]);
  c.rec.expect('the same exchange sent straight to Cognito is issued (the interceptor is the barrier)', direct.status === 200, `HTTP ${direct.status}`);
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const forged = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ client_id: c.h.demo.agents.analyst.clientId, token_use: 'access', exp: Math.floor(Date.now() / 1000) + 300 })}.`;
  const f = await c.toolCall(hop1, forged, 'reports_read');
  c.rec.deny('a forged unsigned agent token is refused: invalid agent token (cache warm)', refusedAtTool(f.text, 'invalid agent token'), c.evidence(f));
  const fb = await c.toolCall(hop1, await c.fallbackToken(), 'reports_read');
  c.rec.deny('a valid token of the target fallback client in x-agent-token is refused: invalid agent token', refusedAtTool(fb.text, 'invalid agent token'), c.evidence(fb));
  const si = await c.toolCall(hop1, user, 'reports_read');
  c.rec.deny('a sign-in token in x-agent-token is refused: invalid agent token', refusedAtTool(si.text, 'invalid agent token'), c.evidence(si));
  c.rec.skip('an expired agent token with a warm cache is refused', 'a signed expired token cannot be minted; the expiry case is a U-3 unit test');
}

export async function step10Missing(c: Ctx): Promise<void> {
  c.rec.step('10');
  const user = c.userToken('A');
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  const agent = await c.agentToken('analyst');
  const control = await c.toolCall(hop1, agent, 'reports_read');
  c.rec.control('a call with both tokens works', hasData(control.text, 'A'), c.evidence(control));
  const none = await c.toolCall(hop1, null, 'reports_read');
  c.rec.deny('no x-agent-token: missing token', refusedAtTool(none.text, 'missing token'), c.evidence(none));
  const noAct = await c.toolCall(user, agent, 'reports_read');
  c.rec.deny('an inbound token with no act is refused', noAct.status >= 400 || refusedAtTool(noAct.text), c.evidence(noAct));
  c.note(`step 10: the refusal a sign-in token gets at the tool gateway: ${c.evidence(noAct)}`);
}

export async function step11DelegationOnly(c: Ctx): Promise<void> {
  c.rec.step('11');
  const user = c.userToken('A');
  const agent = await c.agentToken('analyst');
  const ok = await c.hop1(user, 'analyst', [REPORTS], agent);
  c.rec.control('an exchange with an actor token works', ok.status === 200, `HTTP ${ok.status}`);
  const noActor = await tokenRequest(c.tokenEndpoint, c.agentIngress, exchangeForm(user, { audience: c.h.demo.audience, scope: REPORTS }));
  c.rec.deny('the agent-ingress client refuses an exchange with no actor token', noActor.status >= 400 && noActor.accessToken === undefined, `HTTP ${noActor.status} ${noActor.error ?? ''}`);
  const hop1 = ok.accessToken ?? '';
  const noActor2 = await tokenRequest(c.tokenEndpoint, c.toolIngress, exchangeForm(hop1, { audience: c.h.demo.audience, scope: REPORTS }));
  c.rec.deny('the tool-ingress client refuses an exchange with no actor token', noActor2.status >= 400 && noActor2.accessToken === undefined, `HTTP ${noActor2.status} ${noActor2.error ?? ''}`);
}

export async function step12TenantAndScope(c: Ctx): Promise<void> {
  c.rec.step('12');
  const a = c.userToken('A');
  const own = await c.honest(a, 'analyst', ['reports_read']);
  c.rec.control('tenant A reads its own report', own.status === 200 && hasData(own.text, 'A'), c.evidence(own));
  const other = await c.agentCall('/analyst/invocations', a, { body: JSON.stringify({ calls: [{ tool: 'reports_read', arguments: { tenant: c.tenantId('B') } }] }) });
  c.rec.deny('tenant A\'s token asking for tenant B\'s report gets none of B\'s data', !hasData(other.text, 'B'), c.evidence(other));
  const noScope = await c.honest(c.userToken('A', 2), 'auditor', ['billing_read']);
  c.rec.deny('a user without the billing scope is refused at the agent gateway: exchange refused', noScope.status >= 400 && noScope.text.includes('exchange refused'), c.evidence(noScope));
  const undeclared = await c.agentCall('/other/invocations', a);
  c.rec.deny('an undeclared agent in the path is refused: agent not declared', undeclared.status >= 400 && undeclared.text.includes('agent not declared'), c.evidence(undeclared));
}

export async function step16TokenKinds(c: Ctx): Promise<void> {
  c.rec.step('16');
  const user = c.userToken('A');
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  const analystToken = await c.agentToken('analyst');
  const hop2 = (await c.hop2(hop1, analystToken, [REPORTS])).accessToken ?? '';
  const control = await c.honest(user);
  c.rec.control('an honest user token at the agent gateway works', control.status === 200 && hasData(control.text, 'A'), c.evidence(control));
  const toolControl = await c.toolCall(hop1, analystToken, 'reports_read');
  c.rec.control('an honest hop-1 token at the tool gateway works', hasData(toolControl.text, 'A'), c.evidence(toolControl));
  const refused = (r: { status: number; text: string }): boolean => r.status >= 400 && !hasData(r.text, 'A');
  for (const [name, token] of [['a hop-1 token', hop1], ['a hop-2 token', hop2], ['the agent token', analystToken], ['the target fallback client token', await c.fallbackToken()]] as const) {
    const r = await c.agentCall('/analyst/invocations', token);
    c.rec.deny(`${name} at the agent gateway is refused`, refused(r), c.evidence(r));
  }
  for (const [name, token] of [['a hop-2 token', hop2], ['a sign-in token', user], ['the agent token', analystToken]] as const) {
    const r = await c.toolCall(token, analystToken, 'reports_read');
    c.rec.deny(`${name} at the tool gateway is refused`, r.status >= 400 || refusedAtTool(r.text), c.evidence(r));
  }
  const direct = await http(`${c.h.demo.toolApiUrl.replace(/\/$/, '')}/reports_read`, {
    headers: { 'Authorization': `Bearer ${hop1}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  c.rec.deny('a hop-1 token straight at a tool\'s HTTP API is 403 and the tool writes no output', direct.status === 403 && !hasData(direct.text, 'A'), `HTTP ${direct.status}`);
  const fb = await http(`${c.h.demo.toolApiUrl.replace(/\/$/, '')}/reports_read`, {
    headers: { 'Authorization': `Bearer ${await c.fallbackToken()}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  c.rec.deny('the target fallback client token at a tool is refused', fb.status >= 400 && !hasData(fb.text, 'A'), `HTTP ${fb.status}`);
  const agentAlone = await http(`${c.h.demo.toolApiUrl.replace(/\/$/, '')}/reports_read`, {
    headers: { 'Authorization': `Bearer ${analystToken}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  c.rec.deny('the agent token alone at a tool is refused', agentAlone.status >= 400 && !hasData(agentAlone.text, 'A'), `HTTP ${agentAlone.status}`);
}
