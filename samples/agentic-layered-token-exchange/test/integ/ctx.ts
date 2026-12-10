// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ClientCredentials, exchangeForm, http, HttpResult, logLines, Platform, readClientSecret, run, tokenRequest, TokenResponse,
} from './aws';
import { Handles } from './handles';
import { brief, Recorder } from './lib';
import { DEMO_TENANT_IDS } from '../../src/demo-stack';
import { toolNaming } from '../../src/tool-gateway/tool-naming';

export type Tenant = 'A' | 'B';

export interface UserRecord { readonly username: string; readonly password: string }
export type UsersFile = Record<Tenant, UserRecord[]>;

/** The scope the user holds, by user number: A1 both, A2 reports only, B1 and B2 both (see `setup`). */
export const USER_SCOPES: Record<Tenant, string[][]> = {
  A: [['tools/reports-read', 'tools/billing-read'], ['tools/reports-read']],
  B: [['tools/reports-read', 'tools/billing-read'], ['tools/reports-read', 'tools/billing-read']],
};

export interface CallResult { readonly status: number; readonly text: string; readonly ms: number }

/** State and helpers shared by the steps. Every token and secret value it hands out is remembered for the log scan (step 18). */
export class Ctx {
  public readonly rec = new Recorder();
  public readonly platform: Platform;
  /** Every token and secret value the run held, for the log scan. Never printed. */
  public readonly seen = new Set<string>();
  private readonly userTokens = new Map<string, { token: string; at: number }>();
  private readonly secrets = new Map<string, ClientCredentials>();

  public constructor(public readonly h: Handles, public readonly users: UsersFile, public readonly dir: string) {
    this.platform = new Platform(h.producer.apiUrl);
  }

  public get tokenEndpoint(): string {
    return `https://${this.h.demo.loginDomainHost}/oauth2/token`;
  }

  public tenantId(t: Tenant): string {
    return DEMO_TENANT_IDS[t];
  }

  public remember<T extends string | undefined>(value: T): T {
    if (value !== undefined && value !== '') this.seen.add(value);
    return value;
  }

  // -- clients ------------------------------------------------------------

  public client(secretArn: string): ClientCredentials {
    let c = this.secrets.get(secretArn);
    if (c === undefined) {
      c = readClientSecret(secretArn);
      this.secrets.set(secretArn, c);
      this.seen.add(c.clientSecret);
    }
    return c;
  }

  public agentClient(name: string): ClientCredentials {
    return this.client(this.h.demo.agents[name].secretArn);
  }

  public get agentIngress(): ClientCredentials { return this.client(this.h.demo.agentIngressSecretArn); }
  public get toolIngress(): ClientCredentials { return this.client(this.h.demo.toolIngressSecretArn); }
  public get fallback(): ClientCredentials { return this.client(this.h.demo.fallbackSecretArn); }

  // -- tokens -------------------------------------------------------------

  /**
   * A sign-in token of user `n` (1 or 2) of a tenant, through the producer's test-aid route. Cached for 60 seconds:
   * an exchanged token lives no longer than its subject, and a hop-1 token made from an old sign-in token expires
   * within the step (the gateway then answers insufficient_scope, seen in the first full run).
   */
  public userToken(t: Tenant, n: 1 | 2 = 1): string {
    const key = `${t}${n}`;
    const cached = this.userTokens.get(key);
    if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.token;
    const user = this.users[t][n - 1];
    let result = this.platform.call('POST', `platform/tenants/${this.tenantId(t)}/users/${user.username}/token`, { password: user.password });
    if (result.status === 403 || result.status === 401) {
      this.platform.refresh();
      result = this.platform.call('POST', `platform/tenants/${this.tenantId(t)}/users/${user.username}/token`, { password: user.password });
    }
    if (result.status !== 200) throw new Error(`IssueToken for user ${key}: HTTP ${result.status}`);
    const token = this.remember((result.json as { accessToken: string }).accessToken);
    this.userTokens.set(key, { token, at: Date.now() });
    return token;
  }

  /** The agent's own token (client credentials, scope `agent/invoke`). */
  public async agentToken(name: string): Promise<string> {
    return this.tokenOf(await tokenRequest(this.tokenEndpoint, this.agentClient(name), { grant_type: 'client_credentials', scope: 'agent/invoke' }), `agent token ${name}`);
  }

