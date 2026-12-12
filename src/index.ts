import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { createServer } from './server/create-server.js';

serveStdio(createServer);
// stdout is the JSON-RPC channel: the banner must go to stderr.
console.error('gentle-mcp server listening on stdio');
