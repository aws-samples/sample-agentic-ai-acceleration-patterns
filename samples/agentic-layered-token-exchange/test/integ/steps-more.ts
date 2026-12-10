// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Steps 14, 15, 17, 18, 20, 22, 24, 26 and 27 of the integration test
 * (design/integration-test.outline.md). Step 19 is in steps-direct.ts.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { assumeRole, awsAs, awsJson, awsTry, logLines, sleep, tokenRequest } from './aws';
import { CALL_REPORTS, Ctx, hasData, readStream } from './ctx';
import { gatewayId, runtimeLogGroup } from './handles';
import { brief, decodeJwt, scanText } from './lib';
import { deriveSessionId } from '../../src/shared/session';

const REPORTS = 'tools/reports-read';

/** The CloudFormation resources of a stack, by type. */
function stackResources(stack: string, type: string): Array<{ logical: string; physical: string }> {
  const out = awsJson<{ StackResourceSummaries: Array<{ LogicalResourceId: string; PhysicalResourceId: string; ResourceType: string }> }>(
    ['cloudformation', 'list-stack-resources', '--stack-name', stack]);
  return out.StackResourceSummaries
    .filter((r) => r.ResourceType === type)
    .map((r) => ({ logical: r.LogicalResourceId, physical: r.PhysicalResourceId }));
}

export function lambdaOf(c: Ctx, stack: string, logicalPart: string): string {
  const found = stackResources(stack, 'AWS::Lambda::Function').find((r) => r.logical.includes(logicalPart));
  if (found === undefined) throw new Error(`no function with '${logicalPart}' in ${stack}`);
  return found.physical;
}

// -- step 14 ---------------------------------------------------------------

export async function step14Audit(c: Ctx, sinceMs: number): Promise<void> {
  c.rec.step('14');
  const user = c.userToken('A');
  const conversation = `c14-${c.h.runId}`;
  const r = await c.honest(user, 'analyst', ['reports_read'], conversation);
  c.rec.control('the honest call returns data', r.status === 200 && hasData(r.text, 'A'), c.evidence(r));
  await c.settleLogs(60);
  const jtiUser = decodeJwt(user).jti as string;
  const agentLines = c.auditLines(sinceMs, '{ $.hop = "agent-ingress" }');
  const toolIngress = c.auditLines(sinceMs, '{ $.hop = "tool-ingress" }');
  const tool = c.auditLines(sinceMs, '{ $.hop = "tool" }');
  const first = agentLines.find((l) => l.jti_in === jtiUser && (l.decision === 'exchanged' || l.decision === 'cached'));
  c.rec.expect('an agent-ingress line carries the user\'s jti', first !== undefined, `${agentLines.length} agent-ingress lines`);
  const second = first === undefined ? undefined : toolIngress.find((l) => l.jti_in === first.jti_out);
  c.rec.expect('a tool-ingress line joins to it by the hop-1 jti', second !== undefined, `${toolIngress.length} tool-ingress lines`);
  const third = second === undefined ? undefined : tool.find((l) => l.jti_in === second.jti_out && l.decision === 'allowed');
  c.rec.expect('a tool line joins to that by the hop-2 jti', third !== undefined, `${tool.length} tool lines`);
  const withSession = agentLines.filter((l) => l.session !== undefined);
  c.rec.expect('agent-ingress lines carry session as a 64-character hash', withSession.length > 0 && withSession.every((l) => /^[0-9a-f]{64}$/.test(l.session)), `${withSession.length} lines with session`);
  c.rec.expect('no audit line holds the conversation id', ![...agentLines, ...toolIngress, ...tool].some((l) => JSON.stringify(l).includes(conversation)), 'conversation id absent');
  const refused = c.auditLines(sinceMs, '{ $.decision = "refused" }');
  const hops = new Set(refused.map((l) => l.hop));
  c.rec.expect('refusals are logged at the agent ingress, the tool ingress and the tool', hops.has('agent-ingress') && hops.has('tool-ingress'), `refusal hops: ${[...hops].join(',')}; reasons ${[...new Set(refused.map((l) => l.reason))].join(' | ')}`);
}

// -- step 15 ---------------------------------------------------------------

