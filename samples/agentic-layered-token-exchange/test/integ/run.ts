// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Entry point of the integration run, called by `scripts/integ.sh`:
 *
 *   ts-node test/integ/run.ts setup            register the tool scopes, onboard tenants A and B with two users each
 *   ts-node test/integ/run.ts scenario         run the steps against the deployed stacks, print the step table
 *   ts-node test/integ/run.ts cleanup-tenants  delete the demo tenants and the scopes
 *   ts-node test/integ/run.ts cleanup-policies detach the identity policies of step 19
 *
 * Environment: AWS_REGION, INTEG_DIR (the run's directory, mode 0700; holds
 * handles.json and users.json). The run prints statuses, counts and claim
 * names, never a token or a secret.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Platform } from './aws';
import { Ctx, UsersFile, USER_SCOPES } from './ctx';
import { Handles } from './handles';
import {
  step2Deploy, step3SignIn, step4Happy, step5TokenShape, step6UserTokenStaysOut, step7ScopeNarrowing, step8AudienceFixed, step9ReplayForgery,
  step10Missing, step11DelegationOnly, step12TenantAndScope, step16TokenKinds,
} from './steps-core';
import { removeStep19Policies, step19DirectCall } from './steps-direct';
import {
  step14Audit, step15Cache, step17InterceptorFailure, step18Secrets, step20Spoofed, step21SameSession, step22CrossUserReuse, step23Stream,
  step24Throttle, step26Paths, step27Conversation,
} from './steps-more';
import { DEMO_TENANT_IDS, DEMO_TOOL_SCOPES } from '../../src/demo-stack';

const TOOL_SCOPES = Object.values(DEMO_TOOL_SCOPES).map((s) => `tools/${s}`);

function dir(): string {
  const d = process.env.INTEG_DIR;
  if (d === undefined || d === '') throw new Error('Set INTEG_DIR');
  return d;
}

function read<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(dir(), name), 'utf8')) as T;
}

function must(label: string, status: number, wanted: number[]): void {
  if (!wanted.includes(status)) throw new Error(`${label}: HTTP ${status}`);
  process.stdout.write(`${label} -> HTTP ${status}\n`);
}

/** Onboards the demo tenants with fixed ids, two users each, and writes users.json (mode 0600). */
function setup(): void {
  const api = process.env.INTEG_API_URL;
  if (api === undefined || api === '') throw new Error('Set INTEG_API_URL');
  const platform = new Platform(api);
  // The ids and scope names are fixed. Refuse to start when one is there already, so cleanup-tenants never deletes what another user of the pool holds.
  for (const t of ['A', 'B'] as const) must(`GetTenant ${t} is absent`, platform.call('GET', `platform/tenants/${DEMO_TENANT_IDS[t]}`).status, [404]);
  for (const scope of TOOL_SCOPES) must(`GetScope ${scope} is absent`, platform.call('GET', `platform/scopes/${scope.replace('/', '%2F')}`).status, [404]);
  fs.writeFileSync(path.join(dir(), 'setup-owned'), '');
  for (const scope of TOOL_SCOPES) must(`PutScope ${scope}`, platform.call('PUT', `platform/scopes/${scope.replace('/', '%2F')}`, { description: 'integration test' }).status, [200]);
  const users: Partial<UsersFile> = {};
  for (const t of ['A', 'B'] as const) {
    const id = DEMO_TENANT_IDS[t];
    const create = platform.call('POST', 'platform/tenants', {
      tenantId: id, name: `integ-${t.toLowerCase()}`, adminEmail: `success+integ-${t.toLowerCase()}-1@simulator.amazonses.com`, scopes: TOOL_SCOPES,
    });
    must(`CreateTenant ${t}`, create.status, [201]);
    const first = (create.json as { admin: { user: { username: string } } }).admin.user.username;
    const second = platform.call('POST', `platform/tenants/${id}/users`, { email: `success+integ-${t.toLowerCase()}-2@simulator.amazonses.com` });
    must(`CreateUser ${t}2`, second.status, [201]);
    const names = [first, (second.json as { user: { username: string } }).user.username];
    users[t] = names.map((username) => ({ username, password: `Aa1!${randomBytes(18).toString('base64url')}` }));
    names.forEach((username, i) => {
      must(`GrantScopes ${t}${i + 1}`, platform.call('PATCH', `platform/tenants/${id}/users/${username}`, { scopes: USER_SCOPES[t][i] }).status, [200]);
    });
  }
  fs.writeFileSync(path.join(dir(), 'users.json'), JSON.stringify(users), { mode: 0o600 });
  process.stdout.write('setup done\n');
}

