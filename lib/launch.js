// ae_launch: start After Effects (if needed), get it past startup dialogs, and wait until the KAI MCP Bridge connects.
// Why: after a crash After Effects opens "Crash Repair Options" before anything loads; until it is answered no extension
// starts, scripts sent with -r fail ("Unable to execute script. The Scripting plugin is not installed.") and every tool
// only reported "stopped responding". The headless bridge starts on ApplicationActivate, so the window must also be
// brought to the front once the dialog is gone.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { readHeartbeat, describeBridge, isAERunning, findAfterFX, aeProcess, SAFE_MODE_MSG } from './ae.js';
import { clearDialogs } from './dialogs.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Visible top-level windows of every AfterFX.exe process: [{pid, hwnd, title, cls}]
const PS_WINDOWS = `
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class KaiWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static List<string> List(uint[] pids) {
    var o = new List<string>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (Array.IndexOf(pids, p) < 0) return true; var t = new StringBuilder(512); GetWindowText(h, t, 512); var c = new StringBuilder(256); GetClassName(h, c, 256);
      o.Add(p + "\\t" + h.ToInt64() + "\\t" + (IsWindowVisible(h) ? "1" : "0") + "\\t" + c + "\\t" + t); return true; }, IntPtr.Zero);
    return o; } }
"@
$p = @(Get-Process AfterFX -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })
if ($p.Count -gt 0) { [KaiWin]::List($p) }
`;
export function aeWindows() {
  if (process.platform !== 'win32') return [];
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', PS_WINDOWS], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return out.split(/\r?\n/).filter(Boolean).map(l => { const [pid, hwnd, vis, cls, ...t] = l.split('\t'); return { pid: +pid, hwnd: +hwnd, visible: vis === '1', cls, title: t.join('\t') }; });
  } catch { return []; }
}

// Known startup / error dialogs. answer: what pressing Enter does (the default button), or null = leave it for the user.
const DIALOGS = [
  { re: /crash repair/i, name: 'Crash Repair Options', answer: 'Continue (the default button; never Safe Mode)' },
  { re: /safe mode/i, name: 'Safe Mode', answer: null },
  { re: /^after effects$/i, name: 'After Effects alert', answer: 'OK' },
  { re: /missing|font|plug-?in|update|sign in|licen/i, name: null, answer: null },
];
// Classify the windows: main window up? any dialog on top?
export function aeScreenState() {
  const wins = aeWindows();
  // The main window is class AE_CApplication_<version>; it can exist but be hidden (After Effects started from a hidden process).
  const main = wins.find(w => /^AE_CApplication/.test(w.cls)) || null;
  // Dialogs: other VISIBLE titled windows that are not AE/CEP/system helpers.
  const helper = /^(IME|MSCTFIME UI|GDI\+ Hook Window Class|CoolTypeFontChange|PlugPlug|PLUGPLUG|NVOpenGLPbuffer|FilterGraphWindow|InvisibleDisplay|WorkerW|Static|Chrome_|CefBrowserWindow|Intermediate D3D Window)/;
  const dialogs = wins.filter(w => w !== main && w.visible && (w.title || w.cls === '#32770') && !helper.test(w.cls));
  return { wins, main, dialogs };
}
export function describeDialogs(st) {
  if (!st.dialogs.length) return '';
  return 'After Effects is showing a dialog: ' + st.dialogs.map(d => d.title ? '"' + d.title + '"' : 'an untitled alert').join(', ') + '. ';
}

// Bring a window forward and press a key (Enter answers the default button).
function pressInWindow(hwnd, keys) {
  const ps = `Add-Type @"
using System; using System.Runtime.InteropServices;
public class KaiFg { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); }
"@
[KaiFg]::ShowWindow([IntPtr]${hwnd}, 5) | Out-Null; [KaiFg]::SetForegroundWindow([IntPtr]${hwnd}) | Out-Null; Start-Sleep -Milliseconds 300
${keys ? `$w = New-Object -ComObject WScript.Shell; $w.SendKeys('${keys}')` : ''}`;
  try { execFileSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 15000 }); return true; } catch { return false; }
}

function showWindow(hwnd) {
  const ps = `Add-Type @"
using System; using System.Runtime.InteropServices;
public class KaiShowW { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }
"@
[KaiShowW]::ShowWindow([IntPtr]${hwnd}, 3) | Out-Null; [KaiShowW]::SetForegroundWindow([IntPtr]${hwnd}) | Out-Null`;
  try { execFileSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 15000 }); return true; } catch { return false; }
}