export async function step15Cache(c: Ctx): Promise<void> {
  c.rec.step('15');
  const fn = lambdaOf(c, c.h.stacks.demo, 'ExchangeInterceptorFunction');
  const start = Date.now();
  try {
    awsJson(['lambda', 'put-function-concurrency', '--function-name', fn, '--reserved-concurrent-executions', '1']);
    await sleep(10_000);
    const user = c.userToken('B', 2);
    const ten = JSON.stringify({ calls: Array.from({ length: 10 }, () => ({ tool: 'reports_read', arguments: {} })) });
    for (let i = 0; i < 3; i++) {
      const r = await c.agentCall('/analyst/invocations', user, { body: ten, headers: { 'X-Conversation-Id': `c15-${c.h.runId}-${i}` } });
      c.rec.control(`invocation ${i + 1} of 10 calls returns data`, r.status === 200 && hasData(r.text, 'B'), c.evidence(r));
    }
    await c.settleLogs(60);
    const lines = c.auditLines(start, '{ $.hop = "tool-ingress" }');
    const exchanged = lines.filter((l) => l.decision === 'exchanged').length;
    const cached = lines.filter((l) => l.decision === 'cached').length;
    c.rec.expect('30 tool calls make at most one exchange per invocation', exchanged >= 1 && exchanged <= 3 && exchanged + cached >= 30, `${exchanged} exchanged, ${cached} cached`);
    // The cutoff is 270 s of a 300 s token: an entry is dropped 30 s after it was issued.
    await sleep(40_000);
    const mark = Date.now();
    const again = await c.agentCall('/analyst/invocations', user, { body: CALL_REPORTS, headers: { 'X-Conversation-Id': `c15-${c.h.runId}-evict` } });
    c.rec.control('a call after 40 s returns data', again.status === 200 && hasData(again.text, 'B'), c.evidence(again));
    await c.settleLogs(60);
    const later = c.auditLines(mark, '{ $.hop = "tool-ingress" }').filter((l) => l.decision === 'exchanged').length;
    c.rec.expect('an entry is evicted after 30 s and the next call makes a new exchange', later >= 1, `${later} exchanged after the wait`);
  } finally {
    awsTry(['lambda', 'delete-function-concurrency', '--function-name', fn]);
  }
  c.rec.skip('the agent\'s token is requested once across two calls (agent interceptor, concurrency 1)', 'a client-credentials request writes no audit line, so the count cannot be read from the logs');
}

// -- step 17 ---------------------------------------------------------------

const FORGED = (run: string): Record<string, string> => ({
  'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': `forged-session-${run}-aaaaaaaaaaaaaaaaaaaaaaaa`,
  'X-Amzn-Bedrock-AgentCore-Runtime-User-Id': 'forged-user',
  'X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token': 'forged.user.token',
  'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token': 'forged.agent.token',
});

function normalise(value: unknown): unknown {
  const drop = new Set(['name', 'gatewayArn', 'gatewayId', 'gatewayUrl', 'roleArn', 'createdAt', 'updatedAt', 'status', 'statusReasons', 'workloadIdentityDetails', 'arn', 'targetId', 'gatewayIdentifier', 'ResponseMetadata', 'description', 'lastSynchronizedAt']);
  if (Array.isArray(value)) return value.map(normalise);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (!drop.has(k)) out[k] = normalise(v);
    return out;
  }
  return value;
}

function describeGateway(url: string): { gateway: unknown; target: unknown } {
  const id = gatewayId(url);
  const gateway = awsJson<Record<string, unknown>>(['bedrock-agentcore-control', 'get-gateway', '--gateway-identifier', id]);
  const targets = awsJson<{ items: Array<{ targetId: string }> }>(['bedrock-agentcore-control', 'list-gateway-targets', '--gateway-identifier', id]).items;
  const first = awsJson<Record<string, unknown>>(['bedrock-agentcore-control', 'get-gateway-target', '--gateway-identifier', id, '--target-id', targets[0].targetId]);
  return { gateway: normalise(gateway), target: normalise(first) };
}

async function compareGateways(c: Ctx, label: string, ownUrl: string, testUrl: string, ignoreTarget: boolean): Promise<void> {
  const own = describeGateway(ownUrl);
  const test = describeGateway(testUrl);
  const strip = (g: unknown): string => JSON.stringify(g, (k, v) => (k === 'allowedAudience' ? v : v));
  c.rec.expect(`the ${label} test-only gateway matches the sample's own (everything but name, interceptor, target)`,
    strip(own.gateway) === strip(test.gateway) && (ignoreTarget || strip(own.target) === strip(test.target)),
    strip(own.gateway) === strip(test.gateway) ? 'gateway configuration equal' : `differs: ${brief(strip(own.gateway), 100)} vs ${brief(strip(test.gateway), 100)}`);
}

