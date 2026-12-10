# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Spike S-1: does the tenant-identity trigger work on an exchange?

On a throwaway stand-in for the ``shared-pool`` deployment (``throwaway.py``,
the fixture's trigger code unchanged), does the pre token generation trigger
run on TokenGeneration_TokenExchange and keep tenant_id, and does a scope
granted to the user (the ``custom:scopes`` attribute the /platform/* API
writes) count as held by the subject token in an exchange?

The long-lived fixture is read only: its trigger code is copied and its
description is diffed before and after.

Run: LTE_SPIKE_OUT=<dir outside the repo> python3 s1_shared_pool_trigger.py
"""
import json
import time

import common as c
import throwaway as t


def main():
    c.say("account verified (%s...), prefix %s" % (c.account_id()[:3], c.PREFIX))
    fixture = c.pool()
    fx_before = c.snapshot(fixture["userPoolId"])
    answer = {}
    e = None
    try:
        e = t.up(fixture["userPoolId"])
        answer["trigger_event_version"] = "V2_0"
        c.cip.create_resource_server(UserPoolId=e.pool_id, Identifier=c.PREFIX, Name=c.PREFIX, Scopes=[
            {"ScopeName": s.split("/")[1], "ScopeDescription": "spike"} for s in e.scopes])
        client = c.make_client(e.pool_id, c.PREFIX + "-xi", e.scopes, ["ALLOW_TOKEN_EXCHANGE_IMPERSONATION"])

        subject = t.signin_token(e)
        sc = c.decode(subject)
        c.say("sign-in token claims: %s" % json.dumps({k: sc.get(k) for k in ("tenant_id", "tenants", "scope")}))
        started = int(time.time() * 1000)
        ok, r, _ = c.derive(client["id"], client["secret"], subject, Scopes=[e.scopes[0]], Audiences=[c.PREFIX])
        c.say("exchange of the granted scope: ok=%s" % ok)
        answer["granted_scope_in_signin_token"] = e.scopes[0] in sc.get("scope", "").split()
        answer["exchange_granted_ok"] = ok
        if ok:
            ec = c.decode(r["IssuedToken"])
            c.save("s1-exchanged-claims.json", ec)
            answer["exchanged_tenant_id_is_the_tenant"] = ec.get("tenant_id") == e.tenant
            answer["exchanged_tenant_id_is_one_string"] = isinstance(ec.get("tenant_id"), str) and "tenants" not in ec
            answer["exchanged_scope"] = ec.get("scope")
        ok2, r2, _ = c.derive(client["id"], client["secret"], subject, Scopes=[e.scopes[1]], Audiences=[c.PREFIX])
        c.say("exchange of an entitled scope the user was not granted: ok=%s %s" % (ok2, "" if ok2 else json.dumps(r2)))
        answer["entitled_not_granted_refused"] = not ok2
        time.sleep(15)  # log delivery
        lines = t.trigger_log_lines(e, started, '"TokenGeneration_TokenExchange"')
        answer["trigger_ran_on_exchange"] = len(lines) > 0
        c.save("s1-trigger-log-lines.json", lines)
        c.say("trigger log lines for the exchange source: %d" % len(lines))
    finally:
        if e:
            t.down(e)
            answer["up_seconds"], answer["down_seconds"] = e.up_seconds, getattr(e, "down_seconds", None)
    time.sleep(5)
    answer["leftovers"] = t.leftovers()
    answer["fixture_unchanged"] = not c.diff(fx_before, c.snapshot(fixture["userPoolId"]))
    answer["yes"] = bool(answer.get("trigger_ran_on_exchange") and answer.get("exchanged_tenant_id_is_the_tenant")
                         and answer.get("exchange_granted_ok") and answer.get("entitled_not_granted_refused"))
    c.save("s1-answer.json", answer)
    c.say("S-1 answer: %s" % json.dumps(answer))


if __name__ == "__main__":
    main()
