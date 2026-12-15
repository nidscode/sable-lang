#!/usr/bin/env node
// Entry point for `npx sable` / `npm link`. Node runs the TypeScript sources
// directly (type stripping), so there is no build step.
import '../src/cli.ts';