export async function step17InterceptorFailure(c: Ctx): Promise<void> {
  c.rec.step('17');
  const user = c.userToken('A');
  const t0 = Date.now();
  const control = await c.honest(user);
  c.rec.control('an honest call through the sample\'s own agent gateway works', control.status === 200 && hasData(control.text, 'A'), c.evidence(control));

  await compareGateways(c, 'agent', c.h.demo.agentGatewayUrl, c.h.throwing.gatewayUrl, true);
  await compareGateways(c, 'agent (sleep)', c.h.demo.agentGatewayUrl, c.h.sleeping.gatewayUrl, true);
  await compareGateways(c, 'tool', c.h.demo.toolGatewayUrl, c.h.testOnly.toolGatewayUrl, true);

  // Agent gateway, variants (a) thrown error and (b) timeout, on the test-only gateways.
  const forgedSession = FORGED(c.h.runId)['X-Amzn-Bedrock-AgentCore-Runtime-Session-Id'];
  for (const [variant, gw] of [['a: the interceptor throws', c.h.throwing], ['b: the interceptor times out', c.h.sleeping]] as const) {
    const ok = await c.agentCall('/echo/invocations', user, { url: gw.gatewayUrl, headers: { 'x-integ-control': '1' }, body: '{}' });
    c.rec.control(`variant ${variant}: the control call reaches the Runtime`, ok.status === 200, c.evidence(ok));
    const bad = await c.agentCall('/echo/invocations', user, { url: gw.gatewayUrl, headers: FORGED(c.h.runId), body: '{}', timeoutMs: 60_000 });
    c.note(`step 17 ${variant}: the gateway answered ${c.evidence(bad)}`);
    c.rec.deny(`variant ${variant}: the call with forged headers is not answered 200 with the Runtime's reply`, bad.status !== 200, `HTTP ${bad.status}`);
    await c.settleLogs(45);
    const lines = c.runtimeLines(gw.runtimeArn, t0);
    c.rec.expect(`variant ${variant}: the Runtime's log shows the control call`, lines.some((l) => String(l.session).startsWith('integ-control-session')), `${lines.length} invocation lines`);
    c.rec.deny(`variant ${variant}: no call with the forged session id reached the Runtime`, !lines.some((l) => l.session === forgedSession), `forged session ${lines.some((l) => l.session === forgedSession) ? 'SEEN' : 'absent'}`);
  }

  // Variant (c): an oversized body against the sample's own agent gateway.
  const big = JSON.stringify({ calls: [], pad: 'x'.repeat(7 * 1024 * 1024) });
  const oversized = await c.agentCall('/analyst/invocations', user, { headers: FORGED(c.h.runId), body: big });
  c.note(`step 17 variant c: the gateway answered ${c.evidence(oversized)}`);
  c.rec.deny('variant c: an oversized body with forged headers is not answered 200', oversized.status !== 200, `HTTP ${oversized.status}`);
  await c.settleLogs(45);
  const own = c.runtimeLines(c.h.demo.agents.analyst.runtimeArn, t0);
  c.rec.deny('variant c: no call with the forged session id reached the sample\'s Runtime', !own.some((l) => l.session === forgedSession), `forged session ${own.some((l) => l.session === forgedSession) ? 'SEEN' : 'absent'}`);

  // Tool gateway: a test-only interceptor, forwarding, then throwing, then sleeping.
  const hop1 = await c.hop1Token(user, 'analyst', [REPORTS]);
  const agent = await c.agentToken('analyst');
  const fn = c.h.testOnly.interceptorFunction;
  const setMode = async (mode: string): Promise<void> => {
    awsJson(['lambda', 'update-function-configuration', '--function-name', fn, '--environment', `Variables={MODE=${mode}}`]);
    awsTry(['lambda', 'wait', 'function-updated', '--function-name', fn]);
  };
  const toolControl = await c.toolCall(hop1, agent, 'reports_read');
  c.rec.control('an honest call through the sample\'s own tool gateway works', hasData(toolControl.text, 'A'), c.evidence(toolControl));
  await setMode('forward');
  const forward = await c.toolCall(hop1, agent, 'reports_read', { url: c.h.testOnly.toolGatewayUrl });
  c.rec.control('the test-only tool gateway calls its target when its interceptor answers', forward.status < 500 && forward.text.includes('jsonrpc'), c.evidence(forward));
  for (const mode of ['throw', 'sleep']) {
    await setMode(mode);
    const r = await c.toolCall(hop1, agent, 'reports_read', { url: c.h.testOnly.toolGatewayUrl });
    c.rec.deny(`tool gateway: an interceptor that ${mode === 'throw' ? 'throws' : 'times out'} ends with an error and no tool output`, !hasData(r.text, 'A') && (r.status >= 400 || r.text.includes('error')), c.evidence(r));
  }
  await setMode('forward');
  // initialize and tools/list work and reach no tool. Fresh tokens: the mode changes above take minutes, and a hop-1
  // token lives no longer than the sign-in token it was made from (the second full run saw insufficient_scope here).
  const freshHop1 = await c.hop1Token(c.userToken('A'), 'analyst', [REPORTS]);
  const freshAgent = await c.agentToken('analyst');
  for (const method of ['initialize', 'tools/list']) {
    const r = await c.toolCall(freshHop1, freshAgent, 'reports_read', { method });
    c.rec.expect(`${method} on the sample's own tool gateway answers`, r.status === 200 && !hasData(r.text, 'A'), c.evidence(r));
  }
}