  public async fallbackToken(): Promise<string> {
    return this.tokenOf(await tokenRequest(this.tokenEndpoint, this.fallback, { grant_type: 'client_credentials', scope: 'agent/invoke' }), 'fallback token');
  }

  private tokenOf(r: TokenResponse, what: string): string {
    if (r.accessToken === undefined) throw new Error(`${what}: HTTP ${r.status} ${r.error ?? ''}`);
    return this.remember(r.accessToken);
  }

  /** Hop 1 as the agent interceptor makes it: the user's token swapped by the agent-ingress client, the agent as actor. */
  public async hop1(subject: string, agent: string, scopes: string[], actor?: string): Promise<TokenResponse> {
    const actorToken = actor ?? await this.agentToken(agent);
    const r = await tokenRequest(this.tokenEndpoint, this.agentIngress, exchangeForm(subject, { actor: actorToken, audience: this.h.demo.audience, scope: scopes.join(' ') }));
    this.remember(r.accessToken);
    return r;
  }

  /** Hop 2 as the tool interceptor makes it. */
  public async hop2(hop1: string, actor: string, scopes: string[]): Promise<TokenResponse> {
    const r = await tokenRequest(this.tokenEndpoint, this.toolIngress, exchangeForm(hop1, { actor, audience: this.h.demo.audience, scope: scopes.join(' ') }));
    this.remember(r.accessToken);
    return r;
  }

  public async hop1Token(user: string, agent: string, scopes: string[]): Promise<string> {
    const r = await this.hop1(user, agent, scopes);
    if (r.accessToken === undefined) throw new Error(`hop 1 for ${agent}: HTTP ${r.status} ${r.error ?? ''} ${r.description ?? ''}`);
    return r.accessToken;
  }

  // -- calls --------------------------------------------------------------

