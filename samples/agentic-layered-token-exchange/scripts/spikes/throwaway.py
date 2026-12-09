# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""A throwaway stand-in for the tenant-identity ``shared-pool`` deployment.

The long-lived fixture is never touched. This builds, under the run prefix:

* a user pool configured like the fixture (Essentials plan, email sign-in,
  custom attributes ``tenantId`` and ``scopes``, a sign-in client with the
  admin password flow, no domain, no resource server, no OAuth flows);
* a registry table with the fixture's key layout;
* a trigger Lambda that runs the fixture's deployed trigger code unchanged
  (the zip is read from the fixture's function, read-only) against that table;
* one tenant (ACTIVE), a scope catalogue and one user granted one scope.

``down`` removes all of it.
"""
import io
import json
import random
import time
import urllib.request

import boto3

import common as c

ULID = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


class Env:
    pass


def _ulid():
    return random.choice("01234567") + "".join(random.choice(ULID) for _ in range(25))


def fixture_trigger_zip(pool_id):
    """The code of the fixture's trigger, read-only."""
    lam = boto3.client("lambda", c.REGION)
    arn = c.cip.describe_user_pool(UserPoolId=pool_id)["UserPool"]["LambdaConfig"]["PreTokenGenerationConfig"]["LambdaArn"]
    fn = lam.get_function(FunctionName=arn)
    with urllib.request.urlopen(fn["Code"]["Location"], timeout=60) as r:
        return r.read(), fn["Configuration"]


def up(fixture_pool_id):
    e = Env()
    iam = boto3.client("iam", c.REGION)
    lam = boto3.client("lambda", c.REGION)
    ddb = boto3.client("dynamodb", c.REGION)
    t0 = time.time()
    e.name = c.PREFIX
    e.scopes = [c.PREFIX + "/read", c.PREFIX + "/write"]
    e.tenant = _ulid()
    e.email = c.SIMULATOR_EMAIL
    tags = [{"Key": "Project", "Value": c.PREFIX}]
    code, conf = fixture_trigger_zip(fixture_pool_id)
    iam_role = iam.create_role(
        RoleName=e.name + "-trigger", Tags=tags,
        AssumeRolePolicyDocument=json.dumps({"Version": "2012-10-17", "Statement": [
            {"Effect": "Allow", "Principal": {"Service": "lambda.amazonaws.com"}, "Action": "sts:AssumeRole"}]}))["Role"]
    iam.attach_role_policy(RoleName=e.name + "-trigger",
                           PolicyArn="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole")
    ddb.create_table(
        TableName=e.name + "-registry", BillingMode="PAY_PER_REQUEST", Tags=tags,
        AttributeDefinitions=[{"AttributeName": "PK", "AttributeType": "S"}, {"AttributeName": "SK", "AttributeType": "S"},
                              {"AttributeName": "userPoolId", "AttributeType": "S"}],
        KeySchema=[{"AttributeName": "PK", "KeyType": "HASH"}, {"AttributeName": "SK", "KeyType": "RANGE"}],
        GlobalSecondaryIndexes=[{"IndexName": "byUserPoolId", "KeySchema": [{"AttributeName": "userPoolId", "KeyType": "HASH"}],
                                 "Projection": {"ProjectionType": "ALL"}}])
    ddb.get_waiter("table_exists").wait(TableName=e.name + "-registry")
    table_arn = ddb.describe_table(TableName=e.name + "-registry")["Table"]["TableArn"]
    iam.put_role_policy(RoleName=e.name + "-trigger", PolicyName="registry-read", PolicyDocument=json.dumps({
        "Version": "2012-10-17", "Statement": [{"Effect": "Allow",
            "Action": ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"],
            "Resource": [table_arn, table_arn + "/index/byUserPoolId"]}]}))
    time.sleep(12)  # IAM propagation
    fn = lam.create_function(
        FunctionName=e.name + "-trigger", Runtime=conf["Runtime"], Architectures=conf["Architectures"],
        Handler=conf["Handler"], Role=iam_role["Arn"], Code={"ZipFile": code}, MemorySize=conf["MemorySize"],
        Timeout=conf["Timeout"], Tags={"Project": c.PREFIX},
        Environment={"Variables": {"TOPOLOGY": "shared-pool", "TABLE_NAME": e.name + "-registry",
                                   "POOL_INDEX_NAME": "byUserPoolId"}})
    e.function = fn["FunctionName"]
    e.function_arn = fn["FunctionArn"]
    now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    for s in e.scopes:
        ddb.put_item(TableName=e.name + "-registry", Item={
            "PK": {"S": "SCOPE"}, "SK": {"S": s}, "name": {"S": s}, "owner": {"S": s.split("/")[0]}, "createdAt": {"S": now}})
    ddb.put_item(TableName=e.name + "-registry", Item={
        "PK": {"S": "TENANT#" + e.tenant}, "SK": {"S": "META"}, "tenantId": {"S": e.tenant}, "name": {"S": e.name},
        "status": {"S": "ACTIVE"}, "topology": {"S": "shared-pool"}, "scopes": {"L": [{"S": s} for s in e.scopes]},
        "createdAt": {"S": now}, "updatedAt": {"S": now}})
    pool = c.cip.create_user_pool(
        PoolName=e.name, UserPoolTier="ESSENTIALS", DeletionProtection="INACTIVE", UserPoolTags={"Project": c.PREFIX},
        UsernameAttributes=["email"], AutoVerifiedAttributes=["email"], MfaConfiguration="OFF",
        AdminCreateUserConfig={"AllowAdminCreateUserOnly": True},
        AccountRecoverySetting={"RecoveryMechanisms": [{"Priority": 1, "Name": "admin_only"}]},
        Policies={"PasswordPolicy": {"MinimumLength": 12, "RequireUppercase": True, "RequireLowercase": True,
                                     "RequireNumbers": True, "RequireSymbols": True},
                  "SignInPolicy": {"AllowedFirstAuthFactors": ["PASSWORD"]}},
        Schema=[{"Name": "tenantId", "AttributeDataType": "String", "Mutable": False,
                 "StringAttributeConstraints": {"MinLength": "26", "MaxLength": "26"}},
                {"Name": "scopes", "AttributeDataType": "String", "Mutable": True,
                 "StringAttributeConstraints": {"MaxLength": "2048"}}],
        LambdaConfig={"PreTokenGenerationConfig": {"LambdaVersion": "V2_0", "LambdaArn": e.function_arn}})["UserPool"]
    e.pool_id = pool["Id"]
    lam.add_permission(FunctionName=e.function, StatementId="cognito", Action="lambda:InvokeFunction",
                       Principal="cognito-idp.amazonaws.com", SourceArn=pool["Arn"])
    e.signin = c.cip.create_user_pool_client(
        UserPoolId=e.pool_id, ClientName=e.name + "-signin", GenerateSecret=False,
        ExplicitAuthFlows=["ALLOW_ADMIN_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"])["UserPoolClient"]["ClientId"]
    e.username = c.cip.admin_create_user(
        UserPoolId=e.pool_id, Username=e.email, MessageAction="SUPPRESS", UserAttributes=[
            {"Name": "email", "Value": e.email}, {"Name": "email_verified", "Value": "true"},
            {"Name": "custom:tenantId", "Value": e.tenant},
            {"Name": "custom:scopes", "Value": e.scopes[0]}])["User"]["Username"]
    c.cip.admin_set_user_password(UserPoolId=e.pool_id, Username=e.username, Password=c.PASSWORD, Permanent=True)
    e.up_seconds = round(time.time() - t0, 1)
    c.say("throwaway pool up in %.1f s" % e.up_seconds)
    return e


def signin_token(e):
    r = c.cip.admin_initiate_auth(UserPoolId=e.pool_id, ClientId=e.signin, AuthFlow="ADMIN_USER_PASSWORD_AUTH",
                                  AuthParameters={"USERNAME": e.username, "PASSWORD": c.PASSWORD})
    return r["AuthenticationResult"]["AccessToken"]


def trigger_log_lines(e, since_ms, pattern):
    logs = boto3.client("logs", c.REGION)
    try:
        return [x["message"][:500] for x in logs.filter_log_events(
            logGroupName="/aws/lambda/" + e.function, startTime=since_ms, filterPattern=pattern)["events"]]
    except logs.exceptions.ResourceNotFoundException:
        return []


def down(e):
    """Remove everything `up` made. Never raises on a missing piece."""
    t0 = time.time()
    iam = boto3.client("iam", c.REGION)
    lam = boto3.client("lambda", c.REGION)
    ddb = boto3.client("dynamodb", c.REGION)
    logs = boto3.client("logs", c.REGION)
    pid = getattr(e, "pool_id", None)
    # The function's last log lines arrive seconds late and re-create a deleted
    # group, so the group is deleted once the function is gone and has drained.
    late_log_group = lambda: (time.sleep(25), logs.delete_log_group(logGroupName="/aws/lambda/" + e.name + "-trigger"))
    if pid:
        try:
            dom = c.cip.describe_user_pool(UserPoolId=pid)["UserPool"].get("Domain")
            if dom:
                c.cip.delete_user_pool_domain(UserPoolId=pid, Domain=dom)
        except c.ClientError:
            pass
        try:
            c.cip.delete_user_pool(UserPoolId=pid)
        except c.ClientError as x:
            c.say("delete pool: %s" % x)
    for fn, call in (
            ("lambda", lambda: lam.delete_function(FunctionName=e.name + "-trigger")),
            ("table", lambda: ddb.delete_table(TableName=e.name + "-registry")),
            ("role policy", lambda: iam.delete_role_policy(RoleName=e.name + "-trigger", PolicyName="registry-read")),
            ("role attach", lambda: iam.detach_role_policy(
                RoleName=e.name + "-trigger",
                PolicyArn="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole")),
            ("role", lambda: iam.delete_role(RoleName=e.name + "-trigger")),
            ("log group", late_log_group)):
        try:
            call()
        except Exception as x:  # a missing piece is fine; a real failure shows in leftovers()
            c.say("down %s: %s" % (fn, str(x)[:120]))
    e.down_seconds = round(time.time() - t0, 1)
    c.say("throwaway pool down in %.1f s" % e.down_seconds)


def leftovers():
    """Anything carrying the run prefix, in every service the spikes touch."""
    found = []
    for page in c.cip.get_paginator("list_user_pools").paginate(MaxResults=60):
        found += ["pool " + p["Name"] for p in page["UserPools"] if p["Name"].startswith(c.PREFIX)]
    lam = boto3.client("lambda", c.REGION)
    for page in lam.get_paginator("list_functions").paginate():
        found += ["lambda " + f["FunctionName"] for f in page["Functions"] if f["FunctionName"].startswith(c.PREFIX)]
    ddb = boto3.client("dynamodb", c.REGION)
    for page in ddb.get_paginator("list_tables").paginate():
        found += ["table " + t for t in page["TableNames"] if t.startswith(c.PREFIX)]
    iam = boto3.client("iam", c.REGION)
    for page in iam.get_paginator("list_roles").paginate():
        found += ["role " + r["RoleName"] for r in page["Roles"] if r["RoleName"].startswith(c.PREFIX)]
    logs = boto3.client("logs", c.REGION)
    for page in logs.get_paginator("describe_log_groups").paginate(logGroupNamePrefix="/aws/lambda/" + c.PREFIX):
        found += ["log group " + g["logGroupName"] for g in page["logGroups"]]
    return found