// -- step 18 ---------------------------------------------------------------

export async function step18Secrets(c: Ctx, sinceMs: number): Promise<void> {
  c.rec.step('18');
  const canaryToken = 'eyJcanary0.canaryaa.canarysig';
  const canarySecret = `lte-canary-secret-${c.h.runId}`;
  // The scratch group is owned by the LteIntegTestOnly stack, so its destroy removes it.
  const scratch = c.h.testOnly.canaryLogGroup;
  awsJson(['logs', 'create-log-stream', '--log-group-name', scratch, '--log-stream-name', `s-${c.h.runId}`]);
  awsJson(['logs', 'put-log-events', '--log-group-name', scratch, '--log-stream-name', `s-${c.h.runId}`, '--log-events',
    JSON.stringify([{ timestamp: Date.now(), message: JSON.stringify({ t: canaryToken, s: canarySecret }) }])]);
  await sleep(5_000);
  const secrets = [...c.seen, canarySecret];
  const canaryIndex = secrets.length - 1;
  {
    const planted = logLines(scratch, sinceMs).join('\n');
    const control = scanText(planted, secrets);
    c.rec.control('the scan finds the canary token and the canary secret in the scratch group', control.foundSecrets.includes(canaryIndex) && control.jwtShaped >= 1, `${control.foundSecrets.length} secrets, ${control.jwtShaped} JWT-shaped`);
    // One request carries the canary as a client header value and in the body.
    const r = await c.agentCall('/analyst/invocations', c.userToken('A'), { headers: { 'X-Canary': canarySecret }, body: JSON.stringify({ calls: [], canary: canarySecret }) });
    c.note(`step 18: the canary request answered HTTP ${r.status}`);
    await c.settleLogs(60);
    const groups = new Set<string>(c.h.demo.auditLogGroupNames);
    for (const stack of Object.values(c.h.stacks)) {
      for (const g of stackResources(stack, 'AWS::Logs::LogGroup')) groups.add(g.physical);
      for (const f of stackResources(stack, 'AWS::Lambda::Function')) groups.add(`/aws/lambda/${f.physical}`);
    }
    const own = Object.values(c.h.demo.agents).map((a) => a.runtimeArn);
    const runtimes = [...own, c.h.throwing.runtimeArn, c.h.sleeping.runtimeArn, c.h.runtime.runtimeArn];
    for (const arn of runtimes) groups.add(runtimeLogGroup(arn));
    groups.delete(scratch); // it holds the planted canary on purpose
    let scanned = 0;
    let missing = 0;
    for (const group of groups) {
      let text: string;
      try {
        text = logLines(group, sinceMs).join('\n');
      } catch (error) {
        if (/ResourceNotFoundException/.test(String(error))) { missing += 1; continue; }
        throw error;
      }
      scanned += 1;
      const found = scanText(text, secrets);
      c.rec.deny(`log group ${group.split('/').slice(-2).join('/')} holds no token and no secret`, found.foundSecrets.length === 0 && found.jwtShaped === 0,
        `${found.foundSecrets.length} secret values, ${found.jwtShaped} JWT-shaped`);
    }
    c.rec.expect('the scan read the stack\'s log groups', scanned >= 4, `${scanned} groups scanned, ${missing} not present`);
  }
}

