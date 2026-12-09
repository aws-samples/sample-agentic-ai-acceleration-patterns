// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Pure helpers of the integration run: JWT shapes, the step recorder and the
 * secret scan. They hold no AWS call, so unit tests cover them
 * (test/integ/lib.test.ts). Nothing here prints a token: evidence strings are
 * written by the steps and name statuses, counts and claim names only.
 */

/**
 * A JWT as the run looks for it in a log: a header that starts `eyJ` (base64url
 * of `{"`), then two more segments, the third possibly empty (an unsigned
 * token). The `eyJ` start keeps host names such as `bedrock-agentcore.us-west-2.amazonaws.com` out.
 */
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const IS_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export type Claims = Record<string, unknown> & {
  sub?: string;
  jti?: string;
  client_id?: string;
  scope?: string;
  aud?: string | string[];
  exp?: number;
  act?: { sub?: string; client_id?: string };
};

export function isJwtShaped(value: string): boolean {
  return IS_JWT.test(value);
}

/** Every JWT-shaped substring of a text. */
export function findJwts(text: string): string[] {
  return text.match(JWT) ?? [];
}

/** The claims of a JWT, without checking the signature. Throws when it is not a JWT. */
export function decodeJwt(token: string): Claims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Claims;
}

export function scopesOf(claims: Claims): string[] {
  return typeof claims.scope === 'string' && claims.scope !== '' ? claims.scope.split(' ') : [];
}

/** A value that stands for a secret in a scan: the canary and every token or client secret the run held. */
export interface ScanResult {
  /** Which of the given secrets (by index) appear in the text. */
  readonly foundSecrets: number[];
  /** How many JWT-shaped substrings the text holds. */
  readonly jwtShaped: number;
}

/** Scans one text for exact secret values and for anything JWT-shaped. */
export function scanText(text: string, secrets: readonly string[]): ScanResult {
  const foundSecrets: number[] = [];
  secrets.forEach((secret, i) => {
    if (secret !== '' && text.includes(secret)) foundSecrets.push(i);
  });
  return { foundSecrets, jwtShaped: findJwts(text).length };
}

export type Verdict = 'PASS' | 'FAIL' | 'SKIP';

export interface StepRow {
  readonly step: string;
  readonly check: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

/**
 * Collects the rows of the step table. A check records PASS or FAIL and the run
 * goes on; only set-up that later steps cannot do without calls `fatal`. A deny
 * check is written with {@link Recorder.deny}, which fails when its positive
 * control did not pass in the same step (integration test outline, "Shape").
 */
export class Recorder {
  public readonly rows: StepRow[] = [];
  private currentStep = '-';
  private controls = new Map<string, boolean>();

  public step(id: string): void {
    this.currentStep = id;
    this.controls = new Map();
  }

  public get stepId(): string {
    return this.currentStep;
  }

  public pass(check: string, evidence = ''): void {
    this.rows.push({ step: this.currentStep, check, verdict: 'PASS', evidence });
  }

  public fail(check: string, evidence = ''): void {
    this.rows.push({ step: this.currentStep, check, verdict: 'FAIL', evidence });
  }

  public skip(check: string, why: string): void {
    this.rows.push({ step: this.currentStep, check, verdict: 'SKIP', evidence: why });
  }

  public expect(check: string, ok: boolean, evidence = ''): boolean {
    if (ok) this.pass(check, evidence); else this.fail(check, evidence);
    return ok;
  }

  /** Records a positive control. A later {@link deny} of the same step needs one that passed. */
  public control(check: string, ok: boolean, evidence = ''): boolean {
    this.controls.set(check, ok);
    return this.expect(`control: ${check}`, ok, evidence);
  }

  /** A deny check: a refusal counts only when this step has a passing control. */
  public deny(check: string, refused: boolean, evidence = ''): boolean {
    const hasControl = [...this.controls.values()].some((ok) => ok);
    if (!hasControl) {
      this.fail(check, `no passing positive control in step ${this.currentStep}: ${evidence}`);
      return false;
    }
    return this.expect(check, refused, evidence);
  }

  public get failures(): StepRow[] {
    return this.rows.filter((r) => r.verdict === 'FAIL');
  }

  /** The table, as tab-separated lines. */
  public table(): string {
    return this.rows.map((r) => [r.step, r.verdict, r.check, r.evidence.replace(/\s+/g, ' ').slice(0, 300)].join('\t')).join('\n');
  }
}

/** The names of the headers a text lists, lower-cased and sorted: used to compare header lists. */
export function headerNames(headers: Record<string, string>): string[] {
  return Object.keys(headers).map((h) => h.toLowerCase()).sort();
}

/** A string of n copies of a character, for header and body size cases. */
export function repeat(char: string, n: number): string {
  return char.repeat(n);
}

/** The response text of a gateway or interceptor, cut to what an evidence cell may hold. */
export function brief(text: string, max = 160): string {
  return text.replace(/\s+/g, ' ').replace(JWT, '[jwt]').slice(0, max);
}
