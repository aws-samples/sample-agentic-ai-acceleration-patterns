// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Step 19 of the integration test: direct-call denial. Every call here is made
 * with a throwaway role that holds an identity policy allowing the action, so
 * that only the Runtime's resource policy can refuse it (a role with no allow
 * would be refused with the resource policy deleted and would show nothing).
 */

import * as path from 'node:path';
import { assumeRole, awsAs, awsJson, awsTry, callerCredentials, http, region, signedCall, sleep } from './aws';
import { Ctx, hasData } from './ctx';
import { brief, scopesOf, decodeJwt } from './lib';

type Creds = ReturnType<typeof assumeRole>;
interface Outcome { readonly denied: boolean; readonly ok: boolean; readonly note: string }

const DENIED = /AccessDenied|not authorized|explicit deny/i;
const roleName = (arn: string): string => arn.slice(arn.lastIndexOf('/') + 1);

function policyDocument(allowed: string[], runtimeArn: string): string {
  return JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: allowed, Resource: [runtimeArn, `${runtimeArn}/*`] }] });
}

function outcomeOf(r: { ok: boolean; stderr: string }): Outcome {
  return { ok: r.ok, denied: !r.ok && DENIED.test(r.stderr), note: r.ok ? 'allowed' : brief(r.stderr.replace(/arn:aws:[a-z-]+:[a-z0-9-]*:\d*:/g, 'arn:...:'), 110) };
}

