#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configFromEnv, formatTrx } from './config.js';
import { createTrengyMcpServer } from './server.js';

// stdout carries the MCP protocol: every message for people goes to stderr.
const config = configFromEnv(process.env);
for (const warning of config.warnings) console.error(`trengy-mcp: ${warning}`);
console.error(
  `trengy-mcp: ${config.apiKey ? 'API key set' : 'no API key: open tools only'}; purchases ${
    config.purchases
      ? `ON, up to ${formatTrx(config.purchases.maxOrderSun)} TRX per order and ${formatTrx(config.purchases.maxSessionSun)} TRX per launch`
      : 'off'
  }.`,
);

const server = createTrengyMcpServer(config);
await server.connect(new StdioServerTransport());
