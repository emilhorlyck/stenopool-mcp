#!/bin/sh
# Builds stenopool.mcpb: one Node file plus manifest. Needs bun and npx.
set -eu
cd "$(dirname "$0")/.."
bun build src/server-stdio.ts --target node --format esm --outfile bundle/server/index.mjs
cp README.md bundle/
npx -y @anthropic-ai/mcpb validate bundle/manifest.json
npx -y @anthropic-ai/mcpb pack bundle dist/stenopool.mcpb
