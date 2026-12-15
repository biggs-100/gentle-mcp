#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { commandExecutorFromEnv } from './adapters/command-executor.js';
import { createServer } from './server/create-server.js';

// Wrap the factory: serveStdio invokes it with a request context, which must
// never be mistaken for createServer's injected store argument.
// The lens executor is bound here, at the process edge: an unset
// GENTLE_MCP_LENS_EXECUTOR leaves `review_execute` refusing with
// `executor_unavailable` rather than spawning a binary nobody named.
serveStdio(() => createServer(undefined, undefined, commandExecutorFromEnv()));
// stdout is the JSON-RPC channel: the banner must go to stderr.
console.error('gentle-mcp server listening on stdio');
