// Talks to the local KAI Bridge. Only this extension can reach it (the bridge checks the origin).
const BASE = 'http://127.0.0.1:3917';
const H = { 'X-Kai-Bridge': '1' };
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    try {
      if (msg.type === 'health') { const r = await fetch(BASE + '/health', { headers: H }); reply(await r.json()); }
      else if (msg.type === 'prompt') { const r = await fetch(BASE + '/prompt', { headers: H }); reply(await r.json()); }
      else if (msg.type === 'call') {
        const r = await fetch(BASE + '/call', { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: msg.tool, args: msg.args || {} }) });
        reply(await r.json());
      } else reply({ error: 'unknown message' });
    } catch (e) {
      reply({ error: 'Bridge not running. Start it with bridge/start-bridge (' + (e && e.message) + ')' });
    }
  })();
  return true;
});
