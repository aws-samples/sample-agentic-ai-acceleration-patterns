// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * AWS and HTTP access of the integration run. AWS calls go through the AWS CLI
 * (`execFile`, no shell, arguments as an array), so the run adds no SDK
 * dependency. Nothing here prints a token, a secret or a credential.
 */

import { execFileSync } from 'node:child_process';
import { brief } from './lib';

export function region(): string {
  const value = process.env.AWS_REGION;
  if (value === undefined || value === '') throw new Error('Set AWS_REGION');
  return value;
}

/** Runs a command and returns its stdout. The error names the command and holds a short, token-free stderr. */
export function run(command: string, args: readonly string[], options: { input?: string; timeoutMs?: number } = {}): string {
  try {
    return execFileSync(command, [...args], {
      encoding: 'utf8',
      input: options.input,
      timeout: options.timeoutMs ?? 300_000,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const e = error as { stderr?: string; status?: number | null; message?: string };
    throw new CliError(`${command} ${args.slice(0, 3).join(' ')} failed (exit ${e.status ?? '?'}): ${brief(e.stderr ?? e.message ?? '', 300)}`, e.stderr ?? '');
  }
}

export class CliError extends Error {
  public constructor(message: string, public readonly stderr: string) {
    super(message);
    this.name = 'CliError';
  }
}

export function aws(args: readonly string[], options: { input?: string; timeoutMs?: number } = {}): string {
  return run('aws', args, options);
}

export function awsJson<T = unknown>(args: readonly string[]): T {
  const out = aws([...args, '--output', 'json']);
  return (out.trim() === '' ? null : JSON.parse(out)) as T;
}

/** Whether an AWS CLI call fails, and its stderr (for deny checks). */
export function awsTry(args: readonly string[], options: { input?: string } = {}): { ok: boolean; stdout: string; stderr: string } {
  try {
    return { ok: true, stdout: aws(args, options), stderr: '' };
  } catch (error) {
    return { ok: false, stdout: '', stderr: error instanceof CliError ? error.stderr : String(error) };
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Retries a check until it returns true or the time is up. */
export async function until(what: string, timeoutMs: number, intervalMs: number, check: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s: ${what}`);
    await sleep(intervalMs);
  }
}

// -- HTTP ------------------------------------------------------------------

export interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export async function http(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
): Promise<HttpResult> {
  const response = await fetch(url, {
    method: init.method ?? 'POST',
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

// -- Credentials and the producer's /platform API (SigV4 through curl) -----

export interface ProcessCredentials { AccessKeyId: string; SecretAccessKey: string; SessionToken?: string }

/** The caller's credentials, as the CLI resolves them, for SigV4. Held in memory only. */
export function callerCredentials(): ProcessCredentials {
  return JSON.parse(aws(['configure', 'export-credentials', '--format', 'process'])) as ProcessCredentials;
}

/** SigV4-signed call with the given credentials: the credentials go to curl on stdin, never on the command line. */
export function signedCall(
  credentials: ProcessCredentials,
  service: string,
  method: string,
  url: string,
  options: { body?: string; headers?: Record<string, string> } = {},
): { status: number; body: string } {
  const lines = [`user = "${credentials.AccessKeyId}:${credentials.SecretAccessKey}"`];
  if (credentials.SessionToken) lines.push(`header = "x-amz-security-token: ${credentials.SessionToken}"`);
  const args = ['-s', '-S', '-w', '\n%{http_code}', '-X', method, '--aws-sigv4', `aws:amz:${region()}:${service}`, '--config', '-'];
  for (const [name, value] of Object.entries(options.headers ?? {})) args.push('-H', `${name}: ${value}`);
  // shortcut: the body travels in the curl config on stdin (`data-binary`), with the credentials, so no file holds it;
  // curl's config reads \" and \\ like JSON, and every body of the run is ASCII JSON.
  if (options.body !== undefined) lines.push(`data-binary = ${JSON.stringify(options.body)}`);
  args.push(url);
  const out = run('curl', args, { input: `${lines.join('\n')}\n` });
  const at = out.lastIndexOf('\n');
  return { status: Number(out.slice(at + 1)), body: out.slice(0, at) };
}

export interface AssumedRole { readonly credentials: ProcessCredentials }

/** Assumes a throwaway role; the credentials stay in memory. */
export function assumeRole(roleArn: string, sessionName: string): ProcessCredentials {
  const out = awsJson<{ Credentials: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string } }>(
    ['sts', 'assume-role', '--role-arn', roleArn, '--role-session-name', sessionName, '--duration-seconds', '3600']);
  return { AccessKeyId: out.Credentials.AccessKeyId, SecretAccessKey: out.Credentials.SecretAccessKey, SessionToken: out.Credentials.SessionToken };
}

/** Runs the AWS CLI with another set of credentials (environment only, for this one call). */
export function awsAs(credentials: ProcessCredentials, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey,
    AWS_SESSION_TOKEN: credentials.SessionToken ?? '',
  };
  delete env.AWS_PROFILE;
  try {
    const stdout = execFileSync('aws', [...args], { encoding: 'utf8', env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const e = error as { stderr?: string };
    return { ok: false, stdout: '', stderr: e.stderr ?? String(error) };
  }
}

/** The producer's `/platform/*` API. */
export class Platform {
  private credentials: ProcessCredentials | undefined;

  public constructor(private readonly apiUrl: string) {}

  public call(method: string, path: string, body?: unknown): { status: number; json: any } { // eslint-disable-line @typescript-eslint/no-explicit-any
    this.credentials ??= callerCredentials();
    const base = this.apiUrl.endsWith('/') ? this.apiUrl : `${this.apiUrl}/`;
    const result = signedCall(this.credentials, 'execute-api', method, `${base}${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    });
    let json: unknown = null;
    try { json = result.body === '' ? null : JSON.parse(result.body); } catch { json = null; }
    return { status: result.status, json };
  }

  /** Forget the credentials (they expire): the next call reads them again. */
  public refresh(): void {
    this.credentials = undefined;
  }
}

// -- Cognito token endpoint -------------------------------------------------

export interface ClientCredentials { readonly clientId: string; readonly clientSecret: string }

/** Reads a client's `{ client_id, client_secret }` document from Secrets Manager. */
export function readClientSecret(secretArn: string): ClientCredentials {
  const doc = JSON.parse(aws(['secretsmanager', 'get-secret-value', '--secret-id', secretArn, '--query', 'SecretString', '--output', 'text'])) as { client_id: string; client_secret: string };
  return { clientId: doc.client_id, clientSecret: doc.client_secret };
}

export interface TokenResponse {
  readonly status: number;
  readonly accessToken?: string;
  readonly error?: string;
  readonly description?: string;
  readonly scope?: string;
}

/** POST to the token endpoint with a client's credentials in the Basic header. */
export async function tokenRequest(endpoint: string, client: ClientCredentials, form: Record<string, string>): Promise<TokenResponse> {
  const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
  const response = await http(endpoint, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${basic}` },
    body: new URLSearchParams(form).toString(),
    timeoutMs: 20_000,
  });
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(response.text) as Record<string, unknown>; } catch { json = {}; }
  return {
    status: response.status,
    accessToken: typeof json.access_token === 'string' ? json.access_token : undefined,
    error: typeof json.error === 'string' ? json.error : undefined,
    description: typeof json.error_description === 'string' ? json.error_description : undefined,
    scope: typeof json.scope === 'string' ? json.scope : undefined,
  };
}

export const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

/** Subject token swapped for another, optionally with an actor token. `audience` and `scope` as given. */
export function exchangeForm(subject: string, options: { actor?: string; audience?: string; scope?: string } = {}): Record<string, string> {
  const form: Record<string, string> = { grant_type: TOKEN_EXCHANGE, subject_token: subject, subject_token_type: ACCESS_TOKEN_TYPE };
  if (options.actor !== undefined) {
    form.actor_token = options.actor;
    form.actor_token_type = ACCESS_TOKEN_TYPE;
  }
  if (options.audience !== undefined) form.audience = options.audience;
  if (options.scope !== undefined) form.scope = options.scope;
  return form;
}

// -- Logs -----------------------------------------------------------------------

/** The messages of a log group since a time that match a filter pattern. A failed query throws: an empty answer must mean "no lines". */
export function logLines(group: string, sinceMs: number, pattern?: string): string[] {
  const args = ['logs', 'filter-log-events', '--log-group-name', group, '--start-time', String(sinceMs), '--query', 'events[].message'];
  if (pattern !== undefined) args.push('--filter-pattern', pattern);
  const out = awsJson<string[] | null>(args);
  return out ?? [];
}
