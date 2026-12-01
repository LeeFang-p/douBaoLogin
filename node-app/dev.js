#!/usr/bin/env node
'use strict';

/** 一键启动：后端 API（3001）+ 前端 Vite（5173）。 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const isWin = process.platform === 'win32';
const children = [];

function run(name, command, cwd) {
  const child = spawn(command, {
    cwd,
    shell: true,
    stdio: 'inherit',
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  child.on('exit', (code) => {
    console.log(`\n[${name}] 进程退出，code=${code}`);
    shutdown(code || 0);
  });
  children.push(child);
  return child;
}

function shutdown(code) {
  for (const child of children) {
    if (!child.killed) {
      try {
        if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
        else child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log('启动后端 API：http://localhost:3001');
run('server', 'node index.js', path.join(__dirname, 'server'));

console.log('启动前端：http://localhost:5173');
run('web', 'npm run dev', path.join(__dirname, 'web'));
