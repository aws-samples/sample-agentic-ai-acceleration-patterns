# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Spike S-2: what must be added to a tenant-identity shared-pool deployment for
the exchange to work, and does removing it leave the pool as found?

On the throwaway stand-in (``throwaway.py``) it adds a managed login domain
version 2, one resource server, one agent client (client credentials), one
delegation-only exchanging client and one impersonation-only exchanging client;
proves a delegation exchange with an actor token works; removes everything;
and diffs a describe of the pool, its clients and its resource servers before
and after. It also records which pieces the exchange does not need.

The long-lived fixture is read only (its description is diffed before and after).

Run: LTE_SPIKE_OUT=<dir outside the repo> python3 s2_add_and_remove.py
"""
import json
import time

import common as c
import throwaway as t


def main():
    c.say("account verified (%s...), prefix %s" % (c.account_id()[:3], c.PREFIX))
    fixture = c.pool()
    fx_before = c.snapshot(fixture["userPoolId"])
    answer = {"fixture_has_domain": bool(fx_before["pool"].get("Domain")),
              "fixture_resource_servers": len(fx_before["resourceServers"])}
    e = None
    try:
        e = t.up(fixture["userPoolId"])
        before = c.snapshot(e.pool_id)
        c.save("s2-before.json", before)
        subject = t.signin_token(e)
        tools = e.scopes
        t0 = time.time()
        c.cip.create_resource_server(UserPoolId=e.pool_id, Identifier=c.PREFIX, Name=c.PREFIX, Scopes=[
            {"ScopeName": n, "ScopeDescription": "spike"} for n in ("read", "write", "invoke")])
        xi = c.make_client(e.pool_id, c.PREFIX + "-xi", tools, ["ALLOW_TOKEN_EXCHANGE_IMPERSONATION"])
        xd = c.make_client(e.pool_id, c.PREFIX + "-xd", tools, ["ALLOW_TOKEN_EXCHANGE_DELEGATION"])
        agent = c.make_agent_client(e.pool_id, c.PREFIX + "-agent", c.PREFIX + "/invoke")
        answer["add_clients_and_server_seconds"] = round(time.time() - t0, 1)

        # Without a domain: impersonation works, an actor token cannot be minted.
        ok, r, _ = c.derive(xi["id"], xi["secret"], subject, Scopes=[tools[0]], Audiences=[c.PREFIX])
        answer["impersonation_exchange_without_domain"] = ok
        c.say("impersonation exchange with no domain: ok=%s" % ok)

        t1 = time.time()
        c.cip.create_user_pool_domain(UserPoolId=e.pool_id, Domain=c.PREFIX, ManagedLoginVersion=2)
        answer["domain_create_seconds"] = round(time.time() - t1, 1)
        actor = None
        # No lookup of the new host name before it exists: a resolver caches the
        # "no such name" answer, and the later lookups then keep failing.
        time.sleep(90)
        for _ in range(12):
            try:
                actor = c.client_credentials(c.PREFIX, agent["id"], agent["secret"], c.PREFIX + "/invoke")
                break
            except Exception as x:
                dd = c.cip.describe_user_pool_domain(Domain=c.PREFIX)["DomainDescription"]
                c.say("actor token not yet: %s; domain status %s, managed login version %s, distribution %s" % (
                    str(x)[:60], dd.get("Status"), dd.get("ManagedLoginVersion"), dd.get("CloudFrontDistribution")))
                time.sleep(10)
        answer["domain_ready_seconds"] = round(time.time() - t1, 1)
        answer["actor_token_minted"] = actor is not None
        if actor:
            ok, r, _ = c.derive(xd["id"], xd["secret"], subject, actor=actor, Scopes=[tools[0]], Audiences=[c.PREFIX])
            answer["delegation_exchange_with_actor"] = ok
            if ok:
                ec = c.decode(r["IssuedToken"])
                answer["act_names_agent"] = (ec.get("act") or {}).get("client_id") == agent["id"]
                answer["tenant_id_kept"] = ec.get("tenant_id") == e.tenant
            else:
                c.say("delegation exchange: %s" % json.dumps(r))
            ok, r, _ = c.derive(xd["id"], xd["secret"], subject, Scopes=[tools[0]], Audiences=[c.PREFIX])
            answer["delegation_client_refuses_no_actor"] = not ok
        during = c.snapshot(e.pool_id)
        c.save("s2-during.json", during)
        answer["added_visible"] = len(during["clients"]) == len(before["clients"]) + 3 and \
            len(during["resourceServers"]) == 1 and bool(during["pool"].get("Domain"))

        t2 = time.time()
        for cl in (xi, xd, agent):
            c.cip.delete_user_pool_client(UserPoolId=e.pool_id, ClientId=cl["id"])
        c.cip.delete_resource_server(UserPoolId=e.pool_id, Identifier=c.PREFIX)
        c.cip.delete_user_pool_domain(UserPoolId=e.pool_id, Domain=c.PREFIX)
        answer["remove_seconds"] = round(time.time() - t2, 1)
        after = c.snapshot(e.pool_id)
        c.save("s2-after.json", after)
        d = c.diff(before, after)
        answer["diff_paths"] = d
        answer["pool_left_as_found"] = not d
        c.say("diff before/after removal: %s" % (d or "none"))
    finally:
        if e:
            t.down(e)
            answer["up_seconds"], answer["down_seconds"] = e.up_seconds, getattr(e, "down_seconds", None)
    time.sleep(5)
    answer["leftovers"] = t.leftovers()
    answer["fixture_unchanged"] = not c.diff(fx_before, c.snapshot(fixture["userPoolId"]))
    c.save("s2-answer.json", answer)
    c.say("S-2 answer: %s" % json.dumps(answer))


if __name__ == "__main__":
    main()
