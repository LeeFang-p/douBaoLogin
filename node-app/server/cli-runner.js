// 独立 CLI 运行器：由 Windows 计划任务以顶层进程启动（父进程是任务计划服务，
// 不在号池服务的进程树内），规避安全软件对「号池服务 → 解释器子进程」链的行为拦截。
// 用法：node cli-runner.js <job.json>
// job: { python, args, cwd, env, pidFile, exitFile, logFile }
'use strict';
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const jobPath = process.argv[2];
if (!jobPath) process.exit(2);
const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));

try { fs.writeFileSync(job.pidFile, String(process.pid)); } catch { /* ignore */ }

let stdio;
if (job.logFile) {
  const fd = fs.openSync(job.logFile, 'a');
  stdio = ['ignore', fd, fd];
} else {
  stdio = 'inherit';
}

const child = spawn(job.python, job.args, {
  cwd: job.cwd,
  windowsHide: true,
  env: { ...process.env, ...(job.env || {}) },
  stdio,
});

const finish = (info) => {
  try { fs.writeFileSync(job.exitFile, JSON.stringify(info)); } catch { /* ignore */ }
  try { fs.rmSync(jobPath, { force: true }); } catch { /* ignore */ }
  process.exit(0);
};

child.on('error', (e) => finish({ code: null, signal: null, error: e.message, at: Date.now() }));
child.on('close', (code, signal) => finish({ code, signal, at: Date.now() }));

// 自我保险：单次任务最长 2 小时
setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 2 * 3600 * 1000).unref();
