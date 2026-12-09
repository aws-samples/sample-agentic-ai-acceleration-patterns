# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Placeholder Runtime image (U-2 sub-step 1). COPY only, so it builds on an
# amd64 host for linux/arm64.
FROM public.ecr.aws/docker/library/node:24-alpine
WORKDIR /app
COPY server.js ./
USER node
EXPOSE 8080
CMD ["node", "server.js"]
