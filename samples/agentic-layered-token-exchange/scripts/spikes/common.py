# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Helpers shared by the design spikes. Test code, not part of the sample.

Everything a spike adds carries one run prefix (``lte-spike-<run id>``) and is
removed at the end. Ids come from the environment, from STS or from the
published ``tenant-identity`` parameters; nothing is written into this file.

Environment:
  AWS_REGION        Region of the pool (default eu-central-1).
  LTE_SPIKE_RUN_ID  Run id, lowercase letters and digits (default: random).
  LTE_SPIKE_OUT     Directory for raw output, outside the repository.
"""
import base64
import hashlib
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import boto3
from botocore import UNSIGNED
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.config import Config
from botocore.exceptions import ClientError

REGION = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "eu-central-1"
RUN_ID = os.environ.get("LTE_SPIKE_RUN_ID") or uuid.uuid4().hex[:6]
PREFIX = "lte-spike-" + RUN_ID
OUT = os.environ.get("LTE_SPIKE_OUT") or os.path.join(os.getcwd(), "out-" + RUN_ID)
PASSWORD = "Lte-Spike-" + hashlib.sha256(RUN_ID.encode()).hexdigest()[:10] + "-Pw1!"
SIMULATOR_EMAIL = "success+%s@simulator.amazonses.com" % RUN_ID
AT = "urn:ietf:params:oauth:token-type:access_token"

os.makedirs(OUT, exist_ok=True)
cip = boto3.client("cognito-idp", REGION)
cip_unsigned = boto3.client("cognito-idp", REGION, config=Config(signature_version=UNSIGNED))
ssm = boto3.client("ssm", REGION)
_T0 = time.time()


def say(msg):
    """Print and append to the raw output file of this spike."""
    line = "[%6.1fs] %s" % (time.time() - _T0, msg)
    print(line, flush=True)
    with open(os.path.join(OUT, "raw.txt"), "a") as f:
        f.write(line + "\n")


def decode(token):
    p = token.split(".")[1]
    p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))


def account_id():
    return boto3.client("sts", REGION).get_caller_identity()["Account"]


def pool():
    """The consumed pool, read from the parameters tenant-identity publishes."""
    prefix = "/application-plane/shared/identity/"
    values = {}
    for p in ssm.get_parameters_by_path(Path=prefix)["Parameters"]:
        values[p["Name"][len(prefix):]] = p["Value"]
    if values.get("topology") != "shared-pool":
        raise SystemExit("blocked: the shared-pool deployment is not published here")
    api = values["apiUrl"]
    values["apiUrl"] = api if api.endswith("/") else api + "/"
    cip.describe_user_pool(UserPoolId=values["userPoolId"])  # fails if missing
    return values


def platform(api_url, method, path, body=None):
    """SigV4-signed call to the /platform/* API. Returns (status, json)."""
    if path.startswith("platform/scopes/"):  # a scope name holds a slash: one path segment
        path = "platform/scopes/" + urllib.parse.quote(path[len("platform/scopes/"):], safe="")
    creds = boto3.Session().get_credentials().get_frozen_credentials()
    data = json.dumps(body).encode() if body is not None else None
    req = AWSRequest(method=method, url=api_url + path, data=data,
                     headers={"Content-Type": "application/json"} if data else {})
    SigV4Auth(creds, "execute-api", REGION).add_auth(req)
    r = urllib.request.Request(req.url, data=data, method=method, headers=dict(req.headers.items()))
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, {"raw": raw.decode()[:300]}


def derive(client_id, secret, subject, actor=None, **kw):
    """GetDerivedToken. Returns (ok, response or error, seconds)."""
    args = dict(ClientId=client_id, ClientSecret=secret, SubjectToken=subject, SubjectTokenType="ACCESS_TOKEN")
    if actor:
        args.update(ActorToken=actor, ActorTokenType="ACCESS_TOKEN")
    args.update(kw)
    t = time.time()
    try:
        r = cip_unsigned.get_derived_token(**args)
        r.pop("ResponseMetadata", None)
        return True, r, time.time() - t
    except ClientError as e:
        return False, {"code": e.response["Error"]["Code"], "message": e.response["Error"]["Message"]}, time.time() - t


def client_credentials(domain, client_id, secret, scope):
    """Client-credentials grant at the managed login domain (the actor token)."""
    url = "https://%s.auth.%s.amazoncognito.com/oauth2/token" % (domain, REGION)
    cred = base64.b64encode(("%s:%s" % (client_id, secret)).encode()).decode()
    body = ("grant_type=client_credentials&scope=" + scope.replace("/", "%2F").replace(" ", "+")).encode()
    req = urllib.request.Request(url, data=body, headers={
        "Authorization": "Basic " + cred, "Content-Type": "application/x-www-form-urlencoded"})
    return json.load(urllib.request.urlopen(req, timeout=15))["access_token"]


def make_client(pool_id, name, scopes, flows, secret=True, minutes=60):
    """An app client with the OAuth code flow (the exchange needs an OAuth-enabled client)."""
    kw = dict(UserPoolId=pool_id, ClientName=name, GenerateSecret=secret, ExplicitAuthFlows=flows,
              AccessTokenValidity=minutes, IdTokenValidity=minutes,
              TokenValidityUnits={"AccessToken": "minutes", "IdToken": "minutes"},
              AllowedOAuthFlowsUserPoolClient=True, AllowedOAuthFlows=["code"],
              AllowedOAuthScopes=scopes, SupportedIdentityProviders=["COGNITO"],
              CallbackURLs=["https://example.com/callback"])
    c = cip.create_user_pool_client(**kw)["UserPoolClient"]
    return {"id": c["ClientId"], "secret": c.get("ClientSecret")}


def make_agent_client(pool_id, name, scope):
    """A client-credentials client: the actor's own identity."""
    c = cip.create_user_pool_client(
        UserPoolId=pool_id, ClientName=name, GenerateSecret=True,
        ExplicitAuthFlows=["ALLOW_REFRESH_TOKEN_AUTH"], AllowedOAuthFlowsUserPoolClient=True,
        AllowedOAuthFlows=["client_credentials"], AllowedOAuthScopes=[scope],
        SupportedIdentityProviders=["COGNITO"])["UserPoolClient"]
    return {"id": c["ClientId"], "secret": c.get("ClientSecret")}


def snapshot(pool_id, api_url=None):
    """What a pool looks like, with the volatile fields removed, for a before/after diff."""
    p = cip.describe_user_pool(UserPoolId=pool_id)["UserPool"]
    for k in ("LastModifiedDate", "EstimatedNumberOfUsers", "CreationDate"):
        p.pop(k, None)
    clients = []
    for page in cip.get_paginator("list_user_pool_clients").paginate(UserPoolId=pool_id):
        for c in page["UserPoolClients"]:
            d = cip.describe_user_pool_client(UserPoolId=pool_id, ClientId=c["ClientId"])["UserPoolClient"]
            for k in ("LastModifiedDate", "CreationDate", "ClientSecret"):
                d.pop(k, None)
            clients.append(d)
    servers = []
    token = None
    while True:
        kw = dict(UserPoolId=pool_id, MaxResults=50)
        if token:
            kw["NextToken"] = token
        r = cip.list_resource_servers(**kw)
        servers += r["ResourceServers"]
        token = r.get("NextToken")
        if not token:
            break
    snap = {"pool": p, "clients": sorted(clients, key=lambda c: c["ClientId"]),
            "resourceServers": sorted(servers, key=lambda s: s["Identifier"])}
    if api_url:
        s, scopes = platform(api_url, "GET", "platform/scopes")
        if s != 200:
            raise SystemExit("blocked: ListScopes answered %s" % s)
        snap["catalogue"] = sorted(json.dumps(x, sort_keys=True) for x in scopes.get("scopes", []))
    return json.loads(json.dumps(snap, default=str, sort_keys=True))


def diff(a, b, path=""):
    """Paths where two JSON values differ."""
    if type(a) is not type(b):
        return [path or "/"]
    if isinstance(a, dict):
        out = []
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b:
                out.append(path + "/" + k)
            else:
                out += diff(a[k], b[k], path + "/" + k)
        return out
    if isinstance(a, list):
        if len(a) != len(b):
            return [path or "/"]
        out = []
        for i, (x, y) in enumerate(zip(a, b)):
            out += diff(x, y, "%s[%d]" % (path, i))
        return out
    return [] if a == b else [path]


def save(name, obj):
    with open(os.path.join(OUT, name), "w") as f:
        json.dump(obj, f, indent=1, sort_keys=True, default=str)
