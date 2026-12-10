// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The demo agent (spec R-8): no model call. It takes
// `{ "calls": [ { "tool": "<name>", "arguments": { ... } } ] }`, calls each tool
// through the tool gateway with the hop-1 token as bearer and its own token in
// `x-agent-token`, and returns `{ "results": [ { tool, status, output?, reason? } ] }`.
//
// It treats the two token headers as opaque data: it does not verify them (the
// tool gateway does), it never returns one and it never writes one to a log. Its
// log line holds header names, the session id and, for each token header, how
// many times it arrived and whether it has the shape of a JWT, so a run can show
// that a value the client forged did not arrive.

'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

const USER_TOKEN = 'x-amzn-bedrock-agentcore-runtime-custom-user-token';
const AGENT_TOKEN = 'x-amzn-bedrock-agentcore-runtime-custom-agent-token';
const SESSION = 'x-amzn-bedrock-agentcore-runtime-session-id';
const USER_ID = 'x-amzn-bedrock-agentcore-runtime-user-id';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CALLS = 20;
const MAX_STREAM_EVENTS = 60;
const MAX_STREAM_INTERVAL_MS = 10000;

// Per-session state, for the tests (integration step 21). A Runtime session is one
// microVM, so the id made at the first request is the session's. An id made at import
// would be the same in every microVM: the image is snapshotted before any session (S-6).
const session = { id: null, calls: 0 };
function countCall() {
  session.calls += 1;
  // Node caches entropy for randomUUID, and a microVM restored from the snapshot starts with the same cache, so
  // the first full integration run saw one id in two sessions. The id skips the cache and adds the first call's
  // high-resolution time, which differs between microVMs.
  if (session.id === null) session.id = `${crypto.randomUUID({ disableEntropyCache: true })}-${process.hrtime.bigint().toString(36)}`;
}
const JWT_SHAPE = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const IS_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/** How many times a header name arrived, whatever the case, from the raw header list. */
function countHeader(req, name) {
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : null;
  if (raw === null) return req.headers[name] === undefined ? 0 : 1;
  let n = 0;
  for (let i = 0; i < raw.length; i += 2) if (String(raw[i]).toLowerCase() === name) n += 1;
  return n;
}

/** What the log line says about one token header: a count and a shape, never the value. */
function describeToken(req, name) {
  const value = req.headers[name];
  return { count: countHeader(req, name), jwtShape: typeof value === 'string' && IS_JWT.test(value) };
}

function describeRequest(req) {
  const session = req.headers[SESSION];
  return {
    headers: Object.keys(req.headers).sort(),
    session: typeof session === 'string' ? session : null,
    userIdPresent: typeof req.headers[USER_ID] === 'string',
    userToken: describeToken(req, USER_TOKEN),
    agentToken: describeToken(req, AGENT_TOKEN),
  };
}

/** The one value of a token header, or undefined when it is absent or repeated. */
function singleToken(req, name) {
  const value = req.headers[name];
  return countHeader(req, name) === 1 && typeof value === 'string' && value !== '' ? value : undefined;
}

/** Removes anything that has the shape of a token, and each exact token value, from a text. */
function scrub(text, tokens) {
  let out = text.replace(JWT_SHAPE, '[redacted]');
  for (const token of tokens) if (token) out = out.split(token).join('[redacted]');
  return out;
}

function send(res, status, body, tokens) {
  const text = scrub(JSON.stringify(body), tokens);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

/** Parses and checks the request body; returns the calls, or a message for a 400. */
function parseCalls(text, tools) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { error: 'the body is not JSON' };
  }
  // Test mode: a stream of events on a schedule (integration step 23). It calls no tool.
  if (body && body.stream !== undefined) {
    const { events, intervalMs } = body.stream || {};
    if (!Number.isInteger(events) || events < 1 || events > MAX_STREAM_EVENTS || !Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > MAX_STREAM_INTERVAL_MS) {
      return { error: `stream needs events from 1 to ${MAX_STREAM_EVENTS} and intervalMs from 0 to ${MAX_STREAM_INTERVAL_MS}` };
    }
    return { stream: { events, intervalMs } };
  }
  const calls = body && body.calls;
  if (!Array.isArray(calls) || calls.length > MAX_CALLS) return { error: `calls must be a list of at most ${MAX_CALLS}` };
  for (const call of calls) {
    if (!call || typeof call.tool !== 'string') return { error: 'every call needs a tool name' };
    if (!tools.includes(call.tool)) return { error: 'unknown tool' };
    if (call.arguments !== undefined && (call.arguments === null || typeof call.arguments !== 'object' || Array.isArray(call.arguments))) {
      return { error: 'arguments must be an object' };
    }
  }
  return { calls, report: body.report };
}

