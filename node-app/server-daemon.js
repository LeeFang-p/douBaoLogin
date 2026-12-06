'use strict';

/**
 * 服务守护启动器：以 detached 模式拉起 server/index.js，
 * 使其脱离当前 shell/任务生命周期（父进程退出不影响服务）。
 * 日志追加写入 server.log / server.err.log。
 *
 * 用法：node server-daemon.js   （前台运行 1 秒即返回）
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const dir = __dirname;
const log = fs.openSync(path.join(dir, 'server.log'), 'a');
const errLog = fs.openSync(path.join(dir, 'server.err.log'), 'a');

const child = spawn(process.execPath, ['server/index.js'], {
  cwd: dir,
  detached: true, // Windows 下创建新进程组，父 shell 终止不会连带杀掉服务
  stdio: ['ignore', log, errLog],
});
child.unref();

console.log(`[daemon] 服务已独立启动 PID=${child.pid}`);
console.log('[daemon] 日志：node-app/server.log / server.err.log');