export async function aeLaunch(cfg, { project, timeoutSec = 240, dismissDialogs = true } = {}) {
  const steps = [];
  const t0 = Date.now(), until = t0 + timeoutSec * 1000;
  if (process.platform !== 'win32') {
    if (!(await isAERunning())) return { ok: false, steps, message: 'ae_launch handles startup dialogs on Windows only. On macOS open After Effects yourself.' };
  }
  let hb = readHeartbeat(cfg, 'ae');
  const running0 = await isAERunning();
  if (hb.connected && running0 && !project) {
    const st0 = aeScreenState();
    if (st0.main && !st0.main.visible) { showWindow(st0.main.hwnd); steps.push('After Effects was running with its window hidden: showed it'); }
    return { ok: true, steps: steps.concat(['already connected']), bridge: describeBridge(hb, 'After Effects') };
  }
  if (!(await isAERunning())) {
    const exe = findAfterFX(cfg);
    if (!exe) return { ok: false, steps, message: 'After Effects not found. Set "afterFX" in config.json.' };
    const args = project && fs.existsSync(project) ? [project] : [];
    // Started from the MCP (a hidden process), a direct spawn inherits "hidden" and After Effects runs with no visible window.
    // Start-Process -WindowStyle Maximized gives it a normal, visible window.
    const q = (x) => "'" + String(x).replace(/'/g, "''") + "'";
    execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Process -FilePath ' + q(exe) + (args.length ? ' -ArgumentList ' + q('"' + args[0] + '"') : '') + ' -WindowStyle Maximized'], { windowsHide: true, timeout: 20000 });
    steps.push('started ' + path.basename(path.dirname(path.dirname(exe))) + (args.length ? ' with ' + path.basename(project) : ''));
    await sleep(8000);
  }
  let activated = false, lastDialog = '';
  while (Date.now() < until) {
    const proc = aeProcess();
    if (proc && proc.safeMode) return { ok: false, steps, message: SAFE_MODE_MSG };
    hb = readHeartbeat(cfg, 'ae');
    if (hb.connected && Date.now() - t0 > 5000 && (await isAERunning())) {
      const stC = aeScreenState();
      if (stC.main && !stC.main.visible) { showWindow(stC.main.hwnd); steps.push('showed the hidden After Effects window'); }
      steps.push('bridge connected after ' + Math.round((Date.now() - t0) / 1000) + 's');
      return { ok: true, steps, bridge: describeBridge(hb, 'After Effects') };
    }
    const st = aeScreenState();
    if (st.dialogs.length) {
      const d = st.dialogs[0];
      if (!d.title && dismissDialogs && d.hwnd + ':' !== lastDialog) { // untitled Adobe alert: the popup watcher judges it by its text
        const done = await clearDialogs(cfg, 'ae', { label: 'ae_launch' });
        steps.push(done.length ? 'untitled alert: ' + done.map(x => x.action + (x.why ? ' (' + x.why + ')' : '')).join(', ') : 'untitled alert closed');
        lastDialog = d.hwnd + ':'; await sleep(2000); continue;
      }
      const known = DIALOGS.find(k => k.re.test(d.title)) || {};
      const sig = d.hwnd + ':' + d.title;
      if (dismissDialogs && known.answer && sig !== lastDialog) {
        pressInWindow(d.hwnd, '{ENTER}');
        steps.push('answered "' + d.title + '" with ' + known.answer);
        lastDialog = sig; await sleep(4000); continue;
      }
      if (!known.answer || sig === lastDialog) {
        return { ok: false, steps, dialog: d.title, message: describeDialogs(st) + 'It needs a person to answer it (or it did not close when Enter was pressed). Answer it in After Effects, then run ae_launch again.' };
      }
    } else if (st.main && !st.main.visible) {
      showWindow(st.main.hwnd); steps.push('After Effects was running with its window hidden: showed it');
      await sleep(1500); continue;
    } else if (st.main && !activated) {
      // The headless bridge starts on ApplicationActivate: make sure After Effects has been the active app once.
      pressInWindow(st.main.hwnd, null); activated = true; steps.push('brought After Effects to the front so the bridge starts');
    }
    await sleep(2000);
  }
  const st = aeScreenState();
  return { ok: false, steps, message: 'After Effects did not connect within ' + timeoutSec + 's. ' + describeDialogs(st) +
    (st.main ? 'The main window is open; open Window > Extensions (Legacy) > KAI MCP Bridge, or run install.bat once if it is missing.' : 'The main window has not appeared yet; it may still be loading.') };
}
