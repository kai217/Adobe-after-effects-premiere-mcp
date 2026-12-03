#!/usr/bin/env node
// KAI Bridge: lets a browser chat (Microsoft 365 Copilot, etc.) use this MCP through the
// "KAI Bridge for Copilot" Chrome extension. Runs server.js as a normal MCP (stdio) child,
// listens on 127.0.0.1 only, and answers only the extension (chrome-extension:// origin).
// Nothing is opened to the network.  Start:  node bridge/kai-bridge.mjs   (or bridge/start-bridge.bat)
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.KAI_BRIDGE_PORT || 3917);
const HOST = '127.0.0.1';
const MAX_TEXT = Number(process.env.KAI_BRIDGE_MAX_TEXT || 12000);

let client = null, tools = [], instructions = '', starting = null;

async function start() {
  if (client) return client;
  if (starting) return starting;
  starting = (async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'server.js')],
      cwd: ROOT,
      stderr: 'inherit',
      env: { ...process.env, KAI_CLIENT: 'copilot-bridge' },
    });
    const c = new Client({ name: 'kai-bridge', version: '1.0.0' });
    transport.onclose = () => { client = null; starting = null; console.log('[bridge] MCP server stopped; will restart on next call'); };
    await c.connect(transport);
    instructions = (c.getInstructions && c.getInstructions()) || '';
    tools = (await c.listTools()).tools || [];
    client = c;
    console.log(`[bridge] MCP ready: ${tools.length} tools`);
    return c;
  })();
  try { return await starting; } finally { starting = null; }
}

function argsOf(t) {
  const p = (t.inputSchema && t.inputSchema.properties) || {};
  const req = new Set((t.inputSchema && t.inputSchema.required) || []);
  return Object.keys(p).map((k) => (req.has(k) ? k : k + '?')).join(', ');
}
const firstSentence = (s = '') => {
  let m = String(s).replace(/\s+/g, ' ').trim();
  const dot = m.search(/\.\s+[A-Z(]/);
  if (dot > 20) m = m.slice(0, dot + 1);
  if (m.length > 90) m = m.slice(0, m.lastIndexOf(' ', 88)) + '...';
  return m;
};

function promptText() {
  const list = tools.map((t) => `${t.name}(${argsOf(t)}): ${firstSentence(t.description)}`).join('\n');
  return [
    'You can control Adobe After Effects, Premiere Pro and Illustrator on my computer through a local tool bridge (KAI Bridge).',
    '',
    'HOW TO CALL A TOOL: write one line of inline code (single backticks) that starts with KAI_CALL followed by JSON:',
    '`KAI_CALL {"tool": "ae_status", "args": {}}`',
    'Rules:',
    '- One call per message. After writing the call, STOP and wait. The result comes back as my next message starting with KAI_RESULT.',
    '- Use only tool names from the list below, with the exact argument names. Pass args as a JSON object.',
    '- To see a tool\'s full argument schema, call `KAI_CALL {"tool": "kai_describe", "args": {"name": "<tool>"}}`.',
    '- Start every job with kai_workflow (name "start", then the job type) and follow its steps.',
    '- Never say a change is done until a read-back (ae_layer_props, ae_preview, pr_sequence, pr_preview) shows it.',
    '- Never put a KAI_CALL inside a fenced code block, and never write an example call you do not want run.',
    '',
    'TOOLS (name(args, ? = optional): what it does):',
    list,
    '',
    'Reply "Ready" and wait for my first request.',
  ].join('\n');
}

function shrink(result) {
  const parts = [];
  const images = [];
  for (const c of result.content || []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'image') images.push({ mimeType: c.mimeType, data: c.data });
    else if (c.type === 'resource' && c.resource && c.resource.text) parts.push(c.resource.text);
    else parts.push(`[${c.type} omitted]`);
  }
  let txt = parts.join('\n');
  let truncated = false;
  if (txt.length > MAX_TEXT) { txt = txt.slice(0, MAX_TEXT) + `\n...[cut ${txt.length - MAX_TEXT} chars; ask for a narrower read]`; truncated = true; }
  return { isError: !!result.isError, text: txt, images, truncated };
}

async function call(name, args) {
  const c = await start();
  if (name === 'kai_describe') {
    const t = tools.find((x) => x.name === (args && args.name));
    if (!t) return { isError: true, text: 'No tool named ' + (args && args.name), images: [] };
    return { isError: false, text: JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }, null, 1), images: [] };
  }
  if (!tools.find((t) => t.name === name)) {
    const near = tools.map((t) => t.name).filter((n) => n.includes(String(name).split('_')[0])).slice(0, 12);
    return { isError: true, text: `Unknown tool "${name}". Use one of the listed names${near.length ? ' (similar: ' + near.join(', ') + ')' : ''}.`, images: [] };
  }
  const r = await c.callTool({ name, arguments: args || {} }, undefined, { timeout: 15 * 60 * 1000 });
  return shrink(r);
}

function send(res, code, obj, origin) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': origin || 'null',
    'Access-Control-Allow-Headers': 'Content-Type, X-Kai-Bridge',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
  });
  res.end(JSON.stringify(obj));
}

const allowed = (origin) => typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);

const srv = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  // Only the Chrome extension may talk to the bridge. Web pages (including the chat site) are refused.
  // Web pages always send an Origin, so a request with no Origin is a local program or the extension itself.
  const okNoOrigin = !origin && req.headers['x-kai-bridge'] === '1';
  if (!allowed(origin) && !okNoOrigin) return send(res, 403, { error: 'forbidden origin' });
  if (req.method === 'OPTIONS') return send(res, 204, {}, origin);
  try {
    if (req.method === 'GET' && req.url === '/health') {
      await start();
      return send(res, 200, { ok: true, tools: tools.length }, origin);
    }
    if (req.method === 'GET' && req.url === '/prompt') {
      await start();
      return send(res, 200, { prompt: promptText() }, origin);
    }
    if (req.method === 'POST' && req.url === '/call') {
      let body = '';
      for await (const ch of req) { body += ch; if (body.length > 2e6) throw new Error('body too large'); }
      const { tool, args } = JSON.parse(body || '{}');
      console.log(`[bridge] call ${tool} ${JSON.stringify(args || {}).slice(0, 200)}`);
      const out = await call(tool, args);
      console.log(`[bridge] done ${tool}${out.isError ? ' (error)' : ''}`);
      return send(res, 200, out, origin);
    }
    return send(res, 404, { error: 'not found' }, origin);
  } catch (e) {
    console.log('[bridge] error', e && e.message);
    return send(res, 200, { isError: true, text: 'Bridge error: ' + (e && e.message), images: [] }, origin);
  }
});

srv.listen(PORT, HOST, async () => {
  console.log(`[bridge] KAI Bridge listening on http://${HOST}:${PORT} (local only)`);
  try { await start(); } catch (e) { console.log('[bridge] MCP start failed:', e.message); }
});