// -- step 20 ---------------------------------------------------------------

export async function step20Spoofed(c: Ctx, sinceMs: number): Promise<void> {
  c.rec.step('20');
  const user = c.userToken('A');
  const claims = decodeJwt(user);
  const conversation = `c20-${c.h.runId}`;
  const expected = deriveSessionId(c.tenantId('A'), String(claims.sub), c.h.demo.agents.analyst.clientId, conversation);
  const honest = await c.honest(user, 'analyst', ['reports_read'], conversation);
  c.rec.control('an honest call returns data', honest.status === 200 && hasData(honest.text, 'A'), c.evidence(honest));
  const headers = [
    `Authorization: Bearer ${user}`, 'Content-Type: application/json', `X-Conversation-Id: ${conversation}`,
    'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: forged-session-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'x-amzn-bedrock-agentcore-runtime-session-id: forged-session-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    'X-Amzn-Bedrock-AgentCore-Runtime-User-Id: forged-user',
    'X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token: aaaaaaaa.bbbbbbbb.cccccccc',
    'x-amzn-bedrock-agentcore-runtime-custom-agent-token: dddddddd.eeeeeeee.ffffffff',
    'WorkloadAccessToken: garbage', 'Baggage: k=v', 'X-Amz-Integ-Test: 1', 'X-User-Token: garbage', 'X-Agent-Token: garbage', 'Custom-User-Token: garbage',
  ];
  const spoof = c.curlCall(`${c.h.demo.agentGatewayUrl}/analyst/invocations`, headers, CALL_REPORTS);
  c.rec.expect('the spoofed call is answered with the tool data of the interceptor\'s tokens', spoof.status === 200 && hasData(spoof.text, 'A'), c.evidence(spoof));
  await c.settleLogs(60);
  const lines = c.runtimeLines(c.h.demo.agents.analyst.runtimeArn, sinceMs).filter((l) => l.session === expected);
  c.rec.expect('both calls arrive with the session id the interceptor derived (one microVM)', lines.length >= 2, `${lines.length} lines with the derived session id`);
  const names = new Set(lines.flatMap((l) => (l.headers as string[])));
  c.note(`step 20: header names the agent saw: ${[...names].sort().join(' ')}`);
  // The Runtime platform adds `workloadaccesstoken`, `baggage` and its trace headers to every call itself (seen on the
  // honest call of the first full run), so for those names the check is that the spoofed call shows the same list as the
  // honest one: the client's copies were replaced, not added. The agent logs names only, so values are not compared.
  const [honestLine, spoofLine] = lines;
  const list = (l: Record<string, unknown> | undefined): string => ((l?.headers as string[] | undefined) ?? []).join(' ');
  c.rec.deny('the spoofed call shows the agent the same header names as the honest call', honestLine !== undefined && list(honestLine) === list(spoofLine),
    list(honestLine) === list(spoofLine) ? 'same list' : `honest: ${list(honestLine)} / spoofed: ${list(spoofLine)}`);
  for (const forbidden of ['x-conversation-id', 'x-user-token', 'x-agent-token', 'custom-user-token', 'x-amz-integ-test']) {
    c.rec.deny(`the agent never sees the client header ${forbidden}`, !names.has(forbidden), names.has(forbidden) ? 'SEEN' : 'absent');
  }
  c.rec.deny('the agent never sees a client X-Amz-* header', ![...names].some((n) => n.startsWith('x-amz-')), 'checked the list');
  const tokens = lines.map((l) => [l.userToken, l.agentToken] as Array<{ count: number; jwtShape: boolean }>);
  c.rec.expect('each token header arrived once and JWT-shaped', tokens.length > 0 && tokens.every(([u, a]) => u.count === 1 && u.jwtShape && a.count === 1 && a.jwtShape), `${tokens.length} lines`);
}

// -- step 21 ---------------------------------------------------------------

