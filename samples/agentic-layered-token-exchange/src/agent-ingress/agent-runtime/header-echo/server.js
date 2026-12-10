// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The placeholder Runtime of the smoke deploy: a header-echo and logging image.
// Per call it logs, as one JSON line, the names of the headers it received and
// the session id, and answers with the same two facts. It never logs or returns
// a header value other than the session id, so a token that reaches it is not
// written anywhere. The demo agent replaces it in the construct.

'use strict';

const http = require('node:http');

const SESSION_HEADER = 'x-amzn-bedrock-agentcore-runtime-session-id';

// The header names, sorted, and the session id: the only two facts it reports.
function describeRequest(req) {
  const names = Object.keys(req.headers).sort();
  const session = req.headers[SESSION_HEADER];
  return { headers: names, session: typeof session === 'string' ? session : null };
}

function handle(req, res) {
  if (req.method === 'GET' && req.url === '/ping') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'Healthy' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/invocations') {
    const seen = describeRequest(req);
    process.stdout.write(`${JSON.stringify({ event: 'invocation', ...seen })}\n`);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(seen));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
}

module.exports = { handle, describeRequest };

if (require.main === module) {
  http.createServer(handle).listen(8080, '0.0.0.0');
}
