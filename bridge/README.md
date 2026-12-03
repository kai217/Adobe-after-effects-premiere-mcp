# KAI Bridge for Copilot (browser chat -> local After Effects / Premiere / Illustrator)

Use this MCP from **Microsoft 365 Copilot in Chrome** (pick Claude, GPT or Auto as the model), with no internet-facing server.

```
Copilot page --(extension reads KAI_CALL)--> extension --> 127.0.0.1:3917 (kai-bridge) --> server.js (this MCP) --> AE / Premiere / Illustrator
        ^-------------------------- KAI_RESULT pasted back and sent -------------------------------------------'
```

- The bridge listens on `127.0.0.1` only and answers only requests from a Chrome extension (web pages, including Copilot itself, are refused).
- Tool results go into your Copilot chat, so they are handled under your company's Copilot account and policies.

## Setup (once, on the computer that runs After Effects)

1. Install this MCP as usual (`install.bat`, Node 18+).
2. Start the bridge: double-click `bridge/start-bridge.bat` (Windows) or `bridge/start-bridge.command` (Mac). Leave the window open.
3. Chrome -> `chrome://extensions` -> turn on **Developer mode** -> **Load unpacked** -> pick the `bridge/extension` folder.
4. Open https://copilot.cloud.microsoft. A small **KAI Bridge** panel appears bottom right; the dot turns green and shows the tool count.

## Use

1. New chat. Choose the model (e.g. Claude Sonnet 5.5).
2. Click **Insert setup** in the panel, then press Send. The model answers "Ready".
3. Ask for the edit in plain words. The model writes `KAI_CALL {"tool": ..., "args": {...}}`; the extension runs it and sends back `KAI_RESULT ...` (images from previews are attached). This repeats until the job is done.

Panel buttons: **Auto** on = run and send automatically; off = shows a **Run call** button so you approve each call. It stops after 40 calls in a row until you type a message yourself.

Tip: the setup text can also go into a Copilot agent's instructions (Plugins -> Add -> New agent) so you don't paste it each chat.

Settings: `KAI_BRIDGE_PORT` (default 3917; the extension expects 3917), `KAI_BRIDGE_MAX_TEXT` (default 12000 characters per result).