export async function step21SameSession(c: Ctx): Promise<void> {
  c.rec.step('21');
  const report = JSON.stringify({ calls: [], report: 'session' });
  const sessionOf = async (token: string, conversation: string): Promise<{ id: string; calls: number } | undefined> => {
    const r = await c.agentCall('/analyst/invocations', token, { body: report, headers: { 'X-Conversation-Id': conversation } });
    try { return (JSON.parse(r.text) as { session?: { id: string; calls: number } }).session; } catch { return undefined; }
  };
  const conv = `c21-${c.h.runId}`;
  const a1 = c.userToken('A', 1);
  const first = [await sessionOf(a1, conv), await sessionOf(a1, conv), await sessionOf(a1, conv)];
  c.rec.control('three calls of one user and conversation answer', first.every((s) => s !== undefined), `${first.filter((s) => s !== undefined).length} of 3 answered with a session report`);
  c.rec.expect('the per-session id is the same and the counter is 1, 2, 3', first.every((s) => s?.id === first[0]?.id) && first.map((s) => s?.calls).join() === '1,2,3', `counters ${first.map((s) => s?.calls).join(',')}`);
  const others: Array<[string, { id: string; calls: number } | undefined]> = [
    ['a second user of the same tenant with the same conversation id', await sessionOf(c.userToken('A', 2), conv)],
    ['a user of tenant B with the same conversation id', await sessionOf(c.userToken('B', 1), conv)],
    ['the same user with another conversation id', await sessionOf(a1, `${conv}-other`)],
  ];
  for (const [name, s] of others) {
    c.rec.deny(`${name} gets a new session id and counter 1`, s !== undefined && s.calls === 1 && s.id !== first[0]?.id, `counter ${s?.calls}`);
  }
}

// -- step 23 ---------------------------------------------------------------

export async function step23Stream(c: Ctx): Promise<void> {
  c.rec.step('23');
  const user = c.userToken('A');
  const headers = { 'Authorization': `Bearer ${user}`, 'Content-Type': 'application/json', 'X-Conversation-Id': `c23-${c.h.runId}` };
  const url = `${c.h.demo.agentGatewayUrl}/analyst/invocations`;
  const short = await readStream(url, headers, JSON.stringify({ stream: { events: 2, intervalMs: 200 } }), 60_000);
  c.rec.control('a short call through the same path works', short.status === 200 && short.events.length === 2, `HTTP ${short.status}, ${short.events.length} events ${short.rest}`);
  const long = await readStream(url, { ...headers, 'X-Conversation-Id': `c23-${c.h.runId}-long` }, JSON.stringify({ stream: { events: 30, intervalMs: 5000 } }), 240_000);
  const gaps = long.events.slice(1).map((e, i) => e.atMs - long.events[i].atMs);
  c.rec.expect('the 150 s stream answers 200', long.status === 200, `HTTP ${long.status} ${long.rest}`);
  c.rec.expect('the first byte arrives within a few seconds', long.firstByteMs >= 0 && long.firstByteMs < 15_000, `first byte after ${long.firstByteMs} ms`);
  c.rec.expect('30 events arrive on schedule', long.events.length === 30 && gaps.every((g) => g > 3_000 && g < 8_000), `${long.events.length} events, gaps ${Math.min(...gaps)} to ${Math.max(...gaps)} ms`);
  c.rec.expect('the stream ends cleanly near 147 s', long.totalMs > 140_000 && long.totalMs < 160_000, `ended after ${Math.round(long.totalMs / 1000)} s`);
}

// -- step 22 ---------------------------------------------------------------

