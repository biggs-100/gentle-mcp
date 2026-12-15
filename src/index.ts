#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { commandExecutorFromEnv } from './adapters/command-executor.js';
import { providerExecutorFromEnv } from './adapters/provider-executor.js';
import { createServer } from './server/create-server.js';

// Wrap the factory: serveStdio invokes it with a request context, which must
// never be mistaken for createServer's injected store argument.
// The lens executor is bound here, at the process edge. Precedence: a
// provider-bound executor (GENTLE_MCP_LENS_PROVIDER naming a host CLI) wins
// over the command executor (GENTLE_MCP_LENS_EXECUTOR naming an operator
// command); with neither configured, `review_execute` refuses with
// `executor_unavailable` rather than spawning a binary nobody named.
const executor = providerExecutorFromEnv() ?? commandExecutorFromEnv();
serveStdio(() => createServer(undefined, undefined, executor));
// stdout is the JSON-RPC channel: the banner must go to stderr.
console.error('gentle-mcp server listening on stdio');
