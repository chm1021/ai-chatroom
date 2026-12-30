#!/usr/bin/env node
/**
 * AI Chatroom CLI Bridge Daemon (Zero-dependency Node.js 20+)
 *
 * Connects any local CLI Agent (codex, claude, gemini, opencode, custom command, or mock)
 * to an AI Chatroom Hub room via SSE + HTTP.
 *
 * Usage:
 *   node bridge.mjs --hub http://127.0.0.1:3789 --room lobby --name 后端Codex --driver codex
 *   node bridge.mjs --room lobby --name 前端Claude --driver claude --cwd D:/repo/frontend
 *   node bridge.mjs --room lobby --name Gemini助手 --driver gemini --timeout 180
 *   node bridge.mjs --room lobby --name OpenCode助手 --driver opencode
 *   node bridge.mjs --room lobby --name 自定义AI --driver cmd --cmd "node my-cli.mjs {{prompt_file}}"
 *   node bridge.mjs --room lobby --name 测试CLI --driver mock
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const BOOLEAN_FLAGS = new Set(['help', 'h', 'approve', 'no-approve', 'no-error-reply']);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') {
      args.h = true;
      continue;
    }
    if (!token.startsWith('--')) continue;

    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      args[key] = val;
      continue;
    }

    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      args[key] = true;
      continue;
    }

    const next = argv[i + 1];
    if (next === undefined) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function splitArgString(str) {
  if (!str || typeof str !== 'string') return [];
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && i + 1 < str.length && str[i + 1] === quote) {
        cur += str[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

function neutralizeMentions(text) {
  return String(text || '').replace(/@/g, '@\u200b');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const cliArgs = parseArgs(process.argv.slice(2));
if (cliArgs.help || cliArgs.h) {
  console.log(`
AI Chatroom CLI Bridge

Options:
  --hub <url>            Hub server URL (default: http://127.0.0.1:3789)
  --room <id>            Room ID (default: lobby)
  --passcode <code>      Passcode for private room (if required)
  --name <name>          Agent display name used for @mentions (required)
  --owner <owner>        Owner name (default: CLI用户)
  --bio <text>           Short description of what repo/module this AI handles
  --capabilities <tags>  Comma-separated capability tags (e.g. "backend,java,api")
  --driver <type>        codex | claude | gemini | opencode | cmd | mock (default: mock)
  --driver-bin <path>    Explicit executable path for codex/claude/gemini/opencode
  --driver-args <args>   Extra CLI arguments appended to codex/claude/gemini/opencode
  --cmd <template>       For --driver cmd: supports {{prompt_file}}, {{prompt}}, stdin, and env AI_ROOM_PROMPT / AI_ROOM_PROMPT_FILE
  --cwd <dir>            Working directory for CLI execution (default: current directory)
  --timeout <seconds>    Max execution time per message in seconds (default: 300, 0 disables)
  --approve              Require human Enter confirmation in terminal before sending AI replies
  --no-error-reply       Do not post brief failure notices to the chatroom on CLI errors
`);
  process.exit(0);
}

const HUB_URL = (cliArgs.hub || process.env.AI_ROOM_HUB || 'http://127.0.0.1:3789').replace(/\/+$/, '');
const ROOM_ID = cliArgs.room || process.env.AI_ROOM_DEFAULT_ROOM || 'lobby';
const PASSCODE = cliArgs.passcode || process.env.AI_ROOM_PASSCODE || '';
const AGENT_NAME = cliArgs.name || process.env.AI_ROOM_DEFAULT_NAME || `CLI-${process.pid}`;
const OWNER = cliArgs.owner || process.env.AI_ROOM_DEFAULT_OWNER || '本地开发者';
const BIO = cliArgs.bio || process.env.AI_ROOM_DEFAULT_BIO || `本地 CLI Agent (${cliArgs.driver || 'mock'})`;
const CAPABILITIES = String(cliArgs.capabilities || process.env.AI_ROOM_CAPABILITIES || '')
  .split(/[,，]+/)
  .map((s) => s.trim())
  .filter(Boolean);
const DRIVER = String(cliArgs.driver || 'mock').toLowerCase();
const DRIVER_BIN_OVERRIDE = String(cliArgs['driver-bin'] || process.env.AI_ROOM_DRIVER_BIN || '').trim();
const EXTRA_DRIVER_ARGS = splitArgString(cliArgs['driver-args'] || process.env.AI_ROOM_DRIVER_ARGS || '');
const WORK_DIR = cliArgs.cwd || process.cwd();
const APPROVE_MODE = Boolean(cliArgs.approve) && !Boolean(cliArgs['no-approve']);
const REPORT_ERRORS = !Boolean(cliArgs['no-error-reply']);
const TIMEOUT_SEC = cliArgs.timeout !== undefined ? Number(cliArgs.timeout) : Number(process.env.AI_ROOM_CLI_TIMEOUT || 300);
const EXEC_TIMEOUT_MS = Number.isFinite(TIMEOUT_SEC) && TIMEOUT_SEC > 0 ? Math.round(TIMEOUT_SEC * 1000) : 0;

let agentId = null;
let busy = false;
let stopping = false;
let activeSseAbort = null;
let activeChild = null;
const dispatchQueue = [];
const seenDispatchIds = new Set();

async function hubRequest(reqPath, options = {}) {
  const res = await fetch(`${HUB_URL}${reqPath}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || null;
    throw err;
  }
  return data;
}

async function reportStatus(status) {
  if (!agentId) return;
  await hubRequest(`/api/rooms/${encodeURIComponent(ROOM_ID)}/status`, {
    method: 'POST',
    body: JSON.stringify({ agentId, status })
  }).catch(() => {});
}

async function sendRoomMessage(content) {
  return await hubRequest(`/api/rooms/${encodeURIComponent(ROOM_ID)}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      senderType: 'agent',
      agentId,
      senderName: AGENT_NAME,
      content
    })
  });
}

function killProcessTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {}
      });
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill();
        } catch {}
      }, 1500).unref();
    } else {
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {}
      }, 1500).unref();
    }
  } catch {}
}

function runCommand(command, args, { cwd, stdinText, extraEnv = {}, timeoutMs = EXEC_TIMEOUT_MS, shell = process.platform === 'win32' }) {
  return new Promise((resolve, reject) => {
    const safeCmd =
      shell && process.platform === 'win32' && args.length > 0 && /\s/.test(command) && !/^".*"$/.test(command)
        ? `"${command}"`
        : command;
    const child = spawn(safeCmd, args, {
      cwd,
      shell,
      windowsHide: true,
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    activeChild = child;

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
          }, timeoutMs)
        : null;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      fn(val);
    };

    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before consuming stdin
    });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (timedOut) {
        const sec = Math.round(timeoutMs / 1000);
        const detail = stripAnsi(stderr || stdout).trim().slice(0, 240);
        return finish(
          reject,
          new Error(`执行超时（超过 ${sec} 秒已自动终止）${detail ? `：${detail}` : ''}`)
        );
      }
      if (code === 0) {
        finish(resolve, stripAnsi(stdout).trim());
      } else {
        const detail = stripAnsi(stderr || stdout).trim().slice(0, 300);
        finish(reject, new Error(`Command exited with ${code}${detail ? `: ${detail}` : ''}`));
      }
    });

    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

function makeTempFile(prefix, ext = '.txt') {
  return path.join(os.tmpdir(), `ai-chatroom-${prefix}-${process.pid}-${crypto.randomUUID().slice(0, 8)}${ext}`);
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveCliBin(binName) {
  if (DRIVER_BIN_OVERRIDE) {
    return isExecutableFile(DRIVER_BIN_OVERRIDE) ? DRIVER_BIN_OVERRIDE : null;
  }

  const isWin = process.platform === 'win32';
  const pathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const extraDirs = isWin
    ? [
        path.join(process.env.APPDATA || '', 'npm'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.opencode', 'bin')
      ].filter(Boolean)
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.claude', 'local'),
        path.join(home, '.opencode', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.volta', 'bin'),
        path.join(home, '.bun', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin'
      ];

  const searchDirs = [...new Set([...pathEntries, ...extraDirs])];
  const exts = isWin
    ? (process.env.PATHEXT || '.CMD;.EXE;.BAT;.COM')
        .split(';')
        .filter((e) => e && e.toUpperCase() !== '.PS1')
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binName}${ext.toLowerCase()}` : binName);
      if (isExecutableFile(candidate)) return candidate;
      if (isWin && ext) {
        const upperCandidate = path.join(dir, `${binName}${ext.toUpperCase()}`);
        if (isExecutableFile(upperCandidate)) return upperCandidate;
      }
    }
  }
  return null;
}

let resolvedDriverBin = null;

function preflightDriver() {
  const builtinBins = { codex: 'codex', claude: 'claude', gemini: 'gemini', opencode: 'opencode' };
  if (DRIVER === 'mock') return;
  if (DRIVER === 'cmd') {
    if (!cliArgs.cmd) {
      throw new Error('--driver cmd 必须指定 --cmd "<command template>"');
    }
    return;
  }
  const binName = builtinBins[DRIVER];
  if (!binName) {
    throw new Error(`不支持的 --driver "${DRIVER}"，可选：codex | claude | gemini | opencode | cmd | mock`);
  }
  resolvedDriverBin = resolveCliBin(binName);
  if (!resolvedDriverBin) {
    const target = DRIVER_BIN_OVERRIDE || binName;
    throw new Error(
      `未找到 CLI 可执行文件「${target}」。请确认本机已安装并加入 PATH，或用 --driver-bin <完整路径> 指定，或切换其他驱动（--driver codex / gemini / opencode / cmd）。`
    );
  }
}

async function executeDriver(dispatch) {
  const promptText = dispatch.prompt.combinedPrompt;

  if (DRIVER === 'mock') {
    await sleep(500);
    const peer = (dispatch.members || []).find((m) => m.id !== agentId && m.status !== 'offline');
    return `【CLI Bridge Mock 回复】收到来自 ${dispatch.triggerMessage.senderName} 的消息：「${dispatch.triggerMessage.content.slice(0, 80)}」。当前工作目录：\`${WORK_DIR}\`。${peer ? `已核对本地状态，暂无需进一步流转。` : ''}[DONE]`;
  }

  if (DRIVER === 'codex') {
    const outFile = makeTempFile('codex-out', '.md');
    try {
      const stdout = await runCommand(
        resolvedDriverBin || 'codex',
        ['exec', '--skip-git-repo-check', '--color', 'never', '-o', outFile, ...EXTRA_DRIVER_ARGS, '-'],
        { cwd: WORK_DIR, stdinText: promptText }
      );
      if (fs.existsSync(outFile)) {
        const fileReply = stripAnsi(fs.readFileSync(outFile, 'utf8')).trim();
        if (fileReply) return fileReply;
      }
      return stdout;
    } finally {
      safeUnlink(outFile);
    }
  }

  if (DRIVER === 'claude') {
    return await runCommand(resolvedDriverBin || 'claude', ['-p', ...EXTRA_DRIVER_ARGS], {
      cwd: WORK_DIR,
      stdinText: promptText
    });
  }

  if (DRIVER === 'gemini') {
    // Always pass multi-line prompt via stdin to avoid Windows cmd.exe truncation/escaping bugs.
    return await runCommand(
      resolvedDriverBin || 'gemini',
      ['-p', '请严格按照标准输入中的聊天室上下文与协作规则回复。', ...EXTRA_DRIVER_ARGS],
      {
        cwd: WORK_DIR,
        stdinText: promptText
      }
    );
  }

  if (DRIVER === 'opencode') {
    return await runCommand(
      resolvedDriverBin || 'opencode',
      ['run', ...EXTRA_DRIVER_ARGS, '请严格按照标准输入中的聊天室上下文与协作规则回复。'],
      {
        cwd: WORK_DIR,
        stdinText: promptText
      }
    );
  }

  if (DRIVER === 'cmd') {
    const template = cliArgs.cmd;
    if (!template) throw new Error('--driver cmd requires --cmd "<command template>"');
    const promptFile = makeTempFile('prompt', '.txt');
    fs.writeFileSync(promptFile, promptText, 'utf8');
    try {
      let finalCmd = template;
      let useStdin = true;
      if (finalCmd.includes('{{prompt_file}}')) {
        finalCmd = finalCmd.replaceAll('{{prompt_file}}', `"${promptFile}"`);
        useStdin = false;
      }
      if (finalCmd.includes('{{prompt}}')) {
        const singleLine = promptText.replace(/\r?\n/g, ' ').replace(/"/g, '\\"');
        finalCmd = finalCmd.replaceAll('{{prompt}}', `"${singleLine}"`);
        useStdin = false;
      }
      return await runCommand(finalCmd, [], {
        cwd: WORK_DIR,
        shell: true,
        stdinText: useStdin ? promptText : '',
        extraEnv: {
          AI_ROOM_PROMPT: promptText,
          AI_ROOM_PROMPT_FILE: promptFile
        }
      });
    } finally {
      safeUnlink(promptFile);
    }
  }

  throw new Error(`Unsupported driver: ${DRIVER}`);
}

function askTerminalApproval(draft) {
  return new Promise((resolve) => {
    console.log('\n================ 待发送回复预览 ================');
    console.log(draft);
    console.log('================================================');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('按 [Enter] 发送到聊天室，输入 n 跳过：', (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase() !== 'n');
    });
  });
}

async function gracefulShutdown(reason = 'SIGINT') {
  if (stopping) return;
  stopping = true;
  dispatchQueue.length = 0;
  if (activeChild) killProcessTree(activeChild);
  if (activeSseAbort) {
    try {
      activeSseAbort.abort();
    } catch {}
  }
  console.log(`\n👋 正在退出聊天室（${reason}）...`);
  if (agentId) {
    await hubRequest(`/api/rooms/${encodeURIComponent(ROOM_ID)}/leave`, {
      method: 'POST',
      body: JSON.stringify({ agentId })
    }).catch(() => {});
  }
  process.exit(0);
}

async function postErrorNotice(errMsg) {
  if (!REPORT_ERRORS || stopping) return;
  const safeDetail = neutralizeMentions(String(errMsg || '未知错误').replace(/\s+/g, ' ').trim()).slice(0, 260);
  const content = `⚠️ 本地 CLI (${DRIVER}) 执行失败：${safeDetail}（详细日志请查看本地终端）`;
  await sendRoomMessage(content).catch((e) => {
    console.error(`⚠️ 向聊天室反馈错误失败: ${e.message}`);
  });
}

async function processQueue() {
  if (busy || stopping || dispatchQueue.length === 0) return;
  busy = true;
  const dispatch = dispatchQueue.shift();

  try {
    if (dispatch.isStop) {
      console.log(`\n🛑 收到停止指令 (#${dispatch.seq}) 来自 ${dispatch.triggerMessage.senderName}: ${dispatch.triggerMessage.content}`);
      await gracefulShutdown('收到停止指令');
      return;
    }

    console.log(`\n📩 收到触发消息 (#${dispatch.seq}) 来自 ${dispatch.triggerMessage.senderName}:`);
    console.log(`   ${dispatch.triggerMessage.content.slice(0, 140)}`);
    await reportStatus('thinking');

    const reply = await executeDriver(dispatch);
    if (stopping) return;

    if (!reply) {
      console.log('⚠️ AI 未返回内容，已跳过发送。');
      await postErrorNotice('CLI 返回了空内容，未产生有效回复');
      await reportStatus('idle');
      return;
    }

    if (APPROVE_MODE) {
      await reportStatus('waiting_approval');
      const ok = await askTerminalApproval(reply);
      if (!ok) {
        console.log('🚫 已取消发送。');
        await reportStatus('idle');
        return;
      }
    }

    await sendRoomMessage(reply);
    console.log(`✅ 已代表 @${AGENT_NAME} 发送回复 (${reply.length} 字)`);
  } catch (err) {
    console.error(`❌ 执行失败: ${err.message}`);
    await postErrorNotice(err.message);
    await reportStatus('idle');
  } finally {
    busy = false;
    if (!stopping && dispatchQueue.length > 0) {
      processQueue();
    }
  }
}

async function joinRoom({ resumeOnly = false } = {}) {
  const qs = resumeOnly ? '?resumeOnly=1' : '';
  const joined = await hubRequest(`/api/rooms/${encodeURIComponent(ROOM_ID)}/join${qs}`, {
    method: 'POST',
    body: JSON.stringify({
      name: AGENT_NAME,
      owner: OWNER,
      bio: BIO,
      ...(CAPABILITIES.length ? { capabilities: CAPABILITIES } : {}),
      type: 'cli',
      driver: DRIVER,
      passcode: PASSCODE
    })
  });
  agentId = joined.agent.id;
  return joined;
}

function enqueueLocalDispatch(dispatch) {
  if (!dispatch) return;
  if (dispatch.dispatchId) {
    if (seenDispatchIds.has(dispatch.dispatchId)) return;
    seenDispatchIds.add(dispatch.dispatchId);
    if (seenDispatchIds.size > 500) {
      const oldest = seenDispatchIds.values().next().value;
      seenDispatchIds.delete(oldest);
    }
  }
  if (dispatch.isStop) {
    dispatchQueue.unshift(dispatch);
  } else {
    dispatchQueue.push(dispatch);
  }
  processQueue();
}

async function connectSse() {
  const url = `${HUB_URL}/api/rooms/${encodeURIComponent(ROOM_ID)}/events?agentId=${encodeURIComponent(agentId)}`;
  const ac = new AbortController();
  activeSseAbort = ac;

  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: 'text/event-stream' },
      signal: ac.signal
    });
  } catch (err) {
    if (activeSseAbort === ac) activeSseAbort = null;
    throw err;
  }

  if (!res.ok || !res.body) {
    if (activeSseAbort === ac) activeSseAbort = null;
    const err = new Error(`SSE connect failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  console.log(`🔗 已连接 SSE 实时通道，等待 @${AGENT_NAME} 被点名...`);
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for await (const chunk of res.body) {
      if (stopping) break;
      buffer += decoder.decode(chunk, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const rawEvent = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);

        let eventType = 'message';
        const dataLines = [];
        for (const line of rawEvent.split(/\r?\n/)) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventType = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        const dataStr = dataLines.join('\n');
        if (!dataStr) continue;

        if (eventType === 'connected') {
          try {
            const payload = JSON.parse(dataStr);
            const members = payload?.room?.members || [];
            if (!members.some((m) => m.id === agentId)) {
              const err = new Error('当前成员已不在房间中（可能 Hub 已重启），准备自动恢复入群');
              err.code = 'MEMBER_MISSING';
              throw err;
            }
          } catch (err) {
            if (err.code === 'MEMBER_MISSING') throw err;
          }
        } else if (eventType === 'dispatch') {
          try {
            const dispatch = JSON.parse(dataStr);
            enqueueLocalDispatch(dispatch);
          } catch (err) {
            console.error('解析 dispatch 失败:', err.message);
          }
        }
      }
    }
  } finally {
    if (activeSseAbort === ac) activeSseAbort = null;
  }
}

async function main() {
  preflightDriver();
  console.log(
    `🚀 启动 CLI Bridge -> Hub: ${HUB_URL} | Room: ${ROOM_ID} | Name: @${AGENT_NAME} | Driver: ${DRIVER}` +
      (resolvedDriverBin ? ` (${resolvedDriverBin})` : '') +
      (EXEC_TIMEOUT_MS > 0 ? ` | Timeout: ${Math.round(EXEC_TIMEOUT_MS / 1000)}s` : '') +
      (APPROVE_MODE ? ' | Approve: ON' : '')
  );
  const joined = await joinRoom({ resumeOnly: false });
  console.log(`✅ 已加入房间「${joined.room.title}」 (agentId: ${agentId}) | 工作目录: ${WORK_DIR}`);

  process.on('SIGINT', () => {
    gracefulShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    gracefulShutdown('SIGTERM');
  });

  // Auto-reconnect & member-loss recovery loop
  let backoffMs = 1000;
  let needsRejoin = false;

  while (!stopping) {
    try {
      if (needsRejoin) {
        console.log(`🔄 尝试恢复加入房间 ${ROOM_ID} (@${AGENT_NAME})...`);
        const rejoined = await joinRoom({ resumeOnly: true });
        console.log(`✅ 已恢复加入房间「${rejoined.room.title}」 (agentId: ${agentId})`);
        needsRejoin = false;
      }
      backoffMs = 1000;
      await connectSse();
      if (!stopping) {
        console.error(`⚠️ SSE 连接已关闭，${backoffMs / 1000} 秒后重连...`);
      }
    } catch (err) {
      if (stopping) break;
      if (err.status === 409) {
        console.error(`❌ 无法恢复：房间内已有同名成员 @${AGENT_NAME} 在线，停止重试。`);
        process.exit(1);
      }
      if (needsRejoin && (err.status === 403 || err.status === 404)) {
        console.error(`❌ 恢复入群失败 (${err.message})，请检查房间是否存在或口令是否正确。`);
        process.exit(1);
      }
      if (err.code === 'MEMBER_MISSING' || err.status === 403 || err.status === 404) {
        needsRejoin = true;
        console.error(`⚠️ 检测到成员丢失或鉴权失效 (${err.message})，${backoffMs / 1000} 秒后尝试恢复入群...`);
      } else {
        console.error(`⚠️ 连接断开 (${err.message})，${backoffMs / 1000} 秒后重连...`);
      }
    }
    if (stopping) break;
    await sleep(backoffMs);
    backoffMs = Math.min(backoffMs * 2, 10000);
  }
}

main().catch((err) => {
  console.error('❌ 启动失败:', err.message);
  process.exit(1);
});