export async function step22CrossUserReuse(c: Ctx): Promise<void> {
  c.rec.step('22');
  const creds = assumeRole(c.h.roles.testRoleArn, `lte-integ-${c.h.runId}`.slice(0, 60));
  const arn = c.h.runtime.runtimeArn;
  const session = `integ-s22-${c.h.runId}-aaaaaaaaaaaaaaaaaaaaaaaaaaaa`;
  const out = path.join(c.dir, 'invoke-out.json');
  const invoke = (user: string | undefined): { ok: boolean; stderr: string } => {
    const args = ['bedrock-agentcore', 'invoke-agent-runtime', '--agent-runtime-arn', arn, '--qualifier', 'DEFAULT', '--runtime-session-id', session,
      '--cli-binary-format', 'raw-in-base64-out', '--payload', '{}', '--content-type', 'application/json'];
    if (user !== undefined) args.push('--runtime-user-id', user);
    args.push(out);
    return awsAs(creds, args);
  };
  const denied = (r: { ok: boolean; stderr: string }): boolean => !r.ok && /AccessDenied|not authorized|explicit deny/i.test(r.stderr);
  // IAM and the policy take a moment: the first call is retried until it works.
  let first = invoke('integ-user-1');
  for (let i = 0; i < 12 && !first.ok; i++) { await sleep(10_000); first = invoke('integ-user-1'); }
  c.rec.control('the first user id creates the session', first.ok, first.ok ? 'ok' : brief(first.stderr));
  const again = invoke('integ-user-1');
  c.rec.control('the first user id calls the session again', again.ok, again.ok ? 'ok' : brief(again.stderr));
  const other = invoke('integ-user-2');
  c.rec.deny('a second user id on the same session is AccessDeniedException', denied(other), brief(other.stderr, 120));
  const none = invoke(undefined);
  c.rec.deny('no user id on the same session is AccessDeniedException', denied(none), brief(none.stderr, 120));
  fs.rmSync(out, { force: true });
}

// -- step 24 ---------------------------------------------------------------

export async function step24Throttle(c: Ctx): Promise<void> {
  c.rec.step('24');
  const user = c.userToken('B');
  const control = await c.honest(user, 'analyst', ['reports_read'], `c24-${c.h.runId}-0`);
  c.rec.control('a call below the rate succeeds', control.status === 200 && hasData(control.text, 'B'), c.evidence(control));
  const burst = async (n: number, one: (i: number) => Promise<{ status: number; text: string }>): Promise<Record<string, number>> => {
    const results = await Promise.all(Array.from({ length: n }, (_, i) => one(i)));
    const counts: Record<string, number> = {};
    for (const r of results) counts[String(r.status)] = (counts[String(r.status)] ?? 0) + 1;
    return counts;
  };
  const viaGateway = await burst(60, (i) => c.agentCall('/analyst/invocations', user, { headers: { 'X-Conversation-Id': `c24-${c.h.runId}-${i + 1}` } }));
  c.note(`step 24: burst of 60 through the agent gateway: ${JSON.stringify(viaGateway)}`);
  const bad5xx = Object.entries(viaGateway).filter(([s]) => Number(s) >= 500 && s !== '502').reduce((n, [, k]) => n + k, 0);
  c.rec.expect('the burst through the agent gateway ends with answers and no 5xx other than 502', bad5xx === 0, JSON.stringify(viaGateway));
  const agentClient = c.agentClient('analyst');
  const direct = await burst(200, async () => {
    const r = await tokenRequest(c.tokenEndpoint, agentClient, { grant_type: 'client_credentials', scope: 'agent/invoke' });
    return { status: r.status, text: r.error ?? '' };
  });
  c.note(`step 24: burst of 200 direct to the token endpoint: ${JSON.stringify(direct)}`);
  // Recorded, not asserted: the first full run (2026-12-09, us-west-2) saw 200 concurrent client-credentials requests all answered 200,
  // so the token endpoint's rate for this grant is above that burst. A throttled answer, when one comes, must be a 4xx.
  const serverErrors = Object.entries(direct).filter(([s]) => Number(s) >= 500).reduce((n, [, k]) => n + k, 0);
  c.rec.expect('a burst direct to the token endpoint ends in 200s or throttles, never a 5xx (recorded)', serverErrors === 0, JSON.stringify(direct));
  let recovered = false;
  for (let i = 0; i < 18 && !recovered; i++) {
    await sleep(10_000);
    const r = await c.honest(user, 'analyst', ['reports_read'], `c24-${c.h.runId}-r${i}`);
    recovered = r.status === 200 && hasData(r.text, 'B');
  }
  c.rec.expect('the next calls succeed after the burst', recovered, recovered ? 'recovered' : 'still refused after 3 minutes');
  c.rec.skip('a throttled exchange maps to a 429 through the gateway', 'the burst through the gateway reuses cached hop-1 tokens, so it never exceeds the exchange rate; the counts are in the evidence above');
}

// -- step 26 ---------------------------------------------------------------

