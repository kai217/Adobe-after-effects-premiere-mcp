// Popup watcher for every app the MCP drives: After Effects, Premiere Pro (+ Media Encoder), Illustrator, Photoshop.
// While a job is waiting for its result, it looks for MODAL dialogs owned by the app (titled or untitled, incl. Adobe's
// untitled #32770 alerts), screenshots each, then: presses Enter once (the default button), then Escape, then leaves it
// and reports it. It never touches dialogs that need a real choice (Safe Mode, Don't Save, Delete, Overwrite...) or
// progress windows (Enter would cancel a render/export). Everything is logged to <workDir>/dialogs/log.jsonl.
// Uses PostMessage, so it does not move the mouse, take the keyboard or need the app in front. Windows only.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const PROCS = {
  ae: ['AfterFX'],
  pr: ['Adobe Premiere Pro', 'Adobe Media Encoder'],
  il: ['Illustrator'],
  ame: ['Adobe Media Encoder'],
  ps: ['Photoshop'],
};
const HELPER = /^(IME|MSCTFIME UI|GDI\+ Hook Window Class|CoolTypeFontChange|PlugPlug|PLUGPLUG|NVOpenGLPbuffer|FilterGraphWindow|InvisibleDisplay|WorkerW|Chrome_|CefBrowserWindow|Intermediate D3D Window|tooltips_class32|#32768|SysShadow|ToolTip)/;
const BLOCK = /safe mode|don.?t save|do not save|discard|delete|overwrite|replace|revert|reset|remove|erase|uninstall|sign out|quit without|lose (your|all|unsaved)/i;
const PROGRESS = /progress|rendering|exporting|encoding|saving|importing|loading|conforming|indexing|analy[sz]ing|generating|please wait|\d+%/i;
const CANCEL_ONLY = /^(cancel|stop|abort|close|pause)$/i;

const PS1 = `param([string]$Procs='', [string]$Action='list', [string]$Hwnd='0', [int]$Vk=13, [string]$Shot='', [string]$Dll='')
$ErrorActionPreference = 'Stop'
$Src = @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Drawing; using System.Drawing.Imaging;
public class KaiDlg1 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  static string Txt(IntPtr h) { var s = new StringBuilder(1024); GetWindowText(h, s, 1024); return s.ToString(); }
  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  static string Clean(string s) { return s.Replace("\\t", " ").Replace("\\r", " ").Replace("\\n", " ").Replace("|", "/"); }
  public static List<string> List(uint[] pids) {
    var o = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (Array.IndexOf(pids, p) < 0 || !IsWindowVisible(h)) return true;
      IntPtr own = GetWindow(h, 4);
      string oe = own == IntPtr.Zero ? "-" : (IsWindowEnabled(own) ? "1" : "0");
      string lap = (own != IntPtr.Zero && GetLastActivePopup(own) == h) ? "1" : "0";
      var kids = new List<string>();
      EnumChildWindows(h, delegate(IntPtr c, IntPtr l2) { if (kids.Count < 40 && IsWindowVisible(c)) { string t = Txt(c); if (t.Length > 0) kids.Add(Cls(c) + ":" + Clean(t)); } return true; }, IntPtr.Zero);
      RECT r; GetWindowRect(h, out r);
      o.Add(p + "\\t" + h.ToInt64() + "\\t" + Cls(h) + "\\t" + Clean(Txt(h)) + "\\t" + oe + "\\t" + lap + "\\t" + (IsWindowEnabled(h) ? "1" : "0") + "\\t" + (r.R - r.L) + "\\t" + (r.B - r.T) + "\\t" + String.Join("|", kids.ToArray()));
      return true; }, IntPtr.Zero);
    return o; }
  public static bool Key(long hwnd, int vk) { IntPtr h = new IntPtr(hwnd); bool a = PostMessage(h, 0x100, new IntPtr(vk), IntPtr.Zero); PostMessage(h, 0x101, new IntPtr(vk), IntPtr.Zero); return a; }
  public static bool Shot(long hwnd, string path) {
    IntPtr h = new IntPtr(hwnd); RECT r; if (!GetWindowRect(h, out r)) return false;
    int w = r.R - r.L, ht = r.B - r.T; if (w <= 0 || ht <= 0 || w > 8000 || ht > 8000) return false;
    using (var bmp = new Bitmap(w, ht)) { using (var g = Graphics.FromImage(bmp)) { IntPtr dc = g.GetHdc(); PrintWindow(h, dc, 2); g.ReleaseHdc(dc); } bmp.Save(path, ImageFormat.Png); }
    return true; }
}
'@
if (-not ('KaiDlg1' -as [type])) {
  if (-not (Test-Path $Dll)) { Add-Type -TypeDefinition $Src -ReferencedAssemblies System.Drawing -OutputAssembly $Dll -OutputType Library }
  Add-Type -Path $Dll
}
if ($Action -eq 'list') {
  $ids = @(); foreach ($n in $Procs.Split(',')) { if ($n) { $ids += @(Get-Process -Name $n -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id }) } }
  if ($ids.Count -gt 0) { [KaiDlg1]::List([uint32[]]$ids) | ForEach-Object { $_ } }
} elseif ($Action -eq 'press') {
  if ($Shot) { try { [KaiDlg1]::Shot([long]$Hwnd, $Shot) | Out-Null } catch {} }
  [KaiDlg1]::Key([long]$Hwnd, $Vk)
} elseif ($Action -eq 'shot') { [KaiDlg1]::Shot([long]$Hwnd, $Shot) }
`;

let ready = null;
function setup(cfg) {
  const dir = path.join(cfg.workDir, 'dialogs');
  if (ready && ready.dir === dir) return ready;
  fs.mkdirSync(dir, { recursive: true });
  const ps1 = path.join(dir, 'kai_dialogs_v1.ps1');
  try { if (!fs.existsSync(ps1) || fs.readFileSync(ps1, 'utf8') !== PS1) fs.writeFileSync(ps1, PS1, 'utf8'); } catch {}
  ready = { dir, ps1, dll: path.join(dir, 'KaiDlg1.dll'), log: path.join(dir, 'log.jsonl') };
  return ready;
}
function ps(cfg, args, timeout = 20000) {
  const s = setup(cfg);
  return new Promise((resolve) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', s.ps1, '-Dll', s.dll, ...args],
    { windowsHide: true, timeout, encoding: 'utf8' }, (err, out) => resolve(err ? '' : String(out || ''))));
}
function log(cfg, entry) { try { fs.appendFileSync(setup(cfg).log, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n'); } catch {} }

// All visible windows of the given processes, classified.
export async function listWindows(cfg, host) {
  if (process.platform !== 'win32') return [];
  const procs = PROCS[host] || [host];
  const out = await ps(cfg, ['-Procs', procs.join(','), '-Action', 'list']);
  return out.split(/\r?\n/).filter(l => l.includes('\t')).map(l => {
    const [pid, hwnd, cls, title, ownerEnabled, lastPopup, enabled, w, h, kids] = l.split('\t');
    const parts = (kids || '').split('|').filter(Boolean).map(k => { const i = k.indexOf(':'); return { cls: k.slice(0, i), text: k.slice(i + 1) }; }).filter(p => !/^(DroverLord - .*|OS_\w+|SubWindow|Chrome Legacy Window|AE MCP Bridge)$/.test(p.text));
    return { pid: +pid, hwnd: +hwnd, cls, title, owned: ownerEnabled !== '-', ownerEnabled: ownerEnabled === '1', lastPopup: lastPopup === '1', enabled: enabled === '1', w: +w, h: +h,
      buttons: parts.filter(p => /button/i.test(p.cls)).map(p => p.text.replace(/&/g, '').trim()), texts: parts.map(p => p.text.replace(/&/g, '').trim()) };
  });
}
// The modal dialogs among them: a standard #32770 dialog, or the active popup of a disabled (= blocked) owner window.
export async function findDialogs(cfg, host) {
  const wins = await listWindows(cfg, host);
  const dialogs = wins.filter(w => !HELPER.test(w.cls) && w.w > 60 && w.h > 40 && (w.cls === '#32770' || (w.owned && !w.ownerEnabled && w.lastPopup)));
  // An app whose main window is disabled but shows no dialog we can see is blocked by something we cannot read.
  const blockedMain = !dialogs.length && wins.some(w => !w.owned && !w.enabled && w.w > 400 && w.h > 300 && !HELPER.test(w.cls));
  return { dialogs, blockedMain };
}
export function judge(d, label) {
  const all = [d.title, ...d.texts].join(' | ');
  if (BLOCK.test(all)) return { act: 'leave', why: 'needs a real choice' };
  if (PROGRESS.test(all)) return { act: 'leave', why: 'progress window (Enter would cancel it)' };
  if (d.buttons.length && d.buttons.every(b => CANCEL_ONLY.test(b))) return { act: 'leave', why: 'its only button is Cancel/Stop' };
  if (/render|export|encode/i.test(label || '') && !d.texts.length) return { act: 'leave', why: 'unreadable window during a render/export' };
  return { act: 'press' };
}
const nameOf = (d) => d.title ? '"' + d.title + '"' : 'an untitled alert' + (d.texts.length ? ' ("' + d.texts.filter(t => !d.buttons.includes(t)).join(' ').slice(0, 120) + '")' : '');
async function press(cfg, d, vk, tag) {
  const shot = path.join(setup(cfg).dir, `${Date.now()}_${tag}.png`);
  await ps(cfg, vk ? ['-Action', 'press', '-Hwnd', String(d.hwnd), '-Vk', String(vk), '-Shot', shot] : ['-Action', 'shot', '-Hwnd', String(d.hwnd), '-Shot', shot]);
  return fs.existsSync(shot) ? shot : null;
}

// One watcher per job. Call tick() inside the wait loop (not awaited; it throttles itself).
export function createWatcher(cfg, host, { label, enabled = true } = {}) {
  const on = enabled && cfg.dialogWatch !== false && process.platform === 'win32' && !process.env.KAI_AE_MOCK;
  const seen = new Map(); const handled = []; let busy = false, last = 0, blocked = false;
  async function step() {
    const { dialogs, blockedMain } = await findDialogs(cfg, host);
    blocked = blockedMain;
    const now = Date.now();
    for (const d of dialogs) {
      const rec = seen.get(d.hwnd) || { first: now, stage: 0 };
      seen.set(d.hwnd, rec);
      if (now - rec.first < 1500) continue; // must still be there on a later look (skips flashes)
      const v = judge(d, label);
      if (v.act === 'leave' || rec.stage >= 2) {
        if (rec.stage < 9) { const why = rec.stage >= 2 ? 'did not close with Enter or Escape' : v.why; rec.stage = 9;
          const e = { host, dialog: nameOf(d), buttons: d.buttons, action: 'left for you', why, shot: await press(cfg, d, 0, 'left') };
          handled.push(e); log(cfg, { ...e, label }); }
        continue;
      }
      const vk = rec.stage === 0 ? 13 : 27; rec.stage++;
      const e = { host, dialog: nameOf(d), buttons: d.buttons, action: vk === 13 ? 'pressed Enter (default button)' : 'pressed Escape', shot: await press(cfg, d, vk, vk === 13 ? 'enter' : 'esc') };
      handled.push(e); log(cfg, { ...e, label });
    }
  }
  return {
    handled,
    tick() {
      if (!on || busy || Date.now() - last < 2000) return;
      busy = true; last = Date.now();
      step().catch(() => {}).finally(() => { busy = false; });
    },
    summary() {
      const left = handled.filter(h => h.action === 'left for you');
      if (left.length) return 'Popup needs you: ' + left.map(h => h.dialog + ' (' + h.why + (h.shot ? ', screenshot ' + h.shot : '') + ')').join('; ') + '. ';
      if (blocked) return 'The app looks blocked by a window the watcher cannot read. ';
      return '';
    },
  };
}

// Run the watcher right now until no pressable dialog is left (max ~10s). Returns what it did.
export async function clearDialogs(cfg, host, { label } = {}) {
  const w = createWatcher(cfg, host, { label });
  for (let i = 0; i < 6; i++) {
    const { dialogs } = await findDialogs(cfg, host);
    if (!dialogs.length) break;
    await new Promise(r => setTimeout(r, 1600));
    w.tick(); await new Promise(r => setTimeout(r, 2100));
  }
  return w.handled;
}