/** The eight data-plane actions of R-15, called with a role's credentials. `null` creds means the caller's own. */
function actions(arn: string, session: string, out: string): Record<string, (creds: Creds) => Outcome> {
  const enc = encodeURIComponent(arn);
  const invoke = (creds: Creds, user?: string): Outcome => {
    const args = ['bedrock-agentcore', 'invoke-agent-runtime', '--agent-runtime-arn', arn, '--qualifier', 'DEFAULT', '--runtime-session-id', session,
      '--cli-binary-format', 'raw-in-base64-out', '--payload', '{}', '--content-type', 'application/json'];
    if (user !== undefined) args.push('--runtime-user-id', user);
    args.push(out);
    return outcomeOf(awsAs(creds, args));
  };
  return {
    'InvokeAgentRuntime': (creds) => invoke(creds),
    'InvokeAgentRuntimeForUser (with a user id)': (creds) => invoke(creds, 'integ-direct-user'),
    'InvokeAgentRuntimeCommand': (creds) => {
      const r = signedCall(creds, 'bedrock-agentcore', 'POST', `https://bedrock-agentcore.${region()}.amazonaws.com/runtimes/${enc}/commands?qualifier=DEFAULT`,
        { body: JSON.stringify({ command: 'echo hi', timeout: 5 }), headers: { 'Content-Type': 'application/json', 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': session } });
      return { ok: r.status < 300, denied: r.status === 403 && DENIED.test(r.body), note: `HTTP ${r.status} ${brief(r.body.replace(/arn:aws:[a-z-]+:[a-z0-9-]*:\d*:/g, 'arn:...:'), 80)}` };
    },
    'StopRuntimeSession': (creds) => outcomeOf(awsAs(creds, ['bedrock-agentcore', 'stop-runtime-session', '--agent-runtime-arn', arn, '--qualifier', 'DEFAULT', '--runtime-session-id', session])),
    'GetAgentCard': (creds) => outcomeOf(awsAs(creds, ['bedrock-agentcore', 'get-agent-card', '--agent-runtime-arn', arn, '--qualifier', 'DEFAULT'])),
  };
}

const NOT_CALLABLE = ['InvokeAgentRuntimeWithWebSocketStream', 'InvokeAgentRuntimeCommandShell', 'GetRuntimeProtectedResourceMetadata'];

/** Calls `check` until it returns true or the time is up (IAM and resource policy changes take a moment). */
async function retryUntil(ms: number, check: () => boolean): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (check()) return true;
    if (Date.now() > end) return false;
    await sleep(8_000);
  }
}

export async function step19DirectCall(c: Ctx): Promise<void> {
  c.rec.step('19');
  const arn = c.h.demo.agents.analyst.runtimeArn;
  const second = roleName(c.h.roles.secondRoleArn);
  const operator = roleName(c.h.roles.operatorRoleArn);
  const out = path.join(c.dir, 'direct-out.json');
  const session = `integ-s19-${c.h.runId}-aaaaaaaaaaaaaaaaaaaaaaaaaaaa`;
  const broad = policyDocument(['bedrock-agentcore:*'], arn);
  const stopOnly = policyDocument(['bedrock-agentcore:StopRuntimeSession'], arn);
  const put = (role: string, doc: string): void => { awsJson(['iam', 'put-role-policy', '--role-name', role, '--policy-name', 'LteIntegDirect', '--policy-document', doc]); };
  const callMap = actions(arn, session, out);
  try {
    put(second, broad);
    put(operator, broad);
    const secondCreds = assumeRole(c.h.roles.secondRoleArn, `lte-second-${c.h.runId}`.slice(0, 60));
    const operatorCreds = assumeRole(c.h.roles.operatorRoleArn, `lte-operator-${c.h.runId}`.slice(0, 60));
    const rtId = arn.slice(arn.lastIndexOf('/') + 1);

    const gateway = await c.honest(c.userToken('A'));
    c.rec.control('a call through the gateway returns 200', gateway.status === 200 && hasData(gateway.text, 'A'), c.evidence(gateway));
    let read = false;
    await retryUntil(120_000, () => {
      read = awsAs(secondCreds, ['bedrock-agentcore-control', 'get-agent-runtime', '--agent-runtime-id', rtId]).ok;
      return read;
    });
    c.rec.control('the second role reads the Runtime on the control plane (statement B leaves it open)', read, read ? 'allowed' : 'refused after 2 minutes');

    for (const [who, creds] of [['the second role', secondCreds]] as const) {
      for (const [name, call] of Object.entries(callMap)) {
        const r = call(creds);
        c.rec.deny(`${who}: ${name} is refused`, r.denied, r.note);
      }
    }
    // The run's own credentials, as the CLI resolves them (an Admin role of the account).
    const ownCreds = callerCredentials();
    for (const [name, call] of Object.entries(callMap)) {
      const own = call(ownCreds);
      c.rec.deny(`the run's own role: ${name} is refused`, own.denied, own.note);
    }
    for (const name of NOT_CALLABLE) c.rec.skip(`${name} is refused`, 'not callable from the SDK in use (the AWS CLI has no command for it); covered at the policy level by the unit tests');

    // A direct HTTPS call with a bearer token.
    const enc = encodeURIComponent(arn);
    const user = c.userToken('A');
    const hop1 = await c.hop1Token(user, 'analyst', ['tools/reports-read']);
    c.rec.expect('the hop-1 token holds one tool scope', scopesOf(decodeJwt(hop1)).length === 1, 'one scope');
    for (const [name, token] of [['the hop-1 token', hop1], ['the user token', user]] as const) {
      const r = await http(`https://bedrock-agentcore.${region()}.amazonaws.com/runtimes/${enc}/invocations?qualifier=DEFAULT`, {
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': session }, body: '{}',
      });
      c.rec.deny(`a direct HTTPS call with ${name} as bearer is 403 Authorization method mismatch`, r.status === 403 && /Authorization method mismatch/i.test(r.text), `HTTP ${r.status} ${brief(r.text, 80)}`);
    }

    // The session operator role (statement C): three cases.
    put(operator, stopOnly);
    // Stop is allowed under both policies, so no poll can tell when the narrow one has taken effect: wait a fixed
    // time first (shortcut: IAM propagation is eventually consistent with no bound; 15 s was enough in every run).
    await sleep(15_000);
    let stopAllowed = false;
    await retryUntil(120_000, () => {
      const r = callMap.StopRuntimeSession(operatorCreds);
      stopAllowed = !r.denied;
      return stopAllowed;
    });
    c.rec.control('case 1, documented policy: the operator role can call StopRuntimeSession', stopAllowed, 'not refused');
    for (const [name, call] of Object.entries(callMap)) {
      if (name === 'StopRuntimeSession') continue;
      const r = call(operatorCreds);
      c.rec.deny(`case 1: the operator role is refused ${name}`, r.denied, r.note);
    }
    put(operator, broad);
    await sleep(15_000);
    stopAllowed = false;
    await retryUntil(90_000, () => {
      const r = callMap.StopRuntimeSession(operatorCreds);
      stopAllowed = !r.denied;
      return stopAllowed;
    });
    c.rec.control('case 2, broad policy: the operator role can call StopRuntimeSession', stopAllowed, 'not refused');
    for (const [name, call] of Object.entries(callMap)) {
      if (name === 'StopRuntimeSession') continue;
      const r = call(operatorCreds);
      c.rec.deny(`case 2: statement C alone refuses ${name} for the operator role`, r.denied, r.note);
    }
    // Case 3: a no-change write of the Runtime's resource policy is not refused (the accepted residual, T-34).
    const got = awsAs(operatorCreds, ['bedrock-agentcore-control', 'get-resource-policy', '--resource-arn', arn, '--output', 'json']);
    if (!got.ok) {
      c.rec.skip('case 3: the operator role writes the resource policy back unchanged', `not run: reading the policy failed: ${brief(got.stderr, 100)}`);
    } else {
      const policy = (JSON.parse(got.stdout) as { policy: string }).policy;
      const wrote = awsAs(operatorCreds, ['bedrock-agentcore-control', 'put-resource-policy', '--resource-arn', arn, '--policy', policy]);
      c.rec.expect('case 3: a resource policy write is not refused (the accepted residual, T-34)', wrote.ok, wrote.ok ? 'written back unchanged' : brief(wrote.stderr, 120));
    }
  } finally {
    await removeStep19Policies(c);
  }
}

/** Detaches the identity policies of step 19. Safe to call twice; the driver calls it again from its exit trap. */
export async function removeStep19Policies(c: Ctx): Promise<void> {
  for (const arn of [c.h.roles.secondRoleArn, c.h.roles.operatorRoleArn]) {
    awsTry(['iam', 'delete-role-policy', '--role-name', roleName(arn), '--policy-name', 'LteIntegDirect']);
  }
}