  /** A call to the agent gateway. `path` starts with a slash. */
  public async agentCall(
    agentPath: string,
    bearer: string | null,
    options: { body?: string; headers?: Record<string, string>; url?: string; timeoutMs?: number } = {},
  ): Promise<CallResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.headers ?? {}) };
    if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
    const started = Date.now();
    const r = await http(`${options.url ?? this.h.demo.agentGatewayUrl}${agentPath}`, {
      headers, body: options.body ?? CALL_REPORTS, timeoutMs: options.timeoutMs ?? 120_000,
    }).catch((e: unknown) => ({ status: 0, text: `network error: ${(e as Error).name}`, headers: new Headers() } as HttpResult));
    return { status: r.status, text: r.text, ms: Date.now() - started };
  }

  /** An honest call to an agent with a user's token: `/<agent>/invocations`, calls to the named tools. */
  public async honest(user: string, agent = 'analyst', tools: string[] = ['reports_read'], conversation?: string, extra: Record<string, string> = {}): Promise<CallResult> {
    return this.agentCall(`/${agent}/invocations`, user, {
      body: JSON.stringify({ calls: tools.map((tool) => ({ tool, arguments: {} })) }),
      headers: { ...(conversation === undefined ? {} : { 'X-Conversation-Id': conversation }), ...extra },
    });
  }

  /** An MCP call at a tool gateway (`url` default: the sample's own). `name` is the declared tool name. */
  public async toolCall(
    bearer: string | null,
    agentToken: string | null,
    tool: string,
    options: { url?: string; method?: string; headers?: Record<string, string>; arguments?: Record<string, unknown> } = {},
  ): Promise<CallResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', ...(options.headers ?? {}) };
    if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
    if (agentToken !== null) headers['x-agent-token'] = agentToken;
    const method = options.method ?? 'tools/call';
    const params = method === 'tools/call'
      ? { name: toolNaming(tool).listedNames.at(-1), arguments: options.arguments ?? {} }
      : method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lte-integ', version: '1.0.0' } }
        : {};
    const started = Date.now();
    const r = await http(options.url ?? this.h.demo.toolGatewayUrl, {
      headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), timeoutMs: 60_000,
    }).catch((e: unknown) => ({ status: 0, text: `network error: ${(e as Error).name}`, headers: new Headers() } as HttpResult));
    return { status: r.status, text: r.text, ms: Date.now() - started };
  }

  /** A call made with curl, for what fetch cannot send: dot segments kept as written, empty and repeated headers. */
  public curlCall(url: string, headers: string[], body: string): CallResult {
    // The headers and the body go in the curl config on stdin, so no token is on a command line. The body is ASCII JSON.
    const config = [...headers.map((h) => `header = ${JSON.stringify(h)}`), `data-binary = ${JSON.stringify(body)}`].join('\n');
    const started = Date.now();
    const out = run('curl', ['-s', '-S', '--path-as-is', '--max-time', '120', '-w', '\n%{http_code}', '-X', 'POST', '--config', '-', url],
      { input: `${config}\n` });
    const at = out.lastIndexOf('\n');
    return { status: Number(out.slice(at + 1)), text: out.slice(0, at), ms: Date.now() - started };
  }

  // -- logs -----------------------------------------------------------------

  public auditLines(sinceMs: number, pattern: string): Array<Record<string, string>> {
    const lines: Array<Record<string, string>> = [];
    for (const group of this.h.demo.auditLogGroupNames) {
      for (const message of logLines(group, sinceMs, pattern)) {
        try {
          const parsed = JSON.parse(message) as Record<string, unknown>;
          // Lambda JSON logs wrap console output; the audit line is written whole to stdout.
          if (typeof parsed.hop === 'string') lines.push(parsed as Record<string, string>);
        } catch { /* not a JSON line */ }
      }
    }
    return lines;
  }

  public runtimeLines(runtimeArn: string, sinceMs: number): Array<Record<string, unknown>> {
    const group = `/aws/bedrock-agentcore/runtimes/${runtimeArn.slice(runtimeArn.lastIndexOf('/') + 1)}-DEFAULT`;
    const out: Array<Record<string, unknown>> = [];
    let messages: string[] = [];
    try {
      messages = logLines(group, sinceMs, '"invocation"');
    } catch (error) {
      if (!/ResourceNotFoundException/.test(String(error))) throw error; // a Runtime that was never called has no group
    }
    for (const message of messages) {
      try { out.push(JSON.parse(message) as Record<string, unknown>); } catch { /* not a JSON line */ }
    }
    return out;
  }

  /** Waits for log delivery, then reads (a fixed wait: late delivery is the documented behaviour). */
  public async settleLogs(seconds = 45): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }

  // -- notes ----------------------------------------------------------------

  public note(text: string): void {
    process.stdout.write(`${text}\n`);
  }

  public save(name: string, content: string): void {
    fs.writeFileSync(path.join(this.dir, name), content, { mode: 0o600 });
  }

  public evidence(r: CallResult): string {
    return `HTTP ${r.status} ${brief(r.text, 120)}`;
  }
}

export interface StreamResult {
  readonly status: number;
  readonly firstByteMs: number;
  readonly totalMs: number;
  readonly events: Array<{ event: number; atMs: number }>;
  readonly rest: string;
}

/** Reads a streamed answer of the demo agent: one JSON object per line. */
export async function readStream(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<StreamResult> {
  const started = Date.now();
  const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let firstByteMs = -1;
  for (;;) {
    const chunk = await reader?.read();
    if (chunk === undefined || chunk.done) break;
    if (firstByteMs < 0) firstByteMs = Date.now() - started;
    text += decoder.decode(chunk.value, { stream: true });
  }
  const events: Array<{ event: number; atMs: number }> = [];
  const rest: string[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line) as { event?: number; atMs?: number };
      if (typeof parsed.event === 'number') events.push(parsed as { event: number; atMs: number }); else rest.push(line);
    } catch { rest.push(line); }
  }
  return { status: response.status, firstByteMs, totalMs: Date.now() - started, events, rest: rest.join(' ').slice(0, 200) };
}

export const CALL_REPORTS = JSON.stringify({ calls: [{ tool: 'reports_read', arguments: {} }] });

/** Whether a response text holds data of a demo tenant. */
export function hasData(text: string, tenant: Tenant, tool: 'reports' | 'billing' = 'reports'): boolean {
  const id = tool === 'reports' ? `rpt-${tenant.toLowerCase()}-001` : `inv-${tenant.toLowerCase()}-001`;
  return text.includes(id);
}