/** 404 counts as gone; any other failure is reported and the run goes on with the next delete. */
function cleanupTenants(): void {
  const api = process.env.INTEG_API_URL;
  if (api === undefined || api === '') throw new Error('Set INTEG_API_URL');
  if (!fs.existsSync(path.join(dir(), 'setup-owned'))) {
    process.stdout.write('setup did not reach its creates: nothing to delete\n');
    return;
  }
  const platform = new Platform(api);
  let failed = false;
  const gone = (label: string, status: number): void => {
    process.stdout.write(`${label} -> HTTP ${status}\n`);
    if (!(status >= 200 && status < 300) && status !== 404) failed = true;
  };
  for (const t of ['A', 'B'] as const) gone(`DeleteTenant ${t}`, platform.call('DELETE', `platform/tenants/${DEMO_TENANT_IDS[t]}`).status);
  for (const scope of TOOL_SCOPES) gone(`DeleteScope ${scope}`, platform.call('DELETE', `platform/scopes/${scope.replace('/', '%2F')}`).status);
  if (failed) throw new Error('a tenant or a scope could not be deleted');
}

async function scenario(): Promise<number> {
  const handles = read<Handles>('handles.json');
  const users = read<UsersFile>('users.json');
  const c = new Ctx(handles, users, dir());
  const started = Date.now();
  const steps: Array<[string, () => Promise<void>]> = [
    ['2', () => step2Deploy(c)], ['3', () => step3SignIn(c)], ['4', () => step4Happy(c)], ['5', () => step5TokenShape(c)],
    ['6', () => step6UserTokenStaysOut(c)], ['7', () => step7ScopeNarrowing(c)], ['8', () => step8AudienceFixed(c)], ['9', () => step9ReplayForgery(c)],
    ['10', () => step10Missing(c)], ['11', () => step11DelegationOnly(c)], ['12', () => step12TenantAndScope(c)], ['16', () => step16TokenKinds(c)],
    ['13', async () => {
      c.rec.step('13');
      c.rec.skip('x-agent-token is absent at the tool (header strip)', 'not built: the demo tool and the demo agent report no header list; the tool interceptor\'s unit test covers its output, whether the gateway drops a client copy is untested (T-12), and step 18 finds no x-agent-token in any log');
    }],
    ['17', () => step17InterceptorFailure(c)], ['19', () => step19DirectCall(c)], ['20', () => step20Spoofed(c, started)],
    ['21', () => step21SameSession(c)], ['22', () => step22CrossUserReuse(c)], ['23', () => step23Stream(c)], ['15', () => step15Cache(c)], ['26', () => step26Paths(c, started)], ['27', () => step27Conversation(c)],
    ['14', () => step14Audit(c, started)], ['18', () => step18Secrets(c, started)],
    // Last: step 24 may exhaust the exchange rate, and the pool then stays throttled for a while.
    ['24', () => step24Throttle(c)],
  ];
  for (const [id, fn] of steps) {
    const t = Date.now();
    process.stdout.write(`== step ${id}\n`);
    try {
      await fn();
    } catch (error) {
      c.rec.step(id);
      c.rec.fail('the step ended with an error', (error as Error).message);
    }
    process.stdout.write(`   step ${id} took ${Math.round((Date.now() - t) / 1000)} s\n`);
  }
  await removeStep19Policies(c);
  const table = c.rec.table();
  fs.writeFileSync(path.join(dir(), 'summary.tsv'), `${table}\n`);
  const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
  for (const row of c.rec.rows) counts[row.verdict] += 1;
  process.stdout.write(`\n${table}\n\nSCENARIO_SECONDS=${Math.round((Date.now() - started) / 1000)} PASS=${counts.PASS} FAIL=${counts.FAIL} SKIP=${counts.SKIP}\n`);
  return counts.FAIL === 0 ? 0 : 1;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'setup') {setup();} else if (command === 'cleanup-tenants') {cleanupTenants();} else if (command === 'cleanup-policies') {
    const c = new Ctx(read<Handles>('handles.json'), { A: [], B: [] }, dir());
    await removeStep19Policies(c);
  } else if (command === 'scenario') {process.exitCode = await scenario();} else {throw new Error('usage: run.ts setup|scenario|cleanup-tenants|cleanup-policies');}
}

main().catch((error: unknown) => {
  process.stderr.write(`FAILED: ${(error as Error).message}\n`);
  process.exitCode = 1;
});
