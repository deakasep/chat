// Menjalankan PowerShell di Windows (fallback ke shell biasa di Mac/Linux untuk tes).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const IS_WIN = process.platform === 'win32';
const MAX_OUTPUT = 40000;

const PREFIX = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  "$ProgressPreference = 'SilentlyContinue'",
  '',
].join('\r\n');

function trimOutput(s) {
  if (s.length <= MAX_OUTPUT) return s;
  const head = s.slice(0, 12000);
  const tail = s.slice(-26000);
  return head + `\n\n... [${s.length - 38000} karakter dipotong] ...\n\n` + tail;
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  } else {
    try { child.kill('SIGKILL'); } catch {}
  }
}

/**
 * Jalankan script PowerShell.
 * opts: { timeoutSec, onOutput(chunk), signal, env, file (path .ps1 yang sudah ada) }
 * return: { code, output, timedOut, aborted }
 */
function runPowerShell(command, opts = {}) {
  const { timeoutSec = 600, onOutput, signal, env = {}, file } = opts;
  return new Promise((resolve) => {
    let scriptPath = file;
    let tmp = null;
    if (!scriptPath) {
      tmp = path.join(os.tmpdir(), 'chat-agent-' + crypto.randomBytes(6).toString('hex') + (IS_WIN ? '.ps1' : '.sh'));
      // UTF-8 dengan BOM supaya PowerShell 5.1 membaca karakter non-ASCII dengan benar
      fs.writeFileSync(tmp, IS_WIN ? '﻿' + PREFIX + command : command, 'utf8');
      scriptPath = tmp;
    }

    const child = IS_WIN
      ? spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
          windowsHide: true,
          env: { ...process.env, ...env },
        })
      : spawn('/bin/sh', [scriptPath], { env: { ...process.env, ...env } });

    let output = '';
    let timedOut = false;
    let aborted = false;
    let finished = false;

    const onData = (d) => {
      const s = d.toString('utf8');
      output += s;
      if (output.length > MAX_OUTPUT * 4) output = output.slice(0, 12000) + '\n...\n' + output.slice(-MAX_OUTPUT * 2);
      if (onOutput) onOutput(s);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(1, timeoutSec) * 1000);

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const done = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (tmp) fs.unlink(tmp, () => {});
      resolve({ code, output: trimOutput(output), timedOut, aborted });
    };
    child.on('close', (code) => done(code));
    child.on('error', (err) => {
      output += '\n[Gagal menjalankan PowerShell] ' + err.message;
      done(-1);
    });
  });
}

module.exports = { runPowerShell, IS_WIN };