/**
 * Test mode: the events of a stream, one every `intervalMs`, as one JSON object
 * per line, then the end of the response (integration step 23).
 */
function streamEvents(res, stream) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  const started = Date.now();
  let sent = 0;
  let timer;
  // A client that hangs up stops the timers.
  res.on('close', () => clearTimeout(timer));
  const tick = () => {
    sent += 1;
    res.write(`${JSON.stringify({ event: sent, atMs: Date.now() - started })}\n`);
    if (sent >= stream.events) res.end();
    else timer = setTimeout(tick, stream.intervalMs);
  };
  timer = setTimeout(tick, stream.intervalMs);
}

async function callTool(options, call, userToken, agentToken) {
  if (userToken === undefined || agentToken === undefined) return { tool: call.tool, status: 'refused', reason: 'no token' };
  try {
    const response = await options.fetch(options.toolGatewayUrl, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${userToken}`,
        'x-agent-token': agentToken,
        'content-type': 'application/json',
        'accept': 'application/json',
      },
      // The gateway lists a tool as `<target>___<name>` and refuses the bare declared name.
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: (options.listedNames || {})[call.tool] || call.tool, arguments: call.arguments || {} } }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { tool: call.tool, status: 'refused', reason: `tool gateway status ${response.status}` };
    const payload = await response.json();
    if (payload && payload.error) {
      return { tool: call.tool, status: 'refused', reason: String(payload.error.message || 'refused').slice(0, 200) };
    }
    return { tool: call.tool, status: 'ok', output: payload ? payload.result : undefined };
  } catch (error) {
    // The error class and code only, never its message (a message could hold a value).
    process.stdout.write(`${JSON.stringify({ event: 'tool-call-failed', name: error && error.name, code: error && error.cause && error.cause.code })}\n`);
    return { tool: call.tool, status: 'refused', reason: 'tool gateway unreachable' };
  }
}

/**
 * The request handler. `options.tools` are the names the agent may call,
 * `options.toolGatewayUrl` the tool gateway's MCP endpoint, `options.fetch` the
 * HTTP client (a test passes a double).
 */
function createHandler(options) {
  return function handle(req, res) {
    if (req.method === 'GET' && req.url === '/ping') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'Healthy' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/invocations') {
      countCall();
      process.stdout.write(`${JSON.stringify({ event: 'invocation', ...describeRequest(req) })}\n`);
      const userToken = singleToken(req, USER_TOKEN);
      const agentToken = singleToken(req, AGENT_TOKEN);
      const tokens = [userToken, agentToken];
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) tooBig = true;
        else chunks.push(chunk);
      });
      req.on('end', async () => {
        try {
          if (tooBig) return send(res, 400, { error: 'the body is too large' }, tokens);
          const parsed = parseCalls(Buffer.concat(chunks).toString('utf8'), options.tools);
          if (parsed.error !== undefined) return send(res, 400, { error: parsed.error }, tokens);
          if (parsed.stream !== undefined) return streamEvents(res, parsed.stream);
          const results = [];
          for (const call of parsed.calls) results.push(await callTool(options, call, userToken, agentToken));
          // `report: "session"` adds the session's id and call counter to the answer (a test mode).
          return send(res, 200, parsed.report === 'session' ? { results, session: { id: session.id, calls: session.calls } } : { results }, tokens);
        } catch {
          // Never a rejection that stops the process, and never the error text (it could hold a value).
          return send(res, 500, { error: 'internal error' }, tokens);
        }
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  };
}

module.exports = { createHandler, describeRequest, scrub };

if (require.main === module) {
  const handle = createHandler({
    tools: JSON.parse(process.env.TOOLS || '[]'),
    toolGatewayUrl: process.env.TOOL_GATEWAY_URL || '',
    listedNames: JSON.parse(process.env.TOOL_NAMES || '{}'),
    fetch: globalThis.fetch,
  });
  http.createServer(handle).listen(8080, '0.0.0.0');
}