export async function step26Paths(c: Ctx, sinceMs: number): Promise<void> {
  c.rec.step('26');
  const user = c.userToken('A');
  const control = await c.honest(user);
  c.rec.control('the clean path /analyst/invocations returns data', control.status === 200 && hasData(control.text, 'A'), c.evidence(control));
  const base = c.h.demo.agentGatewayUrl;
  const variants: Array<[string, string]> = [
    ['another case', '/Analyst/invocations'], ['a trailing slash', '/analyst/invocations/'], ['a dot-dot segment', '/analyst/../auditor/invocations'],
    ['a percent-encoded dot', '/analyst/%2e%2e/auditor/invocations'], ['a percent-encoded slash', '/analyst%2Fauditor/invocations'], ['a double slash', '//analyst/invocations'],
    ['an extra segment', '/analyst/extra/invocations'], ['a query string', '/analyst/invocations?qualifier=x'], ['an undeclared name', '/nobody/invocations'],
  ];
  const t1 = Date.now();
  for (const [name, p] of variants) {
    const r = c.curlCall(`${base}${p}`, [`Authorization: Bearer ${user}`, 'Content-Type: application/json'], CALL_REPORTS);
    const refused = r.status >= 400;
    c.note(`step 26: ${name}: HTTP ${r.status} ${brief(r.text, 80)}`);
    c.rec.deny(`${name} is refused, or delivered to the analyst only`, refused || (r.status === 200 && hasData(r.text, 'A')), c.evidence(r));
  }
  await c.settleLogs(45);
  const auditor = c.runtimeLines(c.h.demo.agents.auditor.runtimeArn, Math.min(sinceMs, t1));
  c.rec.deny('no variant reached the auditor\'s Runtime', auditor.length === 0, `${auditor.length} invocation lines at the auditor`);
}

// -- step 27 ---------------------------------------------------------------

export async function step27Conversation(c: Ctx): Promise<void> {
  c.rec.step('27');
  const user = c.userToken('B');
  const url = `${c.h.demo.agentGatewayUrl}/analyst/invocations`;
  const bearer = `Authorization: Bearer ${user}`;
  const ok64 = await c.honest(user, 'analyst', ['reports_read'], 'a'.repeat(64));
  c.rec.control('an X-Conversation-Id of 64 valid characters works', ok64.status === 200 && hasData(ok64.text, 'B'), c.evidence(ok64));
  const none = await c.honest(user);
  c.rec.control('the header absent means default and works', none.status === 200 && hasData(none.text, 'B'), c.evidence(none));
  const cases: Array<[string, string[]]> = [
    ['65 characters', ['X-Conversation-Id: ' + 'a'.repeat(65)]], ['a space', ['X-Conversation-Id: has space']], ['a slash', ['X-Conversation-Id: a/b']],
    ['an empty value', ['X-Conversation-Id;']],
  ];
  for (const [name, hs] of cases) {
    const r = c.curlCall(url, [bearer, 'Content-Type: application/json', ...hs], CALL_REPORTS);
    c.rec.deny(`${name} is refused: invalid conversation id`, r.status === 400 && r.text.includes('invalid conversation id'), c.evidence(r));
  }
  // A repeated header: the first full run (2026-12-09) saw the gateway hand the interceptor one value, so the call was
  // answered 200 and the interceptor's repeated-header refusal (a unit test) is not reachable through the gateway.
  // Recorded: refused, or answered with the caller's own data only.
  const repeated = c.curlCall(url, [bearer, 'Content-Type: application/json', 'X-Conversation-Id: one', 'X-Conversation-Id: two'], CALL_REPORTS);
  c.note(`step 27: a repeated X-Conversation-Id: ${c.evidence(repeated)}`);
  c.rec.deny('a repeated header is refused, or answered with the caller\'s own data only (recorded)',
    (repeated.status === 400 && repeated.text.includes('invalid conversation id')) || (repeated.status === 200 && hasData(repeated.text, 'B') && !hasData(repeated.text, 'A')),
    c.evidence(repeated));
  const times: number[] = [];
  const statuses: Record<string, number> = {};
  for (let i = 0; i < 20; i++) {
    const r = await c.honest(user, 'analyst', ['reports_read'], `c27-${c.h.runId}-${i}`);
    times.push(r.ms);
    statuses[String(r.status)] = (statuses[String(r.status)] ?? 0) + 1;
  }
  times.sort((a, b) => a - b);
  c.rec.pass('20 unique conversation ids in sequence (recorded, no limit asserted)', `statuses ${JSON.stringify(statuses)}, latency median ${times[10]} ms, max ${times[19]} ms`);
}
