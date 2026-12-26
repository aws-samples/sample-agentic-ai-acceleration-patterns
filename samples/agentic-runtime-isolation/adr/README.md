<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Architecture decision records

| Number | Title | Status | Amends / Amended by | Date |
|---|---|---|---|---|
| [0001](./0001-enforce-runtime-isolation-at-an-ingress-the-backend-alone-trusts.md) | Enforce runtime isolation at an ingress the backend alone trusts | Accepted | - | 2026-10-26 |
| [0002](./0002-derive-the-session-id-from-validated-claims.md) | Derive the session id from validated tenant and user claims | Accepted | - | 2026-10-26 |
| [0003](./0003-ship-a-construct-with-ingress-as-a-deploy-time-choice.md) | Ship one construct with the ingress as a deploy-time choice | Accepted | Amended by ADR-0024 | 2026-10-26 |
| [0004](./0004-use-tenant-identity-shared-pool-as-the-identity-provider.md) | Use tenant-identity `shared-pool` as the identity provider, read from its parameters | Accepted | Amended by ADR-0038 | 2026-10-26 |
| [0005](./0005-make-scope-checks-optional-and-enforce-them-at-ingress.md) | Make scope checks optional and enforce them at ingress | Accepted | Amended by ADR-0025, ADR-0030 | 2026-10-26 |
| [0006](./0006-forward-the-user-token-only-on-opt-in-in-a-custom-header.md) | Forward the user token only on opt-in, in a Runtime custom header | Superseded by ADR-0031 | - | 2026-10-26 |
| [0007](./0007-downscope-by-requiring-a-narrowed-bearer-token.md) | Downscope by requiring a narrowed bearer token, not by exchanging at ingress | Superseded by ADR-0031 | - | 2026-10-26 |
| [0008](./0008-give-the-agent-a-role-with-no-tenant-data.md) | Give the agent an execution role with no tenant-scoped permission | Accepted | Amended by ADR-0018, ADR-0026 | 2026-10-26 |
| [0009](./0009-choose-the-default-ingress-by-measurement.md) | Choose the recommended ingress by measurement, after security parity | Accepted | Amended by ADR-0029 | 2026-10-26 |
| [0010](./0010-declare-the-runtime-gateway-target-with-a-raw-override.md) | Declare the Gateway's Runtime target with a typed raw override | Accepted | Amended by [pin-each-agent-to-a-named-runtime-endpoint](./pin-each-agent-to-a-named-runtime-endpoint.md) | 2026-10-26 |
| [0011](./0011-model-the-compute-service-as-a-backend-agentcore-first.md) | Model the compute service as a backend, with AgentCore Runtime first | Accepted | Amended by ADR-0024, ADR-0032, ADR-0050 | 2026-10-26 |
| [0012](./0012-vend-tenant-scoped-credentials-at-ingress-and-forward-them.md) | Vend tenant-scoped credentials at the ingress and forward them to the backend | Accepted | Amended by ADR-0018 | 2026-10-26 |
| [0013](./0013-make-session-mapping-an-optional-module.md) | Make session mapping an optional module; a fresh unit per request by default | Accepted | Amended by ADR-0024, ADR-0039 | 2026-10-26 |
| [0014](./0014-accept-the-production-hardening-cdk-nag-findings.md) | Accept the production-hardening cdk-nag findings in the sample | Accepted | - | 2026-10-26 |
| [0015](./0015-verify-the-token-at-every-ingress-stage.md) | Verify the token at every ingress stage, not only at the gateway | Accepted | Amended by ADR-0023, ADR-0043 | 2026-10-26 |
| [0016](./0016-break-the-tenant-role-trust-cycle-with-a-lazy-caller-arn.md) | Break the tenant-role trust cycle in the demo with a lazy caller ARN | Accepted | - | 2026-10-26 |
| [0017](./0017-meter-pooled-cost-per-tenant-at-the-ingress.md) | Meter pooled cost per tenant at the ingress, with the agent reporting usage | Accepted | Amended by ADR-0018, ADR-0021 | 2026-10-26 |
| [0018](./0018-always-vend-tenant-credentials-and-attribute-model-cost-by-iam-principal.md) | Always vend tenant credentials, and attribute model cost by IAM principal | Accepted | Amends ADR-0008, ADR-0012, ADR-0017 | 2026-10-26 |
| [0019](./0019-teardown-leaves-no-log-group.md) | Teardown leaves no log group: own the execution log group and drain late logs | Accepted | Amended by ADR-0047 | 2026-10-27 |
| [0020](./0020-limit-each-tenant-at-the-ingress-with-a-shared-fixed-window-counter.md) | Limit each tenant at the ingress with a shared fixed-window counter | Accepted | - | 2026-10-27 |
| [0021](./0021-make-per-tenant-cloudwatch-metrics-opt-in.md) | Make per-tenant CloudWatch metrics opt-in, off by default | Accepted | Amends ADR-0017 | 2026-10-27 |
| [0022](./0022-bound-the-tvm-credential-cache-and-share-one-sts-call-per-tag-set.md) | Bound the TVM credential cache and share one STS call per tag set | Accepted | - | 2026-10-27 |
| [0023](./0023-tune-the-ingress-cold-and-hot-paths-by-measurement.md) | Tune the ingress cold and hot paths by measurement | Accepted | Amends ADR-0015; Amended by ADR-0043 (change 6) | 2026-10-27 |
| [0024](./0024-share-one-ingress-across-runtimes-through-a-backend-registry.md) | Share one ingress across several Runtimes through a backend registry | Accepted | Amends ADR-0003, ADR-0011, ADR-0013; Amended by ADR-0025, ADR-0032, ADR-0035, ADR-0042, [pin-each-agent-to-a-named-runtime-endpoint](./pin-each-agent-to-a-named-runtime-endpoint.md) | 2026-10-28 |
| [0025](./0025-give-each-backend-its-own-scopes-registered-at-deploy.md) | Give each backend its own scopes, registered with the identity provider at deploy | Superseded by ADR-0030 | Amends ADR-0005, ADR-0024 | 2026-10-29 |
| [0026](./0026-defer-requiremmdsv2-until-cloudformation-exposes-it.md) | Defer `requireMMDSV2` until CloudFormation exposes it | Accepted | Amends ADR-0008 | 2026-10-30 |
| [0027](./0027-lowercase-the-gateway-name-to-match-its-arn.md) | Lowercase the Gateway name to match its ARN | Accepted | - | 2026-10-30 |
| [0028](./0028-run-the-demo-agent-on-nova-lite-through-a-cross-region-inference-profile.md) | Run the demo agent on Nova Lite through a cross-Region inference profile | Accepted | - | 2026-10-30 |
| [0029](./0029-recommend-api-gateway-as-the-default-ingress.md) | Recommend API Gateway as the default ingress | Accepted | Amends ADR-0009 | 2026-10-30 |
| [0030](./0030-hold-entitlements-in-an-ingress-owned-store.md) | Hold entitlements in an ingress-owned store, not in identity-provider scopes | Accepted | Supersedes ADR-0025; Amends ADR-0005 | 2026-11-02 |
| [0031](./0031-mint-a-transaction-token-at-the-ingress.md) | Mint a transaction token at the ingress; the identity token never leaves it | Accepted | Supersedes ADR-0006, ADR-0007; Amended by ADR-0040, ADR-0048 | 2026-11-02 |
| [0032](./0032-model-an-agent-as-a-backend-plus-its-tools.md) | Model an agent as a product: a backend plus the tools it may use, capped below the tenant's subscription | Accepted | Amends ADR-0011, ADR-0024; Amended by ADR-0046, ADR-0048 | 2026-11-02 |
| [0033](./0033-let-a-tenant-admin-cut-never-add.md) | Let a tenant admin cut, never add, with sparse per-user rows | Accepted | Amended by ADR-0038 | 2026-11-02 |
| [0034](./0034-serve-tools-through-one-shared-agentcore-gateway.md) | Serve tools through one shared AgentCore Gateway that trusts the ingress issuer, with Policy on `scope` and an interceptor that checks `act` and signs the tenant context | Accepted | Amended by ADR-0040, ADR-0041 | 2026-11-02 |
| [0035](./0035-register-tools-and-agents-at-deploy-with-an-owner-marker.md) | Register tools and agents at deploy with an owner marker, in the store and the registry | Accepted | Amends ADR-0024 | 2026-11-02 |
| [0036](./0036-bound-change-lag-by-a-version-in-the-token-cache-key.md) | Bound change lag by a version in the token cache key and a 5-minute token life | Accepted | Amended by ADR-0043 | 2026-11-02 |
| [0037](./0037-publish-the-ingress-as-an-oidc-issuer.md) | Publish the ingress as an OIDC issuer: JWKS and discovery on the ingress, keys in KMS with `kid` rotation | Accepted | Amended by ADR-0046 | 2026-11-02 |
| [0038](./0038-accept-users-in-several-tenants.md) | Accept users in several tenants; the request names one the verified token lists | Accepted | Amends ADR-0004; Amended by ADR-0040 | 2026-11-02 |
| [0039](./0039-default-session-mapping-to-the-tenant-scope.md) | Default session mapping to the tenant scope when it is turned on | Accepted | Amends ADR-0013 | 2026-11-02 |
| [0040](./0040-apply-the-spike-findings-to-the-tools-gateway-and-the-transaction-token.md) | Apply the spike findings to the tools gateway and the transaction token | Accepted | Amends ADR-0031, ADR-0034, ADR-0038; Amended by ADR-0041 | 2026-11-02 |
| [0041](./0041-one-star-permit-per-target-several-tools-gateways-and-an-8-kb-scope.md) | One star permit per target, several tools gateways, and an 8 KB `scope` | Accepted | Amends ADR-0034, ADR-0040; Amended by ADR-0045 | 2026-11-03 |
| [0042](./0042-publish-one-json-parameter-and-let-test-stacks-publish-nothing.md) | Publish one JSON parameter, and let test stacks publish nothing | Accepted | Amends ADR-0024 | 2026-11-04 |
| [0043](./0043-cap-the-authoriser-cache-at-60-seconds.md) | Cap the authoriser cache at 60 seconds | Accepted | Amends ADR-0015, ADR-0023 | 2026-11-04 |
| [0044](./0044-publish-from-the-construct-and-drive-the-integration-test-with-the-cdk-cli.md) | Publish from the construct, and drive the integration test with the CDK CLI over stack outputs | Accepted | - (records three deviations from `docs/sample-standard.md` §1.1, §4.5, §5.2) | 2026-11-04 |
| [0045](./0045-bound-the-transaction-token-at-10240-bytes.md) | Bound the transaction token at 10,240 bytes | Accepted | Amends ADR-0041 | 2026-11-04 |
| [0046](./0046-close-the-signer-grant-path-keep-explicit-tool-lists-and-recheck-need-ownership.md) | Close the signer grant path, keep explicit tool lists explicit, and re-check need ownership at the ingress | Accepted | Amends ADR-0032, ADR-0037 | 2026-11-04 |
| [0047](./0047-mask-header-values-in-the-runtime-log-group.md) | Mask header values in the Runtime log group with a data protection policy, set from a custom resource | Accepted | Amends ADR-0019; Amended by [pin-each-agent-to-a-named-runtime-endpoint](./pin-each-agent-to-a-named-runtime-endpoint.md) | 2026-11-06 |
| [0048](./0048-delegate-between-agents-through-the-ingress.md) | Delegate between agents through the ingress, with a replacement transaction token | Accepted | Amends ADR-0031, ADR-0032 | 2026-11-09 |
| [0049](./0049-reserve-concurrency-for-the-authoriser-too-and-size-the-stage-throttle-under-it.md) | Reserve concurrency for the authoriser as well as the integration Lambda, and size the stage throttle under it | Accepted | Amends ADR-0023, ADR-0029, ADR-0043 | 2026-11-11 |
| [0050](./0050-run-the-agent-on-runtime-platform-version-v2.md) | Run the agent on Runtime platform version V2, set explicitly, with the nonce drawn on the first request | Accepted | Amends ADR-0011 | 2026-11-13 |
| [0051](./0051-keep-the-ingress-minted-token-over-cognito-token-exchange.md) | Keep the ingress-minted transaction token over Cognito token exchange | Accepted | Amends ADR-0030, ADR-0031 | 2026-11-17 |
| [0052](./0052-run-the-stress-test-as-a-slice-of-the-platform-stress-contract.md) | Run the stress test as a slice of the platform stress contract | Accepted | Amends the stress-test plan; Amended by ADR-0054 | 2026-11-19 |
| [0053](./0053-log-the-client-correlation-id-at-the-ingress.md) | Log the client's correlation id at the ingress | Accepted | Meets ADR-0052's revisit trigger | 2026-11-20 |
| [0054](./0054-drive-the-platform-scenarios-through-the-front-door-edge.md) | Drive the platform scenarios through the front door's edge | Accepted | Amends ADR-0052 | 2026-11-21 |
| [0055](./0055-bundle-from-the-package-directory-not-the-working-directory.md) | Bundle from the package directory, not the working directory | Accepted | - | 2026-11-20 |
| | [Scope session files with the Runtime S3 bucket mount, and keep tenant data on vended credentials](./scope-session-files-with-the-runtime-s3-bucket-mount.md) | Proposed | - | 2026-11-24 |
| | [Pin each agent to a named Runtime endpoint, and keep endpoint updates to the release role](./pin-each-agent-to-a-named-runtime-endpoint.md) | Accepted | Amends ADR-0010, ADR-0024, ADR-0047 | 2026-12-26 |
