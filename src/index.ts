#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { createServer } from './server/create-server.js';

// Wrap the factory: serveStdio invokes it with a request context, which must
// never be mistaken for createServer's injected store argument.
serveStdio(() => createServer());
// stdout is the JSON-RPC channel: the banner must go to stderr.
console.error('gentle-mcp server listening on stdio');
