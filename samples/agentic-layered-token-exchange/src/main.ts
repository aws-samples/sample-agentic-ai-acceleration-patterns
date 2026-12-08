// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App } from 'aws-cdk-lib';

// The demo stack (the managed login domain on the producer's pool, the
// construct, the one published parameter) arrives in U-5. Until then the app
// declares no stack, so `cdk synth` has nothing to build; the construct is
// synthesised by the unit tests.
const app = new App();
app.synth();
