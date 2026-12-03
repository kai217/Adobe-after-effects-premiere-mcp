// KAI Bridge for Copilot: watches Copilot's replies for `KAI_CALL {...}`, runs the tool through
// the local bridge, and sends the result back into the chat as `KAI_RESULT ...`.
(() => {
  if (window.__kaiBridge) return; window.__kaiBridge = true;

  const S = { auto: true, maxChain: 40, chain: 0, busy: false, lastText: '', stableTicks: 0, ready: false, tools: 0 };
  let seen = new Map(); // reply key (question before it + reply text) -> number of calls already handled
  // Copilot only keeps the last few replies in the page and re-renders them, so replies are keyed by content, not by element or position.

  // ---------- page helpers (Copilot / M365) ----------
  const q = (s, r = document) => r.querySelector(s);
  const qa = (s, r = document) => [...r.querySelectorAll(s)];
  const replies = () => { const a = qa('[data-testid="copilot-message-div"]'); return a.length ? a : qa('[data-testid="markdown-reply"]'); };
  const composer = () => q('[aria-label="Message Copilot"][contenteditable="true"]') || qa('[role="textbox"][contenteditable="true"]').find((e) => e.getAttribute('aria-label') !== 'Code editor');
  const sendBtn = () => q('button[aria-label="Send"]');
  const generating = () => qa('button').some((b) => /^stop/i.test(b.getAttribute('aria-label') || ''));
  const replyText = (el) => { const md = el.querySelectorAll('[data-testid="markdown-reply"]'); return md.length ? [...md].map((m) => m.textContent || '').join('\n') : (el.textContent || ''); };
  const questions = () => qa('[data-testid="chatQuestion"]');
  function keyOf(el) {
    let prev = '';
    for (const qn of questions()) if (qn.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) prev = qn.textContent || '';
    const s = prev.slice(-400) + '|' + replyText(el);
    let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h + ':' + s.length;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const bg = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => res(r || { error: chrome.runtime.lastError && chrome.runtime.lastError.message })));

  // Find every KAI_CALL {json} in a text (balanced braces, strings respected).
  function findCalls(text) {
    const out = []; let i = 0;
    while ((i = text.indexOf('KAI_CALL', i)) !== -1) {
      const s = text.indexOf('{', i); if (s === -1) break;
      let depth = 0, inStr = false, esc = false, e = -1;
      for (let k = s; k < text.length; k++) {
        const c = text[k];
        if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') { if (--depth === 0) { e = k; break; } }
      }
      if (e === -1) { out.push({ partial: true }); break; }
      const raw = text.slice(s, e + 1).replace(/[​-‍⁠﻿]/g, '').replace(/[“”]/g, '"');
      try { const j = JSON.parse(raw); out.push({ tool: j.tool || j.name, args: j.args || j.arguments || {} }); }
      catch (err) { out.push({ bad: raw.slice(0, 200), err: err.message }); }
      i = e + 1;
    }
    return out;
  }

  async function paste(text, files) {
    const box = composer(); if (!box) throw new Error('Copilot message box not found');
    box.focus();
    // clear whatever is there
    const sel = getSelection(); const r = document.createRange(); r.selectNodeContents(box); sel.removeAllRanges(); sel.addRange(r);
    box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
    await sleep(120);
    if (files && files.length) {
      const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      await sleep(1500);
    }
    const dt = new DataTransfer(); dt.setData('text/plain', text);
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await sleep(250);
  }
  async function submit() {
    for (let k = 0; k < 40; k++) { const b = sendBtn(); if (b && !b.disabled) { b.click(); return true; } await sleep(250); }
    return false;
  }
  const b64File = (img, n) => {
    const bin = atob(img.data); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const ext = (img.mimeType || 'image/png').split('/')[1] || 'png';
    return new File([u], `kai_preview_${n}.${ext}`, { type: img.mimeType || 'image/png' });
  };

  // ---------- run one call ----------
  async function run(call) {
    S.busy = true; setStatus(`running ${call.tool}...`, 'busy');
    let msg, files = [];
    if (call.bad) msg = `KAI_RESULT (error): your KAI_CALL was not valid JSON (${call.err}). Write it again as one line: KAI_CALL {"tool": "...", "args": {...}}`;
    else if (!call.tool) msg = 'KAI_RESULT (error): KAI_CALL needs a "tool" name.';
    else {
      const r = await bg({ type: 'call', tool: call.tool, args: call.args });
      if (r.error) { setStatus(r.error, 'bad'); S.busy = false; return; }
      files = (r.images || []).slice(0, 4).map(b64File);
      msg = `KAI_RESULT ${call.tool} (${r.isError ? 'error' : 'ok'})${files.length ? ` [${files.length} image attached]` : ''}:\n${r.text || '(no text)'}`;
      log(`${call.tool} ${r.isError ? 'error' : 'ok'}`);
    }
    try {
      await paste(msg, files);
      if (S.auto) { S.chain++; await submit(); }
      setStatus(S.auto ? 'result sent' : 'result pasted, press Send', 'ok');
    } catch (e) { setStatus(e.message, 'bad'); }
    S.busy = false;
  }

  // ---------- watch replies ----------
  function markAllSeen(skipLast) {
    seen = new Map(); const l = replies();
    l.forEach((el, i) => { if (!(skipLast && i === l.length - 1)) seen.set(keyOf(el), findCalls(replyText(el)).filter((c) => !c.partial).length); });
  }

  async function tick() {
    if (S.busy || !S.ready) return;
    const list = replies(); const el = list[list.length - 1]; if (!el) return;
    const text = replyText(el);
    if (text !== S.lastText) { S.lastText = text; S.stableTicks = 0; return; }
    if (++S.stableTicks < 2 || generating()) return;
    const calls = findCalls(text).filter((c) => !c.partial);
    const key = keyOf(el); const done = seen.get(key) || 0;
    if (calls.length <= done) return;
    seen.set(key, calls.length);
    const next = calls[done]; // one call per reply; extra calls are ignored on purpose
    if (!S.auto) { pending = next; setStatus(`call waiting: ${next.tool || 'invalid'}`, 'busy'); showRun(true); return; }
    if (S.chain >= S.maxChain) { setStatus(`stopped after ${S.maxChain} calls in a row. Type a message to continue.`, 'bad'); return; }
    await run(next);
  }
  let pending = null;
  // a message typed by the person resets the chain counter
  document.addEventListener('keydown', (e) => { if (e.isTrusted && e.key === 'Enter' && composer() && composer().contains(e.target)) S.chain = 0; }, true);
  document.addEventListener('click', (e) => { if (e.isTrusted && e.target.closest && e.target.closest('button[aria-label="Send"]')) S.chain = 0; }, true);

  // ---------- small panel ----------
  const root = document.createElement('div');
  root.attachShadow({ mode: 'open' }).innerHTML = `
  <style>
    :host{all:initial}
    .p{position:fixed;right:16px;bottom:96px;z-index:2147483647;font:12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;color:#e8e6e3;background:#2a2b2e;border:1px solid #3d3f44;border-radius:10px;padding:8px 10px;width:250px;box-shadow:0 6px 20px rgba(0,0,0,.35)}
    .h{display:flex;align-items:center;gap:6px;font-weight:600}
    .dot{width:8px;height:8px;border-radius:50%;background:#888}
    .ok{background:#3ccf8e}.bad{background:#ff6b6b}.busy{background:#f5b942}
    .s{margin:4px 0 6px;color:#b9b6b0;min-height:16px;word-break:break-word}
    .r{display:flex;gap:6px;flex-wrap:wrap}
    button{all:unset;cursor:pointer;background:#3a3c41;color:#e8e6e3;border-radius:6px;padding:4px 8px;font-size:12px}
    button:hover{background:#4a4d53} button.on{background:#2f6f53}
    .x{margin-left:auto;color:#9a978f;cursor:pointer}
    .log{margin-top:6px;max-height:64px;overflow:hidden;color:#9a978f;font-size:11px}
    .min .s,.min .r,.min .log{display:none}
  </style>
  <div class="p" id="p">
    <div class="h"><span class="dot" id="d"></span><span>KAI Bridge</span><span id="t" style="font-weight:400;color:#9a978f"></span><span class="x" id="m">_</span></div>
    <div class="s" id="s">connecting...</div>
    <div class="r">
      <button id="setup" title="Paste the tool instructions into the message box">Insert setup</button>
      <button id="auto" class="on" title="Run calls and send results automatically">Auto: on</button>
      <button id="run" style="display:none">Run call</button>
      <button id="retry" title="Reconnect to the bridge">Reconnect</button>
    </div>
    <div class="log" id="log"></div>
  </div>`;
  document.documentElement.appendChild(root);
  const $ = (id) => root.shadowRoot.getElementById(id);
  function setStatus(t, kind) { $('s').textContent = t; $('d').className = 'dot ' + (kind || ''); }
  function log(t) { const l = $('log'); l.textContent = (new Date().toLocaleTimeString() + ' ' + t + '\n' + l.textContent).slice(0, 400); }
  function showRun(v) { $('run').style.display = v ? '' : 'none'; }
  $('m').onclick = () => $('p').classList.toggle('min');
  $('auto').onclick = () => { S.auto = !S.auto; $('auto').textContent = 'Auto: ' + (S.auto ? 'on' : 'off'); $('auto').className = S.auto ? 'on' : ''; chrome.storage.local.set({ auto: S.auto }); };
  $('run').onclick = async () => { if (pending) { const c = pending; pending = null; showRun(false); await run(c); } };
  $('setup').onclick = async () => {
    const r = await bg({ type: 'prompt' });
    if (r.error || !r.prompt) return setStatus(r.error || 'no prompt', 'bad');
    await paste(r.prompt); setStatus('setup pasted. Pick Claude in the model menu, then press Send.', 'ok');
  };
  $('retry').onclick = () => connect();

  async function connect() {
    const r = await bg({ type: 'health' });
    if (r && r.ok) { S.tools = r.tools; $('t').textContent = `${r.tools} tools`; setStatus('connected to local After Effects bridge', 'ok'); }
    else setStatus((r && r.error) || 'bridge not reachable', 'bad');
  }

  chrome.storage.local.get({ auto: true }, (v) => { S.auto = v.auto; $('auto').textContent = 'Auto: ' + (S.auto ? 'on' : 'off'); $('auto').className = S.auto ? 'on' : ''; });
  // ignore calls that were already on the page when it loaded (and when switching chats)
  let lastUrl = location.href;
  setTimeout(() => { markAllSeen(); S.ready = true; }, 2500);
  setInterval(() => { if (location.href !== lastUrl) { lastUrl = location.href; S.ready = false; setTimeout(() => { markAllSeen(generating()); S.ready = true; }, 2500); } tick(); }, 1000);
  connect();
})();
