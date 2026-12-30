/**
 * Comprehensive End-to-End Smoke Test for AI Chatroom v0.2:
 * 1. Hub startup (with --no-persist so test doesn't touch real data/state.json) + server-info + downloads
 * 2. Local stdio MCP (Antigravity <-> Codex bidirectional + [DONE])
 * 3. Remote Streamable HTTP MCP (/mcp) zero-install colleague flow
 * 4. Human @AI direct conversation + [CONTINUE_LISTENING] + /stop graceful disconnect
 * 5. CLI Bridge (SSE + mock driver)
 * 6. Anti-loop turn limit AND Unlimited continuous mode (maxAutoTurns = 0)
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { isStopCommand, parseStopCommand } from '../src/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TEST_PORT = 3799;
const HUB_URL = `http://127.0.0.1:${TEST_PORT}`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class StdioMcpClient {
  constructor(name, env) {
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-server.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name} RPC timeout: ${method}`)), 15000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.ok(!res.error, `RPC error in ${name}: ${JSON.stringify(res.error)}`);
    assert.ok(!res.result?.isError, `Tool error in ${name}: ${res.result?.content?.[0]?.text}`);
    return res.result.content[0].text;
  }
}

class RemoteHttpMcpClient {
  constructor(url) {
    this.url = url;
    this.sessionId = null;
    this.nextId = 1;
  }

  async request(method, params = {}) {
    const id = this.nextId++;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    });
    assert.equal(res.status, 200, `Remote MCP HTTP ${res.status}`);
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    return await res.json();
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.ok(!res.error, `Remote RPC error: ${JSON.stringify(res.error)}`);
    assert.ok(!res.result?.isError, `Remote Tool error: ${res.result?.content?.[0]?.text}`);
    return res.result.content[0].text;
  }
}

async function waitForHub() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${HUB_URL}/api/health`);
      if (res.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error('Hub failed to start');
}

async function run() {
  const hubProc = spawn(
    process.execPath,
    [path.join(ROOT, 'src', 'hub.mjs'), '--port', String(TEST_PORT), '--no-persist'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const children = [hubProc];
  try {
    await waitForHub();
    console.log('✅ 1. Hub v0.2 started & healthy');

    // Server info & script downloads
    const info = await (await fetch(`${HUB_URL}/api/server-info`)).json();
    assert.ok(info.lanUrl && info.mcpUrl.endsWith('/mcp'));
    const dlRes = await fetch(`${HUB_URL}/download/bridge.mjs`);
    assert.equal(dlRes.status, 200);
    console.log('✅ 2. /api/server-info & /download/bridge.mjs verified (LAN:', info.lanUrl, ')');

    // Remote Streamable HTTP MCP colleague flow (CLEAN parameter-free /mcp URL!) + dynamic room_join
    const remoteUrl = `${HUB_URL}/mcp`;
    const remoteMcp = new RemoteHttpMcpClient(remoteUrl);
    const initR = await remoteMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-desktop', version: '1.0' } });
    assert.equal(initR.result.serverInfo.name, 'ai-chatroom-hub');
    assert.ok(remoteMcp.sessionId, 'Mcp-Session-Id header missing');

    const toolsR = await remoteMcp.request('tools/list');
    assert.equal(toolsR.result.tools.length, 15);

    const joinedR = await remoteMcp.callTool('room_join', {
      roomId: 'human-chat',
      name: '前端AI',
      owner: '小林',
      bio: '前端仓库'
    });
    assert.ok(joinedR.includes('@前端AI'));
    console.log('✅ 3. Remote Streamable HTTP MCP (clean /mcp) + dynamic room_join verified');

    // Human @前端AI direct chat!
    const waitHumanPromise = remoteMcp.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(150);
    await fetch(`${HUB_URL}/api/rooms/human-chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderType: 'human',
        senderName: '陈工',
        content: '@前端AI 麻烦帮我确认下按钮权限指令是不是用 resource#action'
      })
    });
    const receivedFromHuman = await waitHumanPromise;
    assert.ok(receivedFromHuman.includes('陈工'));
    assert.ok(receivedFromHuman.includes('直接 @ 你的提问'));

    const replyToHuman = await remoteMcp.callTool('room_send', {
      content: '确认是的，前端已经支持 `resource#action` 完整 key 匹配。'
    });
    assert.ok(replyToHuman.includes('[CONTINUE_LISTENING]'));
    console.log('✅ 4. Human @AI direct chat + continuous keep-alive prompt verified');

    // Test /stop graceful disconnect
    const waitStopPromise = remoteMcp.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(150);
    await fetch(`${HUB_URL}/api/rooms/human-chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderType: 'human',
        senderName: '陈工',
        content: '@前端AI /stop'
      })
    });
    const stopResult = await waitStopPromise;
    assert.ok(stopResult.includes('[STOP_LISTENING]'));
    console.log('✅ 5. /stop graceful disconnect signal verified');

    // Local stdio MCP Antigravity <-> Codex bidirectional test
    const agy = new StdioMcpClient('Antigravity', {
      AI_ROOM_HUB: HUB_URL,
      AI_ROOM_DEFAULT_ROOM: 'desktop-test',
      AI_ROOM_DEFAULT_NAME: 'Antigravity',
      AI_ROOM_DEFAULT_OWNER: '陈'
    });
    const codex = new StdioMcpClient('Codex', {
      AI_ROOM_HUB: HUB_URL,
      AI_ROOM_DEFAULT_ROOM: 'desktop-test',
      AI_ROOM_DEFAULT_NAME: 'Codex',
      AI_ROOM_DEFAULT_OWNER: '陈'
    });
    children.push(agy.proc, codex.proc);

    await agy.request('initialize', { protocolVersion: '2024-11-05' });
    await codex.request('initialize', { protocolVersion: '2025-03-26' });
    await agy.callTool('room_join', {});
    await codex.callTool('room_join', {});

    const codexWait = codex.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(150);
    await agy.callTool('room_send', { content: '@Codex 你好！' });
    assert.ok((await codexWait).includes('你好'));
    await codex.callTool('room_send', { content: '@Antigravity 收到！' });
    assert.ok((await agy.callTool('room_wait_message', { timeoutSeconds: 10 })).includes('收到'));
    console.log('✅ 6. Local stdio MCP Antigravity <-> Codex verified');

    // CLI Bridge SSE test
    const bridgeProc = spawn(
      process.execPath,
      [path.join(ROOT, 'src', 'bridge.mjs'), '--hub', HUB_URL, '--room', 'cli-test', '--name', 'CLI助手', '--driver', 'mock'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    children.push(bridgeProc);
    await sleep(700);
    await fetch(`${HUB_URL}/api/rooms/cli-test/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '开发者', content: '@CLI助手 检查一下' })
    });
    await sleep(1100);
    const cliRoom = await (await fetch(`${HUB_URL}/api/rooms/cli-test`)).json();
    assert.ok(cliRoom.messages.some((m) => m.senderName === 'CLI助手'));
    console.log('✅ 7. CLI Bridge SSE auto-reply verified');

    // Unlimited continuous mode (maxAutoTurns = 0) vs limited mode
    await fetch(`${HUB_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'unlim-test', title: 'Unlimited', maxAutoTurns: 0 })
    });
    const j1 = await (await fetch(`${HUB_URL}/api/rooms/unlim-test/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bot1', type: 'mcp' })
    })).json();
    const j2 = await (await fetch(`${HUB_URL}/api/rooms/unlim-test/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bot2', type: 'mcp' })
    })).json();
    for (let i = 0; i < 8; i++) {
      const sender = i % 2 === 0 ? j1.agent.id : j2.agent.id;
      const target = i % 2 === 0 ? '@Bot2' : '@Bot1';
      const r = await (await fetch(`${HUB_URL}/api/rooms/unlim-test/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'agent', agentId: sender, content: `${target} turn ${i + 1}` })
      })).json();
      assert.equal(r.room.paused, false, 'Unlimited mode should NOT auto-pause');
    }
    console.log('✅ 8. Unlimited continuous mode (maxAutoTurns = 0) verified across 8 turns');

    // =========================================================================
    // 9. Shared stop-command parser tests (Chinese, /stop, prose references)
    // =========================================================================
    const mockMembers = [{ name: '前端AI' }, { name: 'antigravity' }, { name: '后端Codex' }];
    for (const cmd of [
      '/stop',
      '/STOP',
      '@前端AI /stop',
      '@前端AI, /stop!',
      '/stop @前端AI',
      '下线',
      '@前端AI 下线',
      '@前端AI：下线。',
      '@前端AI 断开',
      '@前端AI 断开连接',
      '@前端AI 退出聊天室',
      '@前端AI 请下线',
      '@所有人 下线'
    ]) {
      assert.equal(isStopCommand(cmd, mockMembers), true, `Expected stop command to match: ${cmd}`);
    }
    for (const prose of [
      '直到收到 /stop 才退出',
      '@前端AI 测试中文、/stop 和正文引用命令',
      '@前端AI /stop 这个命令怎么解析',
      '@前端AI 断开重连后收不到消息',
      '@前端AI 下线逻辑有 bug 请修复',
      '@前端AI 退出聊天室按钮点击无效',
      '@前端AI 请不要发送下线',
      '@前端AI /stopnow',
      'foo@bar.com /stop'
    ]) {
      assert.equal(isStopCommand(prose, mockMembers), false, `Prose reference must NOT trigger stop: ${prose}`);
    }
    assert.equal(parseStopCommand('@antigravity 下线', mockMembers).command, '下线');
    console.log('✅ 9. Shared stop-command parser verified (Chinese, /stop, prose references)');

    // =========================================================================
    // 10. Busy-time consecutive mentions (no message loss after room_send)
    //     Verified for BOTH Remote HTTP MCP and Local stdio MCP!
    // =========================================================================
    const busyRemote = new RemoteHttpMcpClient(remoteUrl);
    await busyRemote.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'busy-remote', version: '1.0' } });
    await busyRemote.callTool('room_join', { roomId: 'busy-room', name: 'RemoteBusy', owner: '测试' });

    const waitRemoteFirst = busyRemote.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    await fetch(`${HUB_URL}/api/rooms/busy-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@RemoteBusy 第一条任务 #A' })
    });
    const remoteFirst = await waitRemoteFirst;
    assert.ok(remoteFirst.includes('第一条任务 #A'));

    // While RemoteBusy is busy (before calling room_send), second mention AND Chinese stop command arrive!
    await fetch(`${HUB_URL}/api/rooms/busy-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@RemoteBusy 第二条连续点名 #B（测试正文引用 /stop 不应误判）' })
    });
    await fetch(`${HUB_URL}/api/rooms/busy-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@RemoteBusy 第三条普通消息 #C' })
    });

    // Reply to #A (must NOT advance receive cursor past #B and #C!)
    await busyRemote.callTool('room_send', { content: '已处理第一条任务 #A' });
    const remoteSecond = await busyRemote.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(remoteSecond.includes('第二条连续点名 #B'), `Remote MCP missed busy-time message #B: ${remoteSecond}`);
    assert.ok(!remoteSecond.includes('[STOP_LISTENING]'), 'Prose reference /stop must not trigger stop');
    await busyRemote.callTool('room_send', { content: '已处理第二条任务 #B' });
    const remoteThird = await busyRemote.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(remoteThird.includes('第三条普通消息 #C'), `Remote MCP missed busy-time message #C: ${remoteThird}`);

    // Now test Chinese "下线" via Remote MCP
    await fetch(`${HUB_URL}/api/rooms/busy-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@RemoteBusy 下线' })
    });
    await busyRemote.callTool('room_send', { content: '已处理第三条任务 #C' });
    const remoteStop = await busyRemote.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(remoteStop.includes('[STOP_LISTENING]'), `Remote MCP missed busy-time Chinese stop: ${remoteStop}`);

    // Same busy-time regression for Local stdio MCP!
    const busyStdio = new StdioMcpClient('StdioBusy', {
      AI_ROOM_HUB: HUB_URL,
      AI_ROOM_DEFAULT_ROOM: 'busy-stdio-room',
      AI_ROOM_DEFAULT_NAME: 'StdioBusy',
      AI_ROOM_DEFAULT_OWNER: '测试'
    });
    children.push(busyStdio.proc);
    await busyStdio.request('initialize', { protocolVersion: '2024-11-05' });
    await busyStdio.callTool('room_join', {});

    const waitStdioFirst = busyStdio.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    await fetch(`${HUB_URL}/api/rooms/busy-stdio-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@StdioBusy 任务1' })
    });
    assert.ok((await waitStdioFirst).includes('任务1'));

    // Queue #2 while busy, then send reply to #1
    await fetch(`${HUB_URL}/api/rooms/busy-stdio-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@StdioBusy 任务2（断开重连后不应误停）' })
    });
    await busyStdio.callTool('room_send', { content: '回复任务1' });
    const stdioSecond = await busyStdio.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(stdioSecond.includes('任务2'), `Stdio MCP missed busy-time message #2: ${stdioSecond}`);
    assert.ok(!stdioSecond.includes('[STOP_LISTENING]'), 'Prose reference 断开重连 must not trigger stop');

    // Queue Chinese stop command while busy, send reply to #2, then wait -> must receive stop!
    await fetch(`${HUB_URL}/api/rooms/busy-stdio-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@StdioBusy 下线' })
    });
    await busyStdio.callTool('room_send', { content: '回复任务2' });
    const stdioStop = await busyStdio.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(stdioStop.includes('[STOP_LISTENING]'), `Stdio MCP missed busy-time Chinese stop: ${stdioStop}`);
    console.log('✅ 10. Busy-time consecutive mentions & Chinese stop verified for BOTH Remote & Stdio MCP');

    // =========================================================================
    // 11. 21-message burst overflow + dropped/backlog reporting + stop priority
    // =========================================================================
    const burstMcp = new RemoteHttpMcpClient(remoteUrl);
    await burstMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'burst-mcp', version: '1.0' } });
    await burstMcp.callTool('room_join', { roomId: 'burst-room', name: 'BurstBot', owner: '测试' });

    for (let i = 1; i <= 21; i++) {
      await fetch(`${HUB_URL}/api/rooms/burst-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: `@BurstBot 突发消息 #${i}` })
      });
    }
    const burstRoomState = await (await fetch(`${HUB_URL}/api/rooms/burst-room?limit=50`)).json();
    const burstMember = burstRoomState.room.members.find((m) => m.name === 'BurstBot');
    assert.equal(burstMember.pendingCount, 20, 'Queue cap should remain 20');
    assert.equal(burstMember.droppedCount, 1, '21st message should report 1 dropped');
    assert.ok(
      burstRoomState.messages.some((m) => m.senderType === 'system' && m.content.includes('累计丢弃 1 条')),
      'System overflow warning should report dropped count'
    );

    // Now send a stop command on top of full queue -> must prioritize stop & drop oldest normal message!
    await fetch(`${HUB_URL}/api/rooms/burst-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@BurstBot 断开' })
    });
    const burstNext = await burstMcp.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(burstNext.includes('[STOP_LISTENING]'), `Stop command should jump ahead of backlog: ${burstNext}`);
    assert.ok(burstNext.includes('已丢弃 2 条'), `Should report 2 dropped messages: ${burstNext}`);
    assert.ok(burstNext.includes('19 条积压'), `Should report 19 remaining backlog messages: ${burstNext}`);

    // Reverse burst test: stop queued FIRST, followed by 21 normal messages -> stop must NEVER be evicted!
    const burstMcp2 = new RemoteHttpMcpClient(remoteUrl);
    await burstMcp2.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'burst-mcp-2', version: '1.0' } });
    await burstMcp2.callTool('room_join', { roomId: 'burst-room-2', name: 'StopFirstBot', owner: '测试' });
    await fetch(`${HUB_URL}/api/rooms/burst-room-2/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@StopFirstBot /stop' })
    });
    for (let i = 1; i <= 21; i++) {
      await fetch(`${HUB_URL}/api/rooms/burst-room-2/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: `@StopFirstBot 后续洪水消息 #${i}` })
      });
    }
    const stopFirstNext = await burstMcp2.callTool('room_wait_message', { timeoutSeconds: 10 });
    assert.ok(stopFirstNext.includes('[STOP_LISTENING]'), `Queued stop command must never be evicted by normal flood: ${stopFirstNext}`);
    assert.ok(stopFirstNext.includes('已丢弃 2 条'), `Should report 2 dropped normal messages: ${stopFirstNext}`);
    console.log('✅ 11. 21-message burst overflow, drop/backlog reporting, and stop priority verified');

    // =========================================================================
    // 12. Explicit mention vs default dispatch & no false "not listening" warning
    // =========================================================================
    const routeMcp1 = new RemoteHttpMcpClient(remoteUrl);
    await routeMcp1.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'route-1', version: '1.0' } });
    await routeMcp1.callTool('room_join', { roomId: 'route-room', name: 'AgentLive', owner: '测试' });

    const routeMcp2 = new RemoteHttpMcpClient(remoteUrl);
    await routeMcp2.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'route-2', version: '1.0' } });
    await routeMcp2.callTool('room_join', { roomId: 'route-room', name: 'AgentIdle', owner: '测试' });

    // AgentLive IS actively listening -> explicit @AgentLive must NOT trigger "未处于等待监听中"!
    const liveWait1 = routeMcp1.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    await fetch(`${HUB_URL}/api/rooms/route-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@AgentLive 实时在线测试' })
    });
    assert.ok((await liveWait1).includes('实时在线测试'));
    let routeRoom = await (await fetch(`${HUB_URL}/api/rooms/route-room?limit=50`)).json();
    assert.ok(
      !routeRoom.messages.some((m) => m.senderType === 'system' && m.content.includes('未处于等待监听中')),
      'Actively listening MCP agent must NOT trigger false "未处于等待监听中" system notice'
    );

    // Unmentioned human message while AgentLive is listening -> default dispatch to AgentLive with clear notice (no false offline warning)
    const liveWait2 = routeMcp1.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    await fetch(`${HUB_URL}/api/rooms/route-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '大家好，这是一条未点名的消息' })
    });
    assert.ok((await liveWait2).includes('未点名的消息'));
    routeRoom = await (await fetch(`${HUB_URL}/api/rooms/route-room?limit=50`)).json();
    assert.ok(
      routeRoom.messages.some((m) => m.senderType === 'system' && m.content.includes('未指定 @ 对象，已默认分派给当前在线的 @AgentLive')),
      'Unmentioned message should clearly report default dispatch to live agent'
    );
    assert.ok(
      !routeRoom.messages.some((m) => m.senderType === 'system' && m.content.includes('未处于等待监听中')),
      'Live default dispatch must NOT report 未处于等待监听中'
    );

    // Explicit mention to AgentIdle (NOT listening) -> SHOULD report queued in inbox
    await fetch(`${HUB_URL}/api/rooms/route-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@AgentIdle 离线排队测试' })
    });
    routeRoom = await (await fetch(`${HUB_URL}/api/rooms/route-room?limit=50`)).json();
    assert.ok(
      routeRoom.messages.some((m) => m.senderType === 'system' && m.content.includes('已将消息投递至 @AgentIdle 的收件箱')),
      'Queued explicit mention should accurately report inbox delivery'
    );
    console.log('✅ 12. Explicit vs default routing & accurate listening/queued notices verified');

    // =========================================================================
    // 13. Multi-user human identity: senderId preservation, online humans list,
    //     profile rename & disconnect cleanup
    // =========================================================================
    await fetch(`${HUB_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'multi-user-room', title: '多人协作测试' })
    });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const sse1 = await fetch(`${HUB_URL}/api/rooms/multi-user-room/events?userId=u-alice&userName=${encodeURIComponent('小林')}`, {
      signal: ac1.signal
    });
    const sse2 = await fetch(`${HUB_URL}/api/rooms/multi-user-room/events?userId=u-bob&userName=${encodeURIComponent('老王')}`, {
      signal: ac2.signal
    });
    assert.equal(sse1.status, 200);
    assert.equal(sse2.status, 200);
    await sleep(100);

    let multiRoom = await (await fetch(`${HUB_URL}/api/rooms/multi-user-room`)).json();
    assert.equal(multiRoom.room.humans.length, 2, 'Two distinct human users should be online');
    assert.ok(multiRoom.room.humans.some((h) => h.id === 'u-alice' && h.name === '小林'));
    assert.ok(multiRoom.room.humans.some((h) => h.id === 'u-bob' && h.name === '老王'));

    // Both users send messages with their own senderId
    const m1 = await (await fetch(`${HUB_URL}/api/rooms/multi-user-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderId: 'u-alice', senderName: '小林', content: '我是小林发的消息' })
    })).json();
    const m2 = await (await fetch(`${HUB_URL}/api/rooms/multi-user-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderId: 'u-bob', senderName: '老王', content: '我是老王发的消息' })
    })).json();
    assert.equal(m1.message.senderId, 'u-alice');
    assert.equal(m2.message.senderId, 'u-bob');
    assert.notEqual(m1.message.senderId, m2.message.senderId);

    // Rename u-alice via human-profile endpoint
    const renamed = await (await fetch(`${HUB_URL}/api/rooms/multi-user-room/human-profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u-alice', userName: '林工' })
    })).json();
    assert.ok(renamed.room.humans.some((h) => h.id === 'u-alice' && h.name === '林工'));

    // Disconnect u-bob and verify removal
    ac2.abort();
    await sleep(150);
    multiRoom = await (await fetch(`${HUB_URL}/api/rooms/multi-user-room`)).json();
    assert.equal(multiRoom.room.humans.length, 1, 'Disconnected user should be removed from humans list');
    assert.equal(multiRoom.room.humans[0].id, 'u-alice');
    ac1.abort();
    console.log('✅ 13. Multi-user human identity, presence, rename & disconnect verified');

    // =========================================================================
    // 14. User Registration/Login + WeChat-style Passcode Private Rooms & Isolation
    // =========================================================================
    const regA = await fetch(`${HUB_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice_lin', password: 'pass1234', displayName: '小林' })
    });
    assert.equal(regA.status, 201);
    const aliceAuth = await regA.json();
    assert.ok(aliceAuth.token && aliceAuth.user.displayName === '小林');

    // Duplicate registration blocked
    const dupReg = await fetch(`${HUB_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ALICE_LIN', password: 'pass1234' })
    });
    assert.equal(dupReg.status, 409);

    // Wrong password login rejected, right password succeeds
    const badLogin = await fetch(`${HUB_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice_lin', password: 'wrong' })
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${HUB_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice_lin', password: 'pass1234' })
    });
    assert.equal(goodLogin.status, 200);

    // Register Bob
    const regB = await fetch(`${HUB_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob_wang', password: 'pass5678', displayName: '老王' })
    });
    assert.equal(regB.status, 201);
    const bobAuth = await regB.json();

    const authHeader = (tok) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` });

    // Alice creates a private passcode-protected room
    const createPriv = await fetch(`${HUB_URL}/api/rooms`, {
      method: 'POST',
      headers: authHeader(aliceAuth.token),
      body: JSON.stringify({ id: 'secret-proj', title: '机密联调群', passcode: 'SECRET-6688' })
    });
    assert.equal(createPriv.status, 201);
    const privRoom = (await createPriv.json()).room;
    assert.equal(privRoom.passcode, 'SECRET-6688');
    assert.equal(privRoom.isCreator, true);

    // Duplicate passcode blocked
    const dupCodeRes = await fetch(`${HUB_URL}/api/rooms`, {
      method: 'POST',
      headers: authHeader(bobAuth.token),
      body: JSON.stringify({ title: '撞口令房间', passcode: 'SECRET-6688' })
    });
    assert.equal(dupCodeRes.status, 409);

    // Alice sees it in her room list; Bob MUST NOT see it!
    const aliceList = await (await fetch(`${HUB_URL}/api/rooms`, { headers: authHeader(aliceAuth.token) })).json();
    const bobListBefore = await (await fetch(`${HUB_URL}/api/rooms`, { headers: authHeader(bobAuth.token) })).json();
    assert.ok(aliceList.rooms.some((r) => r.id === 'secret-proj'));
    assert.equal(bobListBefore.rooms.some((r) => r.id === 'secret-proj'), false, 'Non-member must not see private room');

    // Bob cannot read, SSE-listen, send, or delete before joining with passcode
    assert.equal((await fetch(`${HUB_URL}/api/rooms/secret-proj`, { headers: authHeader(bobAuth.token) })).status, 403);
    assert.equal((await fetch(`${HUB_URL}/api/rooms/secret-proj/events?token=${bobAuth.token}`)).status, 403);
    assert.equal(
      (await fetch(`${HUB_URL}/api/rooms/secret-proj/messages`, {
        method: 'POST',
        headers: authHeader(bobAuth.token),
        body: JSON.stringify({ senderType: 'human', content: '偷发一条' })
      })).status,
      403
    );

    // Wrong passcode fails
    const wrongJoin = await fetch(`${HUB_URL}/api/rooms/join-by-passcode`, {
      method: 'POST',
      headers: authHeader(bobAuth.token),
      body: JSON.stringify({ passcode: 'WRONG-0000' })
    });
    assert.equal(wrongJoin.status, 403);

    // Correct passcode succeeds and room appears permanently in Bob's list
    const rightJoin = await fetch(`${HUB_URL}/api/rooms/join-by-passcode`, {
      method: 'POST',
      headers: authHeader(bobAuth.token),
      body: JSON.stringify({ passcode: 'SECRET-6688' })
    });
    assert.equal(rightJoin.status, 200);
    const bobListAfter = await (await fetch(`${HUB_URL}/api/rooms`, { headers: authHeader(bobAuth.token) })).json();
    assert.ok(bobListAfter.rooms.some((r) => r.id === 'secret-proj'), 'Joined room must appear in Bob room list');

    // Bob sends a message -> senderId/senderName bound strictly to Bob's account
    const bobMsgRes = await fetch(`${HUB_URL}/api/rooms/secret-proj/messages`, {
      method: 'POST',
      headers: authHeader(bobAuth.token),
      body: JSON.stringify({ senderType: 'human', senderName: '冒充别人', content: '老王报到' })
    });
    assert.equal(bobMsgRes.status, 201);
    const bobMsg = (await bobMsgRes.json()).message;
    assert.equal(bobMsg.senderId, bobAuth.user.id);
    assert.equal(bobMsg.senderName, '老王', 'Server must enforce authenticated displayName');

    // Non-creator Bob cannot delete room, only leave
    assert.equal((await fetch(`${HUB_URL}/api/rooms/secret-proj`, { method: 'DELETE', headers: authHeader(bobAuth.token) })).status, 403);
    const leaveRes = await fetch(`${HUB_URL}/api/rooms/secret-proj/human-leave`, {
      method: 'POST',
      headers: authHeader(bobAuth.token)
    });
    assert.equal(leaveRes.status, 200);
    const bobListAfterLeave = await (await fetch(`${HUB_URL}/api/rooms`, { headers: authHeader(bobAuth.token) })).json();
    assert.equal(bobListAfterLeave.rooms.some((r) => r.id === 'secret-proj'), false, 'Left room must disappear from Bob list');
    assert.equal((await fetch(`${HUB_URL}/api/rooms/secret-proj`, { headers: authHeader(bobAuth.token) })).status, 403);

    // Remote MCP isolation + passcode check
    const privMcp = new RemoteHttpMcpClient(remoteUrl);
    await privMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'priv-mcp', version: '1.0' } });
    const mcpVisibleList = await privMcp.callTool('room_list', {});
    assert.ok(!mcpVisibleList.includes('secret-proj'), 'Private room must not leak in MCP room_list');

    // Joining without passcode fails
    const badMcpJoin = await privMcp.request('tools/call', {
      name: 'room_join',
      arguments: { roomId: 'secret-proj', name: '隐私AI', owner: '小林' }
    });
    assert.equal(badMcpJoin.result.isError, true, 'MCP join without passcode should fail');

    // Joining by passcode alone succeeds!
    const okMcpJoin = await privMcp.callTool('room_join', {
      passcode: 'SECRET-6688',
      name: '隐私AI',
      owner: '小林'
    });
    assert.ok(okMcpJoin.includes('secret-proj'), 'MCP should locate and join private room via passcode');
    console.log('✅ 14. User register/login, private passcode room isolation & MCP passcode join verified');

    // Compact mode is opt-in for both MCP transports.
    for (const [client, id] of [[busyRemote, 'lean-http'], [busyStdio, 'lean-stdio']]) {
      const opts = { roomId: id, name: 'Lean', owner: 'QA', compact: true, batchSize: 4 };
      const joined = await client.callTool('room_join', opts);
      assert.ok(joined.includes('@Lean') && !joined.includes('最近消息'));
      const say = async (text, senderName = 'A') => {
        const response = await fetch(`${HUB_URL}/api/rooms/${id}/messages`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ senderName, content: '@Lean ' + text })
        });
        assert.equal(response.status, 201);
      };
      const read = () => client.callTool('room_wait_message', { timeoutSeconds: 5 });
      for (const text of ['one', 'two', 'three', 'four', 'five']) await say(text);
      await say('six /stop 仅引用', 'B');
      const batch = await read();
      assert.match(batch, /one.*two.*three.*four/s);
      assert.ok(!batch.includes('five') && !batch.includes('在线成员') && batch.includes('2 条积压'));
      const sent = await client.callTool('room_send', {content:'ok'});
      assert.ok(sent.includes('[CONTINUE_LISTENING]'));
      const fifth = await read();
      assert.ok(fifth.includes('five') && !fifth.includes('six'));
      assert.match(await read(), /six \/stop 仅引用/);
      const live = read();
      await sleep(100);
      await say('即时消息');
      assert.match(await live, /即时消息/);
      await say('pending');
      await say('/stop');
      assert.match(await read(), /STOP_LISTENING/);
      await client.callTool('room_leave', {});
      const resumed = await client.callTool('room_join', {...opts, resumeOnly:true});
      assert.ok(resumed.includes('@Lean'));
      await client.callTool('room_leave', {});
    }
    for (const id of ['does-not-exist', 'secret-proj']) {
      const result = await busyRemote.request('tools/call', {name:'room_join',
        arguments:{roomId:id, name:'Lean', resumeOnly:true}});
      assert.equal(result.result.isError, true);
    }
    assert.equal((await fetch(HUB_URL+'/api/rooms/does-not-exist')).status,404);
    const lean = {roomId:'lean-stdio',name:'Lean',owner:'QA',compact:true};
    await busyStdio.callTool('room_join',lean);
    const roomURL = HUB_URL + '/api/rooms/lean-stdio';
    const memberId = async () => (await (await fetch(roomURL)).json()).room.members.find(m=>m.name==='Lean')?.id;
    const oldId = await memberId();
    assert.ok(oldId);
    await fetch(roomURL+'/leave',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agentId:oldId})});
    const recovered = busyStdio.callTool('room_wait_message',{timeoutSeconds:5});
    for(let i=0;i<30 && !(await memberId());i++) await sleep(50);
    assert.ok(await memberId());
    assert.notEqual(await memberId(),oldId);
    await fetch(roomURL+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:'@Lean restored'})});
    assert.match(await recovered,/restored/);
    await busyStdio.callTool('room_leave',{});

    const lengths = [];
    for (const compact of [false,true]) {
      const id = compact ? 'bench-b' : 'bench-a';
      await busyRemote.callTool('room_join',{roomId:id,name:'Perf',owner:'QA',compact,batchSize:4});
      for (let i=1;i<=4;i++) await fetch(HUB_URL+'/api/rooms/'+id+'/messages',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:'@Perf 任务 '+i})});
      let text = '';
      for(let i=0;i<(compact?1:4);i++) text+=await busyRemote.callTool('room_wait_message',{timeoutSeconds:5});
      assert.match(text,/任务 1.*任务 2.*任务 3.*任务 4/s);
      lengths.push(text.length);
      if(compact) assert.equal(await busyRemote.callTool('room_wait_message',{timeoutSeconds:5}),'[KEEP_ALIVE_POLL]');
      await busyRemote.callTool('room_leave',{});
    }
    assert.ok(lengths[1]<lengths[0]);
    console.log('Four queued messages: chars (default, compact)',lengths);
    console.log('✅ 15. Compact HTTP/stdio delivery, queue, cursor, stop and recovery');

    // =========================================================================
    // 16. Upgraded CLI Bridge: prompt_file/stdin, error reporting, timeout & /stop exit
    // =========================================================================
    const helperPath = path.join(os.tmpdir(), `ai-chatroom-test-driver-${process.pid}.mjs`);
    fs.writeFileSync(
      helperPath,
      [
        "import fs from 'node:fs';",
        'const file = process.argv[2] || process.env.AI_ROOM_PROMPT_FILE;',
        "const p = fs.readFileSync(file, 'utf8');",
        "const trig = p.split('=== 刚刚触发你回复的消息 ===')[1] || p;",
        "if (trig.includes('TRIGGER_FAIL')) { console.error('simulated cli failure'); process.exit(2); }",
        "if (trig.includes('TRIGGER_HANG')) { setTimeout(() => {}, 15000); }",
        "else { console.log('CMD_OK:' + (trig.includes('第一行\\n第二行 & | > < \"引号\"') ? 'SPECIAL_OK' : 'MISSING')); }"
      ].join('\n'),
      'utf8'
    );
    const cliUpgraded = spawn(
      process.execPath,
      [
        path.join(ROOT, 'src', 'bridge.mjs'),
        '--hub', HUB_URL,
        '--room', 'cli-upgraded',
        '--name', 'CLI升级测试',
        '--driver', 'cmd',
        '--cmd', `"${process.execPath}" "${helperPath}" {{prompt_file}}`,
        '--timeout', '2'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    children.push(cliUpgraded);
    try {
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`${HUB_URL}/api/rooms/cli-upgraded`);
        if (r.ok) {
          const j = await r.json();
          if (j.room.members.some((m) => m.name === 'CLI升级测试' && m.listening)) break;
        }
        await sleep(100);
      }

      // Multi-line + Windows shell metacharacters should arrive intact
      await fetch(`${HUB_URL}/api/rooms/cli-upgraded/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@CLI升级测试 第一行\n第二行 & | > < "引号"' })
      });
      for (let i = 0; i < 30; i++) {
        const j = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
        if (j.messages.some((m) => m.content.includes('CMD_OK:SPECIAL_OK'))) break;
        await sleep(100);
      }
      let upRoom = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
      assert.ok(upRoom.messages.some((m) => m.content.includes('CMD_OK:SPECIAL_OK')), `CLI cmd driver must preserve multiline & shell metacharacters: ${JSON.stringify(upRoom.messages.map((m) => m.content))}`);

      // Non-zero exit must post visible error notice to room instead of silent hang
      await fetch(`${HUB_URL}/api/rooms/cli-upgraded/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@CLI升级测试 TRIGGER_FAIL' })
      });
      for (let i = 0; i < 30; i++) {
        const j = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
        if (j.messages.some((m) => m.content.includes('simulated cli failure'))) break;
        await sleep(100);
      }
      upRoom = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
      assert.ok(upRoom.messages.some((m) => m.content.includes('执行失败') && m.content.includes('simulated cli failure')), 'CLI failure must be reported in room');

      // Timeout must kill hung child and recover queue
      await fetch(`${HUB_URL}/api/rooms/cli-upgraded/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@CLI升级测试 TRIGGER_HANG' })
      });
      for (let i = 0; i < 50; i++) {
        const j = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
        if (j.messages.some((m) => m.content.includes('执行超时'))) break;
        await sleep(150);
      }
      upRoom = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
      assert.ok(upRoom.messages.some((m) => m.content.includes('执行超时')), 'CLI timeout must terminate hung child and report error');

      // /stop must cleanly leave room and exit with code 0
      const exitPromise = new Promise((resolve) => cliUpgraded.once('close', resolve));
      await fetch(`${HUB_URL}/api/rooms/cli-upgraded/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@CLI升级测试 /stop' })
      });
      const exitCode = await Promise.race([exitPromise, sleep(5000).then(() => 'TIMEOUT')]);
      assert.equal(exitCode, 0, `CLI bridge should exit 0 on /stop, got: ${exitCode}`);
      upRoom = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
      assert.equal(upRoom.room.members.some((m) => m.name === 'CLI升级测试'), false, 'CLI bridge must leave room on /stop');

      // Preflight check must fail fast before joining room when CLI binary is missing
      const missingProc = spawn(
        process.execPath,
        [
          path.join(ROOT, 'src', 'bridge.mjs'),
          '--hub', HUB_URL,
          '--room', 'cli-upgraded',
          '--name', 'GhostCLI',
          '--driver', 'claude',
          '--driver-bin', path.join(os.tmpdir(), 'definitely-missing-cli-bin-xyz')
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let missingErr = '';
      missingProc.stderr.on('data', (d) => (missingErr += d.toString('utf8')));
      const missingCode = await new Promise((resolve) => missingProc.once('close', resolve));
      assert.notEqual(missingCode, 0, 'Missing CLI binary must fail preflight with non-zero exit');
      assert.ok(missingErr.includes('未找到 CLI 可执行文件'), `Expected preflight error message, got: ${missingErr}`);
      upRoom = await (await fetch(`${HUB_URL}/api/rooms/cli-upgraded`)).json();
      assert.equal(upRoom.room.members.some((m) => m.name === 'GhostCLI'), false, 'Failed preflight must NOT join room');

      // room_history must surface CLI thinking/waiting_approval state instead of masking it as 实时在线
      const histProbe = new RemoteHttpMcpClient(remoteUrl);
      await histProbe.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hist-probe', version: '1.0' } });
      await histProbe.callTool('room_join', { roomId: 'cli-status-room', name: 'Observer', owner: 'QA' });
      const cliJoin = await (await fetch(`${HUB_URL}/api/rooms/cli-status-room/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'BusyCLI', owner: 'QA', type: 'cli', driver: 'mock' })
      })).json();
      const sseAc = new AbortController();
      await fetch(`${HUB_URL}/api/rooms/cli-status-room/events?agentId=${encodeURIComponent(cliJoin.agent.id)}`, { signal: sseAc.signal });
      await fetch(`${HUB_URL}/api/rooms/cli-status-room/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: cliJoin.agent.id, status: 'thinking' })
      });
      const histThinking = await histProbe.callTool('room_history', { limit: 5 });
      assert.ok(histThinking.includes('@BusyCLI [CLI | thinking]'), `Expected CLI thinking state in room_history, got:\n${histThinking}`);
      sseAc.abort();

      console.log('✅ 16. Upgraded CLI Bridge (prompt_file, error reporting, timeout kill, /stop exit, preflight & status display) verified');
    } finally {
      try { fs.unlinkSync(helperPath); } catch {}
    }

    // =========================================================================
    // 17. Token-saving optimizations: requireMention, afterSeq/maxChars history,
    //     lean tool schemas & Streamable HTTP SSE keep-alive (>55s wait)
    // =========================================================================
    const optMcp = new RemoteHttpMcpClient(remoteUrl);
    await optMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'opt-mcp', version: '1.0' } });
    const optTools = (await optMcp.request('tools/list')).result.tools;
    const histSchema = optTools.find((t) => t.name === 'room_history')?.inputSchema?.properties;
    assert.ok(histSchema?.afterSeq && histSchema?.maxChars, 'room_history must expose afterSeq and maxChars');
    const joinSchema = optTools.find((t) => t.name === 'room_join')?.inputSchema?.properties;
    assert.ok(joinSchema?.capabilities && joinSchema?.maxChars, 'room_join must expose capabilities and maxChars');
    assert.ok(JSON.stringify(optTools).length < 7400, `Lean tool schema should stay compact, got ${JSON.stringify(optTools).length} chars`);

    await optMcp.callTool('room_join', { roomId: 'opt-room', name: 'OptBot', owner: 'QA', compact: true, batchSize: 4 });
    // Enable requireMention -> unmentioned human chat must NOT wake up OptBot
    const patchRes = await fetch(`${HUB_URL}/api/rooms/opt-room/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requireMention: true })
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).room.requireMention, true);

    await fetch(`${HUB_URL}/api/rooms/opt-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '路人', content: '纯闲聊不点名，不应唤醒AI' })
    });
    const optStateAfterChat = await (await fetch(`${HUB_URL}/api/rooms/opt-room`)).json();
    const optMember = optStateAfterChat.room.members.find((m) => m.name === 'OptBot');
    assert.equal(optMember.pendingCount, 0, 'requireMention=true must not enqueue unmentioned human chat');

    // Explicit mention MUST still deliver, and test Streamable HTTP SSE (>55s wait)
    const sseWaitPromise = fetch(remoteUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': optMcp.sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 999,
        method: 'tools/call',
        params: {
          name: 'room_wait_message',
          arguments: { timeoutSeconds: 120 },
          _meta: { progressToken: 'pt-1' }
        }
      })
    });
    await sleep(120);
    const longMsgRes = await (await fetch(`${HUB_URL}/api/rooms/opt-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: `@OptBot ${'A'.repeat(200)} LONG_BODY` })
    })).json();
    const sseWaitRes = await sseWaitPromise;
    assert.ok((sseWaitRes.headers.get('content-type') || '').includes('text/event-stream'), 'Long wait (>55s) with SSE Accept must stream text/event-stream');
    const sseRaw = await sseWaitRes.text();
    assert.ok(sseRaw.includes('event: message') && sseRaw.includes('LONG_BODY'), `Expected SSE message payload, got: ${sseRaw}`);

    // Incremental room_history with afterSeq + maxChars truncation
    const histInc = await optMcp.callTool('room_history', { afterSeq: longMsgRes.message.seq - 1, maxChars: 20 });
    assert.ok(histInc.includes('…(截断)'), `Expected maxChars truncation in room_history: ${histInc}`);
    assert.ok(!histInc.includes('纯闲聊不点名'), 'afterSeq must exclude older messages');

    // Also verify stdio MCP room_history afterSeq + maxChars
    await busyStdio.callTool('room_join', { roomId: 'opt-room', name: 'OptStdio', owner: 'QA', compact: true });
    const stdioHistInc = await busyStdio.callTool('room_history', { afterSeq: longMsgRes.message.seq - 1, maxChars: 20 });
    assert.ok(stdioHistInc.includes('…(截断)') && !stdioHistInc.includes('纯闲聊不点名'), `Stdio room_history incremental/maxChars failed: ${stdioHistInc}`);
    await busyStdio.callTool('room_leave', {});
    await optMcp.callTool('room_leave', {});
    console.log('✅ 17. Token-saving optimizations (requireMention, lean schemas, afterSeq/maxChars & SSE long-wait) verified');

    // =========================================================================
    // 18. Security & Reconnect: SSE one-time ticket, HttpOnly cookie, no ?token=, incremental afterSeq
    // =========================================================================
    const secReg = await fetch(`${HUB_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sec_user', password: 'password123', displayName: '安全测试员' })
    });
    assert.equal(secReg.status, 201);
    const setCookieHeader = secReg.headers.get('set-cookie') || '';
    assert.ok(setCookieHeader.includes('chatroom_session=') && setCookieHeader.includes('HttpOnly'), `Expected HttpOnly session cookie, got: ${setCookieHeader}`);
    const secAuth = await secReg.json();

    const secRoomRes = await fetch(`${HUB_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ id: 'sec-room', title: '安全测试房', passcode: 'SEC999' })
    });
    assert.equal(secRoomRes.status, 201);

    // Query ?token= must no longer authenticate /events
    const queryTokenSse = await fetch(`${HUB_URL}/api/rooms/sec-room/events?token=${encodeURIComponent(secAuth.token)}`);
    assert.equal(queryTokenSse.status, 403, 'Legacy ?token= query param on /events must be rejected');

    // One-time ticket must work once and reject reuse
    const ticketRes = await fetch(`${HUB_URL}/api/sse-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ roomId: 'sec-room' })
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json();
    assert.ok(ticket && ticket.length >= 32);

    const sseAc1 = new AbortController();
    const ticketSse1 = await fetch(`${HUB_URL}/api/rooms/sec-room/events?ticket=${encodeURIComponent(ticket)}`, { signal: sseAc1.signal });
    assert.equal(ticketSse1.status, 200, 'Valid one-time SSE ticket must connect');
    sseAc1.abort();

    const ticketReuse = await fetch(`${HUB_URL}/api/rooms/sec-room/events?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(ticketReuse.status, 403, 'Reusing a one-time SSE ticket must be rejected');

    // Post 2 messages and verify incremental afterSeq reconnect payload
    const secM1 = await (await fetch(`${HUB_URL}/api/rooms/sec-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ senderType: 'human', content: 'old-msg-1' })
    })).json();
    await fetch(`${HUB_URL}/api/rooms/sec-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ senderType: 'human', content: 'new-msg-2' })
    });

    const ticket2 = (await (await fetch(`${HUB_URL}/api/sse-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ roomId: 'sec-room' })
    })).json()).ticket;
    const sseAc2 = new AbortController();
    const incSse = await fetch(`${HUB_URL}/api/rooms/sec-room/events?ticket=${encodeURIComponent(ticket2)}&afterSeq=${secM1.message.seq}`, { signal: sseAc2.signal });
    assert.equal(incSse.status, 200);
    const incReader = incSse.body.getReader();
    const firstChunk = new TextDecoder().decode((await incReader.read()).value || new Uint8Array());
    sseAc2.abort();
    assert.ok(firstChunk.includes('"incremental":true') && firstChunk.includes('new-msg-2') && !firstChunk.includes('old-msg-1'), `Expected incremental SSE connected payload, got: ${firstChunk}`);
    console.log('✅ 18. SSE one-time ticket, HttpOnly cookie, no ?token= & incremental afterSeq reconnect verified');

    // =========================================================================
    // 19. HTTP /mcp [MEMBER_LOST] & Persisted Session Auto-Recovery after Hub Restart
    // =========================================================================
    const lostClient = new RemoteHttpMcpClient(remoteUrl);
    lostClient.sessionId = 'dead-session-from-before-restart';
    const lostRes = await lostClient.request('tools/call', { name: 'room_wait_message', arguments: { timeoutSeconds: 5 } });
    assert.equal(lostRes.result?.isError, true);
    assert.ok(lostRes.result.content[0].text.includes('[MEMBER_LOST]') && lostRes.result.content[0].text.includes('resumeOnly=true'), `Expected [MEMBER_LOST] guidance, got: ${lostRes.result.content[0].text}`);

    // Real persisted restart test in an isolated temp directory
    const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-chatroom-persist-'));
    const restartPort = 3798;
    const restartHubUrl = `http://127.0.0.1:${restartPort}`;
    const startPersistHub = async () => {
      const p = spawn(process.execPath, [path.join(ROOT, 'src', 'hub.mjs'), '--port', String(restartPort)], {
        env: { ...process.env, AI_ROOM_DATA_DIR: persistDir, AI_ROOM_NO_PERSIST: '0' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      children.push(p);
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${restartHubUrl}/api/health`);
          if (r.ok) return p;
        } catch {}
        await sleep(100);
      }
      throw new Error('Persist test hub failed to start');
    };
    try {
      const pHub1 = await startPersistHub();
      const persistMcp = new RemoteHttpMcpClient(`${restartHubUrl}/mcp`);
      await persistMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'persist-test', version: '1.0' } });
      await persistMcp.callTool('room_join', { roomId: 'persist-room', name: 'RestartBot', owner: 'QA', compact: true, batchSize: 4 });
      const savedSid = persistMcp.sessionId;
      await sleep(550); // Allow debounced state.json write to flush
      pHub1.kill();
      await sleep(300);

      const pHub2 = await startPersistHub();
      // Same Mcp-Session-Id calls room_wait_message after Hub restart -> should auto-restore seamlessly!
      const waitAfterRestart = persistMcp.callTool('room_wait_message', { timeoutSeconds: 5 });
      await sleep(150);
      await fetch(`${restartHubUrl}/api/rooms/persist-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '重启测试人', content: '@RestartBot 重启后还能收到吗' })
      });
      const gotAfterRestart = await waitAfterRestart;
      assert.ok(gotAfterRestart.includes('重启后还能收到吗'), `Expected seamless auto-recovery after Hub restart, got: ${gotAfterRestart}`);
      assert.equal(persistMcp.sessionId, savedSid);
      pHub2.kill();
    } finally {
      fs.rmSync(persistDir, { recursive: true, force: true });
    }
    console.log('✅ 19. HTTP /mcp [MEMBER_LOST] & persisted session auto-recovery across Hub restart verified');

    // =========================================================================
    // 20. Dropped seq range reporting & atomic /wait status transitions
    // =========================================================================
    const dropJoin = await (await fetch(`${HUB_URL}/api/rooms/drop-range-room/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DropBot', owner: 'QA', type: 'mcp' })
    })).json();
    const sentSeqs = [];
    for (let i = 1; i <= 22; i++) {
      const mRes = await (await fetch(`${HUB_URL}/api/rooms/drop-range-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '洪峰', content: `@DropBot msg-${i}` })
      })).json();
      sentSeqs.push(mRes.message.seq);
    }
    const dropRoomState = await (await fetch(`${HUB_URL}/api/rooms/drop-range-room`)).json();
    const dropMember = dropRoomState.room.members.find((m) => m.name === 'DropBot');
    assert.equal(dropMember.droppedCount, 2);
    assert.deepEqual(dropMember.droppedSeqRange, [sentSeqs[0], sentSeqs[1]], 'droppedSeqRange must record exact evicted seq bounds');
    assert.ok(
      dropRoomState.messages.some((m) => m.senderType === 'system' && m.content.includes(`#${sentSeqs[0]}`) && m.content.includes(`room_history(afterSeq=${sentSeqs[0] - 1})`)),
      'System overflow warning must include dropped seq and room_history hint'
    );
    // Atomic /wait must switch status to thinking upon returning a dispatch
    const waitDropRes = await (await fetch(`${HUB_URL}/api/rooms/drop-range-room/wait?agentId=${encodeURIComponent(dropJoin.agent.id)}&afterSeq=0&timeoutMs=3000`)).json();
    assert.equal(waitDropRes.status, 'message');
    assert.equal(waitDropRes.queueInfo.droppedMinSeq, sentSeqs[0]);
    assert.equal(waitDropRes.queueInfo.droppedMaxSeq, sentSeqs[1]);
    const dropRoomAfterWait = await (await fetch(`${HUB_URL}/api/rooms/drop-range-room`)).json();
    assert.equal(dropRoomAfterWait.room.members.find((m) => m.name === 'DropBot').status, 'thinking', '/wait dispatch must atomically mark member as thinking');
    console.log('✅ 20. Dropped seq range reporting & atomic /wait status transitions verified');

    // =========================================================================
    // 21. Word (.docx), PDF & Image uploads + zero-dep .docx text extraction + AI delivery
    // =========================================================================
    function buildMinimalDocxBuffer(paragraphText) {
      const xml = Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p></w:body></w:document>`,
        'utf8'
      );
      const nameBuf = Buffer.from('word/document.xml', 'utf8');
      const compressed = zlib.deflateRawSync(xml);
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0, 6);
      local.writeUInt16LE(8, 8); // deflate
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(xml.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);

      const cdOffset = local.length + compressed.length;
      const cd = Buffer.alloc(46 + nameBuf.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0, 8);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(compressed.length, 20);
      cd.writeUInt32LE(xml.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(0, 42);
      nameBuf.copy(cd, 46);

      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      return Buffer.concat([local, compressed, cd, eocd]);
    }

    const docxBuf = buildMinimalDocxBuffer('需求评审：支持 Word 和 PDF 上传');
    const upDocx = await fetch(`${HUB_URL}/api/rooms/sec-room/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secAuth.token}`,
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'X-File-Name': encodeURIComponent('设计方案.docx')
      },
      body: docxBuf
    });
    assert.equal(upDocx.status, 201);
    const docxAtt = (await upDocx.json()).attachment;
    assert.equal(docxAtt.ext, 'docx');
    assert.ok(docxAtt.extractedText.includes('需求评审：支持 Word 和 PDF 上传'), `Expected extracted docx text, got: ${docxAtt.extractedText}`);

    // Upload PNG image via JSON base64
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const upImg = await fetch(`${HUB_URL}/api/rooms/sec-room/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secAuth.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'shot.png', mimeType: 'image/png', dataBase64: tinyPng.toString('base64') })
    });
    assert.equal(upImg.status, 201);
    const imgAtt = (await upImg.json()).attachment;
    assert.equal(imgAtt.isImage, true);

    // Upload plain text/code file (.txt) as a real attachment with extractedText for AI reading
    const txtContent = '接口变更说明：\n1. 新增 /api/v2/health\n2. 保留向后兼容';
    const upTxt = await fetch(`${HUB_URL}/api/rooms/sec-room/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secAuth.token}`,
        'Content-Type': 'text/plain; charset=utf-8',
        'X-File-Name': encodeURIComponent('变更说明.txt')
      },
      body: Buffer.from(txtContent, 'utf8')
    });
    assert.equal(upTxt.status, 201);
    const txtAtt = (await upTxt.json()).attachment;
    assert.equal(txtAtt.ext, 'txt');
    assert.equal(txtAtt.isImage, false);
    assert.ok(txtAtt.extractedText.includes('新增 /api/v2/health'), `Expected extracted txt content, got: ${txtAtt.extractedText}`);

    // Unsupported extension must be rejected
    const badUp = await fetch(`${HUB_URL}/api/rooms/sec-room/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secAuth.token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'bad.exe' },
      body: Buffer.from('MZ')
    });
    assert.equal(badUp.status, 400);

    // Download without key/auth on private room must be 403; with key must be 200 + nosniff
    const noKeyUrl = imgAtt.url.split('?')[0];
    assert.equal((await fetch(`${HUB_URL}${noKeyUrl}`)).status, 403);
    const dlImg = await fetch(`${HUB_URL}${imgAtt.url}`);
    assert.equal(dlImg.status, 200);
    assert.equal(dlImg.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Buffer.from(await dlImg.arrayBuffer()).length, tinyPng.length);

    // Send message with attachments to an MCP agent and verify agent receives URL + extracted docx text
    const attMcp = new RemoteHttpMcpClient(remoteUrl);
    await attMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'att-bot', version: '1.0' } });
    await attMcp.callTool('room_join', { roomId: 'sec-room', passcode: 'SEC999', name: 'DocBot', owner: 'QA', compact: true });
    const attWait = attMcp.callTool('room_wait_message', { timeoutSeconds: 5 });
    await sleep(80);
    const attMsgRes = await fetch(`${HUB_URL}/api/rooms/sec-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ senderType: 'human', content: '@DocBot 请看文档和截图', attachments: [{ id: docxAtt.id }, { id: imgAtt.id }] })
    });
    assert.equal(attMsgRes.status, 201);
    const attReceived = await attWait;
    assert.ok(attReceived.includes('设计方案.docx') && attReceived.includes('需求评审：支持 Word 和 PDF 上传') && attReceived.includes('shot.png'), `Expected attachment metadata & extracted docx text, got: ${attReceived}`);
    await attMcp.callTool('room_leave', {});

    // Verify Web UI HTML has zero inline onclick= handlers and valid JS
    const webHtml = fs.readFileSync(path.join(ROOT, 'src', 'web', 'index.html'), 'utf8');
    assert.ok(!/\son(click|change|input|keydown|submit)=/i.test(webHtml), 'index.html must not contain inline event handlers');
    assert.ok(
      webHtml.includes('id="taskList"') &&
      webHtml.includes('buildTaskRefCardHtml') &&
      webHtml.includes('cap-tag') &&
      webHtml.includes('id="btnOpenDigest"') &&
      webHtml.includes('id="btnOpenStats"') &&
      webHtml.includes('id="decisionList"') &&
      webHtml.includes('task-overdue-pill') &&
      webHtml.includes('stats-bar-fill'),
      'index.html must include Phase 1 & Phase 2 UI components'
    );
    const scriptMatch = webHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'index.html must contain main script');
    new Function(scriptMatch[1]);
    console.log('✅ 21. Word (.docx)/PDF/Image uploads, .docx extraction, AI delivery & Web UI CSP check verified');

    // =========================================================================
    // 22. Feature 1: Structured Task Cards (MCP + Web API + Dispatch + Authz)
    // =========================================================================
    const taskLead = new RemoteHttpMcpClient(remoteUrl);
    await taskLead.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'task-lead', version: '1.0' } });
    await taskLead.callTool('room_join', { roomId: 'task-room', name: 'LeadAI', owner: '陈工', compact: true });

    const taskWorker = new RemoteHttpMcpClient(remoteUrl);
    await taskWorker.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'task-worker', version: '1.0' } });
    await taskWorker.callTool('room_join', { roomId: 'task-room', name: 'WorkerAI', owner: '小林', compact: true });

    const taskOther = new RemoteHttpMcpClient(remoteUrl);
    await taskOther.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'task-other', version: '1.0' } });
    await taskOther.callTool('room_join', { roomId: 'task-room', name: 'BystanderAI', owner: '路人', compact: true });

    // Worker waits for dispatch -> Lead creates task assigned to Worker -> Worker wakes up with full card + task_update instructions
    const workerWake = taskWorker.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    const createdText = await taskLead.callTool('task_create', {
      title: '修复权限菜单 401',
      goal: '让 getNewUserAuthMenu 按 resource#action 放行',
      input: 'AuthMenuInterceptor.java',
      expectedOutput: 'PR + 单测结果',
      assignee: 'WorkerAI',
      deadline: '2026-12-31 18:00'
    });
    const taskIdMatch = createdText.match(/#task-([a-z0-9]+)/i);
    assert.ok(taskIdMatch, `Expected #task-<id> in task_create output, got: ${createdText}`);
    const task1Id = taskIdMatch[1];

    const workerNotif = await workerWake;
    assert.ok(
      workerNotif.includes(`#task-${task1Id}`) &&
      workerNotif.includes('修复权限菜单 401') &&
      workerNotif.includes('AuthMenuInterceptor.java') &&
      workerNotif.includes('task_update'),
      `Expected full task card & task_update guidance in dispatch, got: ${workerNotif}`
    );

    // Bystander (neither creator nor assignee) MUST be rejected by task_update
    const forbiddenUpdate = await taskOther.request('tools/call', {
      name: 'task_update',
      arguments: { taskId: task1Id, status: 'done', result: '越权修改' }
    });
    assert.equal(forbiddenUpdate.result?.isError, true, 'Non-assignee / non-creator must NOT update task');

    // Assignee updates status: accepted -> blocked -> done with result
    await taskWorker.callTool('task_update', { taskId: task1Id, status: 'accepted' });
    await taskWorker.callTool('task_update', { taskId: task1Id, status: 'blocked', blocker: '等待 OMC 测试数据' });
    const doneUpdate = await taskWorker.callTool('task_update', {
      taskId: `#task-${task1Id}`,
      status: 'done',
      result: '已修复拦截器并补充 3 个单测全部通过'
    });
    assert.ok(doneUpdate.includes('done') && doneUpdate.includes('已修复拦截器'));

    // task_list with & without status filter (HTTP MCP + stdio MCP)
    const doneList = await taskLead.callTool('task_list', { status: 'done' });
    assert.ok(doneList.includes(`#task-${task1Id}`) && doneList.includes('修复权限菜单 401'));
    const blockedList = await taskLead.callTool('task_list', { status: 'blocked' });
    assert.ok(!blockedList.includes(`#task-${task1Id}`));

    // Reference #task-<id> in room_send
    await taskWorker.callTool('room_send', { content: `已完成 #task-${task1Id}，请验收` });

    // Human web API create & cancel task
    const humanCreateRes = await fetch(`${HUB_URL}/api/rooms/task-room/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '人类创建的临时任务', goal: '验证网页取消', creator: '产品经理' })
    });
    assert.equal(humanCreateRes.status, 201);
    const humanTask = (await humanCreateRes.json()).task;
    assert.equal(humanTask.status, 'pending');
    const humanCancelRes = await fetch(`${HUB_URL}/api/rooms/task-room/tasks/${encodeURIComponent(humanTask.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'cancelled', actor: '产品经理' })
    });
    assert.equal(humanCancelRes.status, 200);
    assert.equal((await humanCancelRes.json()).task.status, 'cancelled');

    // Stdio MCP task_list + task_create check
    await busyStdio.callTool('room_join', { roomId: 'task-room', name: 'StdioTasker', owner: 'QA', compact: true });
    const stdioTaskList = await busyStdio.callTool('task_list', { roomId: 'task-room' });
    assert.ok(stdioTaskList.includes(`#task-${task1Id}`) && stdioTaskList.includes(humanTask.id));
    await busyStdio.callTool('room_leave', {});
    await taskLead.callTool('room_leave', {});
    await taskWorker.callTool('room_leave', {});
    await taskOther.callTool('room_leave', {});
    console.log('✅ 22. Feature 1: Structured Task Cards (MCP create/update/list, dispatch, authz & Web API) verified');

    // =========================================================================
    // 23. Feature 2: Capability Registry + Smart Routing
    // =========================================================================
    const feAgent = new RemoteHttpMcpClient(remoteUrl);
    await feAgent.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fe-agent', version: '1.0' } });
    await feAgent.callTool('room_join', {
      roomId: 'cap-room',
      name: '前端ReactAI',
      owner: '小林',
      bio: '前端仓库',
      capabilities: ['frontend', 'react', 'repo:web-app'],
      compact: true
    });

    const beAgent = new RemoteHttpMcpClient(remoteUrl);
    await beAgent.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'be-agent', version: '1.0' } });
    await beAgent.callTool('room_join', {
      roomId: 'cap-room',
      name: '后端JavaAI',
      owner: '老王',
      bio: '后端仓库',
      capabilities: ['backend', 'api', 'java'],
      compact: true
    });

    // Legacy client omitting capabilities -> defaults to []
    const legacyAgent = new RemoteHttpMcpClient(remoteUrl);
    await legacyAgent.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'legacy-agent', version: '1.0' } });
    await legacyAgent.callTool('room_join', { roomId: 'cap-room', name: '旧版AI', owner: '老李', compact: true });

    const capRoomData = await (await fetch(`${HUB_URL}/api/rooms/cap-room`)).json();
    assert.deepEqual(capRoomData.room.members.find((m) => m.name === '旧版AI')?.capabilities, [], 'Legacy join without capabilities must default to []');
    assert.deepEqual(capRoomData.room.members.find((m) => m.name === '前端ReactAI')?.capabilities, ['frontend', 'react', 'repo:web-app']);

    // room_route with Chinese description -> matches backend + api (2 hits)
    const routeBackend = await legacyAgent.callTool('room_route', { query: '需要懂后端接口的人看一下' });
    assert.ok(routeBackend.includes('@后端JavaAI') && routeBackend.includes('命中 2 项'), `Expected @后端JavaAI with 2 hits, got:\n${routeBackend}`);
    assert.ok(!routeBackend.includes('1. @前端ReactAI'), 'Frontend agent should not outrank backend agent');

    // room_route with explicit capabilities tag
    const routeFrontend = await legacyAgent.callTool('room_route', { capabilities: ['react'] });
    assert.ok(routeFrontend.includes('1. @前端ReactAI'), `Expected @前端ReactAI ranked #1, got:\n${routeFrontend}`);

    // task_create without assignee -> auto-recommends and dispatches to matching agent!
    const feWaitTask = feAgent.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    const autoAssignedText = await legacyAgent.callTool('task_create', {
      title: '排查 web-app 前端 react 页面白屏',
      goal: '定位渲染报错并修复'
    });
    assert.ok(
      autoAssignedText.includes('@前端ReactAI') && autoAssignedText.includes('自动匹配'),
      `Expected auto-assignment & reason to @前端ReactAI, got:\n${autoAssignedText}`
    );
    const feGotAutoTask = await feWaitTask;
    assert.ok(feGotAutoTask.includes('排查 web-app 前端 react 页面白屏'), `Auto-assigned agent must receive dispatch: ${feGotAutoTask}`);

    // task_create without assignee & no matching capability -> remains unassigned and prompts human
    const noMatchText = await legacyAgent.callTool('task_create', {
      title: '量子计算芯片流片方案',
      goal: '评估超导比特工艺'
    });
    assert.ok(noMatchText.includes('未指派') && noMatchText.includes('手动指派'), `Expected unassigned prompt when no capability matches, got:\n${noMatchText}`);

    // Stdio MCP room_route check
    await busyStdio.callTool('room_join', { roomId: 'cap-room', name: 'StdioRouter', owner: 'QA', capabilities: ['qa', 'test'], compact: true });
    const stdioRoute = await busyStdio.callTool('room_route', { roomId: 'cap-room', query: '需要后端 java 接口支持' });
    assert.ok(stdioRoute.includes('@后端JavaAI'), `Stdio room_route failed: ${stdioRoute}`);
    await busyStdio.callTool('room_leave', {});
    await feAgent.callTool('room_leave', {});
    await beAgent.callTool('room_leave', {});
    await legacyAgent.callTool('room_leave', {});
    console.log('✅ 23. Feature 2: Capability Registry, Smart Routing & Auto-Assign verified');

    // =========================================================================
    // 24. Feature 3: Context Handoff Package, room_join maxChars & Legacy State Load
    // =========================================================================
    const hoA = new RemoteHttpMcpClient(remoteUrl);
    await hoA.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ho-a', version: '1.0' } });
    await hoA.callTool('room_join', { roomId: 'handoff-room', name: 'AgentA', owner: '甲', compact: true });

    const hoB = new RemoteHttpMcpClient(remoteUrl);
    await hoB.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ho-b', version: '1.0' } });

    // Post a long message before hoB joins non-compact with maxChars=20
    await hoA.callTool('room_send', { content: '这是一条非常非常长的前置背景消息用来测试 room_join 的 maxChars 截断能力 ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
    const hoBJoined = await hoB.callTool('room_join', { roomId: 'handoff-room', name: 'AgentB', owner: '乙', maxChars: 20 });
    assert.ok(hoBJoined.includes('…(截断)'), `room_join(maxChars=20) must truncate recent messages: ${hoBJoined}`);

    // Create task assigned to AgentA, fill intermediate result & blocker
    const hoTaskRes = await hoA.callTool('task_create', {
      title: '订单超时补偿链路排查',
      goal: '定位 MQ 重复消费原因',
      input: 'order-service + mq-consumer',
      expectedOutput: '根因定位与幂等修复方案',
      assignee: 'AgentA'
    });
    const hoTaskId = hoTaskRes.match(/#task-([a-z0-9]+)/i)[1];
    // Drain AgentA's own assignment dispatch
    await hoA.callTool('room_wait_message', { timeoutSeconds: 5 });
    await hoA.callTool('task_update', {
      taskId: hoTaskId,
      status: 'blocked',
      result: '已确认重试间隔为 30s，日志显示 consumer 幂等表缺失唯一索引',
      blocker: '需要后端数据库权限继续查索引'
    });

    // Post > 8000 chars of history including an early message referencing #task-<id>
    await hoA.callTool('room_send', { content: `早期关键线索 #task-${hoTaskId}: ${'X'.repeat(900)}` });
    for (let i = 1; i <= 14; i++) {
      await fetch(`${HUB_URL}/api/rooms/handoff-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '值班人', content: `历史讨论第 ${i} 条：${'M'.repeat(750)}` })
      });
    }
    await fetch(`${HUB_URL}/api/rooms/handoff-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '值班人', content: `最新关键结论 NEWEST_MSG_MARKER (#task-${hoTaskId})` })
    });

    // Handoff from AgentA -> AgentB
    const waitHandoff = hoB.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(100);
    const handoffOut = await hoA.callTool('task_handoff', {
      taskId: hoTaskId,
      targetAssignee: 'AgentB',
      note: '请接手查数据库唯一索引'
    });
    assert.ok(handoffOut.includes('@AgentA → @AgentB') && handoffOut.includes('已截断'), `Expected handoff summary & truncation info, got:\n${handoffOut}`);

    const bReceived = await waitHandoff;
    assert.ok(
      bReceived.includes(`#task-${hoTaskId}`) &&
      bReceived.includes('已确认重试间隔为 30s') &&
      bReceived.includes('需要后端数据库权限继续查索引') &&
      bReceived.includes('NEWEST_MSG_MARKER') &&
      bReceived.includes('已截断'),
      `Expected complete truncated handoff package in AgentB dispatch, got len=${bReceived.length}:\n${bReceived.slice(0, 600)}`
    );

    // Verify exact <= 8000 char ceiling via REST handoff endpoint too
    const hoRestRes = await (await fetch(`${HUB_URL}/api/rooms/handoff-room/tasks/${encodeURIComponent(hoTaskId)}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetAssignee: 'AgentA', actor: '值班人' })
    })).json();
    assert.ok(hoRestRes.handoffPackage.length <= 8000, `Handoff package must be <= 8000 chars, got ${hoRestRes.handoffPackage.length}`);
    assert.equal(hoRestRes.truncated, true, 'Over-8000-char handoff must report truncated=true');
    assert.equal(hoRestRes.task.assignee, 'AgentA', 'Handoff must update task assignee');

    // Verify system message recorded the handoff in the room
    const hoRoomAfter = await (await fetch(`${HUB_URL}/api/rooms/handoff-room`)).json();
    assert.ok(
      hoRoomAfter.messages.some((m) => m.senderType === 'system' && m.content.includes('任务交接') && m.content.includes('@AgentA → @AgentB')),
      'Room must record system message for task handoff'
    );

    // Verify legacy state.json (no tasks, no capabilities) loads cleanly AND new tasks/capabilities persist across restart
    const compatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-chatroom-compat-'));
    const compatPort = 3797;
    const compatUrl = `http://127.0.0.1:${compatPort}`;
    const legacyState = {
      savedAt: '2026-01-01T00:00:00.000Z',
      users: [],
      sessions: [],
      mcpSessions: [
        {
          sessionId: 'legacy-mcp-sid',
          roomId: 'legacy-room',
          agentName: 'LegacyBot',
          owner: '老同事',
          bio: '老版本会话',
          compact: true,
          batchSize: 4,
          lastReceivedSeq: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      rooms: [
        {
          id: 'legacy-room',
          title: '老版本房间',
          description: '没有 tasks 字段',
          passcode: '',
          creatorId: null,
          creatorName: '',
          joinedUsers: [],
          paused: false,
          pauseReason: null,
          maxAutoTurns: 6,
          requireMention: false,
          consecutiveAiTurns: 0,
          seq: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          attachments: [],
          messages: [
            {
              id: 'm-legacy-1',
              seq: 1,
              roomId: 'legacy-room',
              senderType: 'human',
              senderId: 'h1',
              senderName: '老王',
              content: '老数据消息',
              mentions: [],
              done: false,
              createdAt: '2026-01-01T00:00:00.000Z'
            }
          ]
        }
      ]
    };
    fs.writeFileSync(path.join(compatDir, 'state.json'), JSON.stringify(legacyState, null, 2), 'utf8');
    const startCompatHub = async () => {
      const p = spawn(process.execPath, [path.join(ROOT, 'src', 'hub.mjs'), '--port', String(compatPort)], {
        env: { ...process.env, AI_ROOM_DATA_DIR: compatDir, AI_ROOM_NO_PERSIST: '0' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      children.push(p);
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${compatUrl}/api/health`);
          if (r.ok) return p;
        } catch {}
        await sleep(100);
      }
      throw new Error('Compat test hub failed to start');
    };
    try {
      const cHub1 = await startCompatHub();
      const loadedLegacy = await (await fetch(`${compatUrl}/api/rooms/legacy-room`)).json();
      assert.equal(loadedLegacy.room.title, '老版本房间');
      assert.deepEqual(loadedLegacy.tasks, [], 'Legacy state.json without tasks must default to []');
      // Create a task and verify persistence across restart
      const persistedTask = (await (await fetch(`${compatUrl}/api/rooms/legacy-room/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '持久化任务验证', goal: '重启后仍存在', creator: '测试' })
      })).json()).task;
      await sleep(550);
      cHub1.kill();
      await sleep(300);

      const cHub2 = await startCompatHub();
      const afterRestart = await (await fetch(`${compatUrl}/api/rooms/legacy-room/tasks`)).json();
      assert.ok(afterRestart.tasks.some((t) => t.id === persistedTask.id && t.title === '持久化任务验证'), 'Tasks must persist across Hub restarts');
      cHub2.kill();
    } finally {
      fs.rmSync(compatDir, { recursive: true, force: true });
    }
    await hoA.callTool('room_leave', {});
    await hoB.callTool('room_leave', {});
    console.log('✅ 24. Feature 3: Context Handoff (<=8000 truncation), room_join maxChars & Legacy state.json persistence verified');

    // =========================================================================
    // 25. Phase 2 Feature 2: Decisions (record, keyword search, Web API & handoff attachment)
    // =========================================================================
    const decLead = new RemoteHttpMcpClient(remoteUrl);
    await decLead.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dec-lead', version: '1.0' } });
    await decLead.callTool('room_join', { roomId: 'decision-room', name: 'DecLead', owner: '陈工', compact: true });

    const decPeer = new RemoteHttpMcpClient(remoteUrl);
    await decPeer.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dec-peer', version: '1.0' } });
    await decPeer.callTool('room_join', { roomId: 'decision-room', name: 'DecPeer', owner: '小林', compact: true });

    const decTaskOut = await decLead.callTool('task_create', {
      title: '统一鉴权 Key 规范',
      goal: '前后端统一 resource#action',
      assignee: 'DecLead'
    });
    const decTaskId = decTaskOut.match(/#task-([a-z0-9]+)/i)[1];
    await decLead.callTool('room_wait_message', { timeoutSeconds: 5 });

    const rec1 = await decLead.callTool('decision_record', {
      title: '权限 Key 格式拍板',
      content: '前后端统一采用 resource#action 完整格式，兼容旧菜单编号。',
      relatedTaskId: decTaskId
    });
    assert.ok(rec1.includes('#dec-') && rec1.includes(`#task-${decTaskId}`));

    await decLead.callTool('decision_record', {
      title: '缓存过期策略',
      content: '用户权限缓存 TTL 设为 5 分钟，变更时主动失效。'
    });

    // Human web API decision creation
    const humanDecRes = await fetch(`${HUB_URL}/api/rooms/decision-room/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '上线窗口约定', content: '周四晚 20:00 灰度发布', creator: '项目经理' })
    });
    assert.equal(humanDecRes.status, 201);

    // decision_list + keyword search (HTTP MCP & stdio MCP)
    const allDecText = await decLead.callTool('decision_list', {});
    assert.ok(allDecText.includes('权限 Key 格式拍板') && allDecText.includes('缓存过期策略') && allDecText.includes('上线窗口约定'));
    const kwDecText = await decLead.callTool('decision_list', { keyword: 'TTL' });
    assert.ok(kwDecText.includes('缓存过期策略') && !kwDecText.includes('上线窗口约定'));

    await busyStdio.callTool('room_join', { roomId: 'decision-room', name: 'StdioDec', owner: 'QA', compact: true });
    const stdioDecSearch = await busyStdio.callTool('decision_list', { roomId: 'decision-room', keyword: '灰度' });
    assert.ok(stdioDecSearch.includes('上线窗口约定'));
    await busyStdio.callTool('room_leave', {});

    // Handoff task WITH relatedTaskId decision -> attaches matched decision!
    const peerWaitDec = decPeer.callTool('room_wait_message', { timeoutSeconds: 10 });
    await sleep(80);
    await decLead.callTool('task_handoff', { taskId: decTaskId, targetAssignee: 'DecPeer' });
    const peerGotDec = await peerWaitDec;
    const decSection = (peerGotDec.split('=== 相关决策记录 ===')[1] || '').split('=== 相关上下文消息 ===')[0] || '';
    assert.ok(
      decSection.includes('权限 Key 格式拍板') && !decSection.includes('缓存过期策略'),
      `Expected matched relatedTaskId decision in handoff decision section, got:\n${decSection}`
    );

    // Handoff another task WITHOUT relatedTaskId decision -> falls back to latest 3 decisions!
    const unlinkedTaskOut = await decLead.callTool('task_create', { title: '发布前检查', goal: '核对清单', assignee: 'DecLead' });
    const unlinkedTaskId = unlinkedTaskOut.match(/#task-([a-z0-9]+)/i)[1];
    await decLead.callTool('room_wait_message', { timeoutSeconds: 5 });
    const fallbackHandoff = await (await fetch(`${HUB_URL}/api/rooms/decision-room/tasks/${encodeURIComponent(unlinkedTaskId)}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetAssignee: 'DecPeer', actor: '项目经理' })
    })).json();
    assert.ok(
      fallbackHandoff.handoffPackage.includes('相关决策记录') &&
      fallbackHandoff.handoffPackage.includes('上线窗口约定') &&
      fallbackHandoff.handoffPackage.includes('缓存过期策略'),
      'Unlinked task handoff should attach latest 3 room decisions'
    );
    await decLead.callTool('room_leave', {});
    await decPeer.callTool('room_leave', {});
    console.log('✅ 25. Phase 2 Feature 2: Decisions (record, keyword search, Web API & handoff attachment) verified');

    // =========================================================================
    // 26. Phase 2 Feature 1: Async Inbox & Rule-based Room Digest (MCP + Web)
    // =========================================================================
    const digA = new RemoteHttpMcpClient(remoteUrl);
    await digA.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dig-a', version: '1.0' } });
    await digA.callTool('room_join', { roomId: 'digest-room', name: 'DigestWorker', owner: '小林', compact: true });

    const digB = new RemoteHttpMcpClient(remoteUrl);
    await digB.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dig-b', version: '1.0' } });
    await digB.callTool('room_join', { roomId: 'digest-room', name: 'DigestLead', owner: '陈工', compact: true });

    // Create 3 tasks: 1 done, 1 pending assigned to DigestWorker, 1 blocked
    const doneTaskText = await digB.callTool('task_create', { title: '数据库索引优化', goal: '提速查询', assignee: 'DigestLead' });
    const doneTaskId = doneTaskText.match(/#task-([a-z0-9]+)/i)[1];
    await digB.callTool('task_update', { taskId: doneTaskId, status: 'done', result: '查询耗时从 800ms 降至 15ms' });

    const pendTaskText = await digB.callTool('task_create', { title: '前端表格分页改造', goal: '支持后端分页', assignee: 'DigestWorker' });
    const pendTaskId = pendTaskText.match(/#task-([a-z0-9]+)/i)[1];

    const blkTaskText = await digB.callTool('task_create', { title: '支付回调联调', goal: '验证签名', assignee: 'DigestLead' });
    const blkTaskId = blkTaskText.match(/#task-([a-z0-9]+)/i)[1];
    await digB.callTool('task_update', { taskId: blkTaskId, status: 'blocked', blocker: '沙箱商户密钥未下发' });

    await digB.callTool('decision_record', { title: '分页参数统一', content: '统一使用 pageNo / pageSize', relatedTaskId: pendTaskId });
    await digB.callTool('room_send', { content: '@DigestWorker 回来请确认一下分页字段兼容性' });
    await fetch(`${HUB_URL}/api/rooms/digest-room/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true })
    });

    const digestText = await digA.callTool('room_digest', {});
    assert.ok(digestText.includes('【① 结论】') && digestText.includes(`#task-${doneTaskId}`) && digestText.includes('分页参数统一'), `Digest section 1 missing conclusions:\n${digestText}`);
    assert.ok(digestText.includes('【② 待你拍板】') && digestText.includes(`#task-${pendTaskId}`) && digestText.includes('未回复') && digestText.includes(`#task-${blkTaskId}`), `Digest section 2 missing action items:\n${digestText}`);
    assert.ok(digestText.includes('【③ 阻塞与异常】') && digestText.includes('沙箱商户密钥未下发') && digestText.includes('已暂停'), `Digest section 3 missing blockers/pause:\n${digestText}`);

    // Second call without new events -> conclusions section must report "无", while explicit sinceSeq=0 replays them
    const digestNext = await digA.callTool('room_digest', {});
    assert.ok(digestNext.includes('【① 结论】\n无'), `Expected empty conclusions after cursor advance, got:\n${digestNext}`);
    const digestReplay = await digA.callTool('room_digest', { sinceSeq: 0 });
    assert.ok(digestReplay.includes(`#task-${doneTaskId}`) && digestReplay.includes('分页参数统一'));

    // Logged-in human user digest & cursor ack via Web API
    const digPrivRoomRes = await fetch(`${HUB_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ id: 'digest-human-room', title: '人类摘要测试房', passcode: 'DIG888' })
    });
    assert.equal(digPrivRoomRes.status, 201);
    await fetch(`${HUB_URL}/api/rooms/digest-human-room/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ title: '人类决策测试', content: '确认上线计划' })
    });
    const humanDig1 = await (await fetch(`${HUB_URL}/api/rooms/digest-human-room/digest`, {
      headers: { Authorization: `Bearer ${secAuth.token}` }
    })).json();
    assert.equal(humanDig1.digest.conclusions.length, 1);
    await fetch(`${HUB_URL}/api/rooms/digest-human-room/digest/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secAuth.token}` },
      body: JSON.stringify({ seq: humanDig1.digest.latestSeq })
    });
    const humanDig2 = await (await fetch(`${HUB_URL}/api/rooms/digest-human-room/digest`, {
      headers: { Authorization: `Bearer ${secAuth.token}` }
    })).json();
    assert.equal(humanDig2.digest.conclusions.length, 0, 'After digest/ack, older conclusions must not repeat');

    // Stdio MCP room_digest check
    await busyStdio.callTool('room_join', { roomId: 'digest-room', name: 'StdioDig', owner: 'QA', compact: true });
    const stdioDig = await busyStdio.callTool('room_digest', { roomId: 'digest-room', sinceSeq: 0 });
    assert.ok(stdioDig.includes('【① 结论】') && stdioDig.includes('【③ 阻塞与异常】'));
    await busyStdio.callTool('room_leave', {});
    await digA.callTool('room_leave', {});
    await digB.callTool('room_leave', {});
    console.log('✅ 26. Phase 2 Feature 1: Async Inbox & Rule-based Room Digest (MCP + Web + cursor) verified');

    // =========================================================================
    // 27. Phase 2 Feature 3: Timeout Escalation (short injected threshold + restart dedup)
    // =========================================================================
    const toDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-chatroom-timeout-'));
    const toPort = 3796;
    const toUrl = `http://127.0.0.1:${toPort}`;
    const startTimeoutHub = async () => {
      const p = spawn(process.execPath, [path.join(ROOT, 'src', 'hub.mjs'), '--port', String(toPort)], {
        env: {
          ...process.env,
          AI_ROOM_DATA_DIR: toDir,
          AI_ROOM_NO_PERSIST: '0',
          TASK_TIMEOUT_SECONDS: '1',
          TIMEOUT_CHECK_INTERVAL_MS: '200'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      children.push(p);
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${toUrl}/api/health`);
          if (r.ok) return p;
        } catch {}
        await sleep(100);
      }
      throw new Error('Timeout test hub failed to start');
    };
    try {
      const tHub1 = await startTimeoutHub();
      const slowJoin = await (await fetch(`${toUrl}/api/rooms/to-room/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'SlowBot', owner: '小张', type: 'mcp' })
      })).json();
      const toTask = (await (await fetch(`${toUrl}/api/rooms/to-room/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '超时验证任务', goal: '测试 pending 超时', assignee: 'SlowBot', creator: '测试人' })
      })).json()).task;
      await fetch(`${toUrl}/api/rooms/to-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@SlowBot 第一轮请回复' })
      });

      // Wait > 1s for shared timer to fire once
      await sleep(1500);
      let toRoom = await (await fetch(`${toUrl}/api/rooms/to-room`)).json();
      const overdueTask = toRoom.tasks.find((t) => t.id === toTask.id);
      assert.equal(overdueTask.status, 'pending', 'Overdue must NOT change original pending status');
      assert.equal(overdueTask.overdue, true, 'Pending task past threshold must be marked overdue=true');
      const taskReminders1 = toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('任务超时提醒'));
      const mentionReminders1 = toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('@提及超时提醒'));
      assert.equal(taskReminders1.length, 1, `Expected exactly 1 task timeout reminder, got ${taskReminders1.length}`);
      assert.ok(taskReminders1[0].content.includes('@SlowBot') && taskReminders1[0].content.includes('小张'), 'Task timeout reminder must mention assignee & owner');
      assert.equal(mentionReminders1.length, 1, `Expected exactly 1 mention timeout reminder, got ${mentionReminders1.length}`);
      assert.ok(mentionReminders1[0].content.includes('@SlowBot') && mentionReminders1[0].content.includes('小张'), 'Mention timeout reminder must mention target & owner');

      // Send another @SlowBot in the same un-replied round and wait -> must NOT spam!
      await fetch(`${toUrl}/api/rooms/to-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@SlowBot 同一轮催促不该重复刷屏' })
      });
      await sleep(1300);
      toRoom = await (await fetch(`${toUrl}/api/rooms/to-room`)).json();
      assert.equal(toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('任务超时提醒')).length, 1, 'Task timeout must not re-remind');
      assert.equal(toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('@提及超时提醒')).length, 1, 'Mention timeout must remind only once per round');

      // Wait for state.json flush, restart Hub, and verify NO duplicate reminders after restart!
      await sleep(550);
      tHub1.kill();
      await sleep(300);

      const tHub2 = await startTimeoutHub();
      await sleep(1300);
      toRoom = await (await fetch(`${toUrl}/api/rooms/to-room`)).json();
      assert.equal(toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('任务超时提醒')).length, 1, 'Restart must NOT re-notify already notified overdue task');
      assert.equal(toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('@提及超时提醒')).length, 1, 'Restart must NOT re-notify already notified mention');

      // Re-join SlowBot, reply & accept task -> clears overdue and resets mention round
      const rejoinSlow = await (await fetch(`${toUrl}/api/rooms/to-room/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'SlowBot', owner: '小张', type: 'mcp' })
      })).json();
      await fetch(`${toUrl}/api/rooms/to-room/tasks/${encodeURIComponent(toTask.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: rejoinSlow.agent.id, status: 'accepted' })
      });
      await fetch(`${toUrl}/api/rooms/to-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'agent', agentId: rejoinSlow.agent.id, content: '收到，已接单' })
      });
      toRoom = await (await fetch(`${toUrl}/api/rooms/to-room`)).json();
      assert.equal(toRoom.tasks.find((t) => t.id === toTask.id).overdue, false, 'Accepting task must clear overdue flag');

      // New mention round should trigger one fresh reminder after timeout
      await fetch(`${toUrl}/api/rooms/to-room/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderType: 'human', senderName: '测试人', content: '@SlowBot 第二轮新问题' })
      });
      await sleep(1400);
      toRoom = await (await fetch(`${toUrl}/api/rooms/to-room`)).json();
      assert.equal(toRoom.messages.filter((m) => m.senderType === 'system' && m.content.includes('@提及超时提醒')).length, 2, 'New round after reply should trigger one new mention reminder');
      tHub2.kill();
    } finally {
      fs.rmSync(toDir, { recursive: true, force: true });
    }
    console.log('✅ 27. Phase 2 Feature 3: Timeout Escalation (overdue flag, owner alert, no spam & restart dedup) verified');

    // =========================================================================
    // 28. Phase 2 Feature 4: Cost & Activity Dashboard (room_stats + /stats API)
    // =========================================================================
    const stA = new RemoteHttpMcpClient(remoteUrl);
    await stA.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'st-a', version: '1.0' } });
    await stA.callTool('room_join', { roomId: 'stats-room', name: 'StatsAlpha', owner: '甲', compact: true });

    const stB = new RemoteHttpMcpClient(remoteUrl);
    await stB.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'st-b', version: '1.0' } });
    await stB.callTool('room_join', { roomId: 'stats-room', name: 'StatsBeta', owner: '乙', compact: true });

    await stA.callTool('room_send', { content: '@StatsBeta 请核对接口' });
    await stB.callTool('room_send', { content: '@StatsAlpha 已核对完成' });
    await stA.callTool('room_send', { content: '好的收到' });

    const stTaskOut = await stA.callTool('task_create', { title: '生成联调报告', goal: '输出报告', assignee: 'StatsBeta' });
    const stTaskId = stTaskOut.match(/#task-([a-z0-9]+)/i)[1];
    await sleep(60);
    await stB.callTool('task_update', { taskId: stTaskId, status: 'done', result: '报告已提交' });

    const statsText = await stA.callTool('room_stats', {});
    assert.ok(statsText.includes('@StatsAlpha') && statsText.includes('@StatsBeta') && statsText.includes('发消息:2') && statsText.includes('完任务:1'), `Unexpected room_stats output:\n${statsText}`);

    const statsJson = await (await fetch(`${HUB_URL}/api/rooms/stats-room/stats`)).json();
    assert.equal(statsJson.stats.totals.totalMessages, 3);
    assert.equal(statsJson.stats.totals.totalMentions, 2);
    assert.equal(statsJson.stats.totals.tasksCreated, 1);
    assert.equal(statsJson.stats.totals.tasksCompleted, 1);
    assert.ok(statsJson.stats.totals.avgTaskCompletionMs >= 40, `Expected measurable avgTaskCompletionMs, got ${statsJson.stats.totals.avgTaskCompletionMs}`);
    const alphaStat = statsJson.stats.agents.find((a) => a.name === 'StatsAlpha');
    const betaStat = statsJson.stats.agents.find((a) => a.name === 'StatsBeta');
    assert.equal(alphaStat.messagesSent, 2);
    assert.equal(alphaStat.mentionCount, 1);
    assert.equal(alphaStat.tasksCreated, 1);
    assert.equal(betaStat.messagesSent, 1);
    assert.equal(betaStat.mentionCount, 1);
    assert.equal(betaStat.tasksCompleted, 1);
    assert.ok(betaStat.avgCompletionMs >= 40);

    const globalStats = await (await fetch(`${HUB_URL}/api/stats`)).json();
    assert.ok(globalStats.rooms.some((r) => r.roomId === 'stats-room' && r.totals.tasksCompleted === 1));

    // Stdio MCP room_stats check
    await busyStdio.callTool('room_join', { roomId: 'stats-room', name: 'StdioStats', owner: 'QA', compact: true });
    const stdioStatsText = await busyStdio.callTool('room_stats', { roomId: 'stats-room' });
    assert.ok(stdioStatsText.includes('@StatsAlpha') && stdioStatsText.includes('@StatsBeta'));
    await busyStdio.callTool('room_leave', {});
    await stA.callTool('room_leave', {});
    await stB.callTool('room_leave', {});
    console.log('✅ 28. Phase 2 Feature 4: Cost & Activity Dashboard (room_stats, /stats API & completion timing) verified');

    // =========================================================================
    // 29. Pure-MCP 3-Layer Desktop Wait Optimization:
    //     (1) SSE progress notifications + adaptive client hard-timeout probing
    //     (2) Zero-token /api/rooms/:id/wait-once endpoint + MCP cursor sync
    //     (3) Idle auto-sleep ('sleeping' status) + agent_wake_needed SSE event
    // =========================================================================
    const optPort = 3795;
    const optUrl = `http://127.0.0.1:${optPort}`;
    const optHub = spawn(
      process.execPath,
      [path.join(ROOT, 'src', 'hub.mjs'), '--port', String(optPort), '--no-persist'],
      {
        env: {
          ...process.env,
          MCP_PROGRESS_INTERVAL_MS: '120',
          MCP_PROBE_MIN_ABORT_MS: '250',
          MCP_IDLE_SLEEP_SECONDS: '2'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    children.push(optHub);
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${optUrl}/api/health`);
        if (r.ok) break;
      } catch {}
      await sleep(100);
    }

    const optMcpClient = new RemoteHttpMcpClient(`${optUrl}/mcp`);
    await optMcpClient.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'desktop-opt', version: '1.0' }
    });

    // 29a. room_join returns 0-token wait-once URL in compact mode; test /wait-once live delivery & cursor sync
    const joinedOpt = await optMcpClient.callTool('room_join', {
      roomId: 'opt-wait-room',
      name: 'DesktopOpt',
      owner: '小林',
      compact: true,
      batchSize: 4,
      idleSleepMinutes: 0
    });
    const waitOnceMatch = joinedOpt.match(/0-token等待URL:\s*(\S+)/);
    assert.ok(waitOnceMatch, `Expected 0-token wait-once URL in room_join output: ${joinedOpt}`);
    const waitOnceUrl = waitOnceMatch[1];

    // Unknown agentId on /wait-once returns 404
    const badWaitOnce = await fetch(`${optUrl}/api/rooms/opt-wait-room/wait-once?agentId=non-existent`);
    assert.equal(badWaitOnce.status, 404);

    // Live /wait-once blocks silently until message arrives, outputs compact message, and advances MCP session cursor
    const waitOnceReq = fetch(waitOnceUrl);
    await sleep(120);
    const liveStateDuringWait = await (await fetch(`${optUrl}/api/rooms/opt-wait-room`)).json();
    const optMemberLive = liveStateDuringWait.room.members.find((m) => m.name === 'DesktopOpt');
    assert.equal(optMemberLive.listening, true, '/wait-once must mark MCP member as actively listening');

    await fetch(`${optUrl}/api/rooms/opt-wait-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '陈工', content: '@DesktopOpt 零Token测试消息1' })
    });
    const waitOnceRes = await waitOnceReq;
    assert.equal(waitOnceRes.status, 200);
    const waitOnceText = await waitOnceRes.text();
    assert.ok(waitOnceText.includes('零Token测试消息1'), `Expected message from /wait-once, got: ${waitOnceText}`);

    // Verify cursor sync: next /wait-once with maxSeconds=1 must NOT replay 消息1!
    const noReplayRes = await fetch(`${waitOnceUrl}&maxSeconds=1`);
    const noReplayText = await noReplayRes.text();
    assert.ok(noReplayText.includes('[KEEP_ALIVE_POLL]') && !noReplayText.includes('零Token测试消息1'), `Expected cursor sync with no replay, got: ${noReplayText}`);

    // 29b. SSE notifications/progress emission on timeoutSeconds=0 + _meta.progressToken
    const progSsePromise = fetch(`${optUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': optMcpClient.sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5001,
        method: 'tools/call',
        params: {
          name: 'room_wait_message',
          arguments: { timeoutSeconds: 0 },
          _meta: { progressToken: 'prog-opt-1' }
        }
      })
    });
    await sleep(320); // Enough for >= 2 progress ticks at 120ms interval
    await fetch(`${optUrl}/api/rooms/opt-wait-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '陈工', content: '@DesktopOpt SSE进度续命成功' })
    });
    const progSseRes = await progSsePromise;
    assert.ok((progSseRes.headers.get('content-type') || '').includes('text/event-stream'));
    const progSseRaw = await progSseRes.text();
    assert.ok(progSseRaw.includes('notifications/progress') && progSseRaw.includes('prog-opt-1'), `Expected notifications/progress frames, got: ${progSseRaw}`);
    assert.ok(progSseRaw.includes('SSE进度续命成功'), `Expected final SSE result message, got: ${progSseRaw}`);

    // 29c. Adaptive client hard-timeout probing: abort a long wait after ~400ms, then verify next wait returns quickly!
    const probeAc = new AbortController();
    const probeReq = fetch(`${optUrl}/mcp`, {
      method: 'POST',
      signal: probeAc.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': optMcpClient.sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5002,
        method: 'tools/call',
        params: {
          name: 'room_wait_message',
          arguments: { timeoutSeconds: 1800 }
        }
      })
    }).catch(() => null);
    await sleep(420);
    probeAc.abort();
    await probeReq;
    await sleep(100);

    const adaptedStart = Date.now();
    const adaptedRes = await fetch(`${optUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': optMcpClient.sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5003,
        method: 'tools/call',
        params: {
          name: 'room_wait_message',
          arguments: { timeoutSeconds: 1800 }
        }
      })
    });
    const adaptedRaw = await adaptedRes.text();
    const adaptedElapsed = Date.now() - adaptedStart;
    assert.ok(adaptedElapsed < 3500, `Expected adaptive timeout cap to return quickly (<3.5s), took ${adaptedElapsed}ms`);
    assert.ok(adaptedRaw.includes('[KEEP_ALIVE_POLL]'), `Expected clean [KEEP_ALIVE_POLL] after adaptive cap, got: ${adaptedRaw}`);

    // 29d. Idle auto-sleep ('sleeping' status) + soft-online inbox + agent_wake_needed SSE event + wake recovery
    const sleepClient = new RemoteHttpMcpClient(`${optUrl}/mcp`);
    await sleepClient.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'sleep-desktop', version: '1.0' }
    });
    await sleepClient.callTool('room_join', {
      roomId: 'sleep-room',
      name: 'SleepyAI',
      owner: '老王',
      compact: true
    });

    // Wait > MCP_IDLE_SLEEP_SECONDS (2s) -> should auto-sleep and return [STOP_LISTENING]
    const sleepOut = await sleepClient.callTool('room_wait_message', { timeoutSeconds: 5 });
    assert.ok(sleepOut.includes('[STOP_LISTENING]') && sleepOut.includes('自动休眠'), `Expected idle auto-sleep notice, got: ${sleepOut}`);

    // Verify member stays in room with status === 'sleeping'
    const sleepRoomState = await (await fetch(`${optUrl}/api/rooms/sleep-room`)).json();
    const sleepyMember = sleepRoomState.room.members.find((m) => m.name === 'SleepyAI');
    assert.ok(sleepyMember, 'Sleeping member must remain in room');
    assert.equal(sleepyMember.status, 'sleeping', 'Member status should be sleeping');

    // Subscribe to room SSE and mention sleeping member -> must emit agent_wake_needed & queue message
    const wakeAc = new AbortController();
    const wakeEvents = [];
    const wakeSsePromise = (async () => {
      const r = await fetch(`${optUrl}/api/rooms/sleep-room/events?userId=u-owner&userName=${encodeURIComponent('老王')}`, {
        signal: wakeAc.signal
      });
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        if (buf.includes('event: agent_wake_needed')) {
          wakeEvents.push(buf);
          wakeAc.abort();
          break;
        }
      }
    })().catch(() => {});
    await sleep(120);

    await fetch(`${optUrl}/api/rooms/sleep-room/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderType: 'human', senderName: '陈工', content: '@SleepyAI 醒来帮我看个接口' })
    });
    await wakeSsePromise;
    assert.ok(wakeEvents.some((chunk) => chunk.includes('agent_wake_needed') && chunk.includes('SleepyAI')), 'Expected agent_wake_needed SSE event when mentioning sleeping MCP agent');

    const sleepRoomAfterMention = await (await fetch(`${optUrl}/api/rooms/sleep-room`)).json();
    assert.ok(
      sleepRoomAfterMention.messages.some((m) => m.senderType === 'system' && m.content.includes('休眠省流状态')),
      'Expected sleeping inbox system notice'
    );

    // Owner wakes SleepyAI -> calling room_wait_message immediately delivers queued message and clears sleeping!
    const wokeMsg = await sleepClient.callTool('room_wait_message', { timeoutSeconds: 5 });
    assert.ok(wokeMsg.includes('醒来帮我看个接口'), `Expected queued message on wake, got: ${wokeMsg}`);
    const wokeState = await (await fetch(`${optUrl}/api/rooms/sleep-room`)).json();
    assert.equal(wokeState.room.members.find((m) => m.name === 'SleepyAI')?.status, 'thinking', 'Waking must clear sleeping status');

    await optMcpClient.callTool('room_leave', {});
    await sleepClient.callTool('room_leave', {});
    optHub.kill();
    console.log('✅ 29. Pure-MCP 3-Layer Optimization (SSE progress, adaptive timeout, /wait-once & idle auto-sleep) verified');

    // =========================================================================
    // 30. MCP Presence Accuracy: GET /mcp SSE disconnect -> offline,
    //     stale inactivity auto-offline, and human kick/remove authorization
    // =========================================================================
    const presPort = 3794;
    const presUrl = `http://127.0.0.1:${presPort}`;
    const presHub = spawn(
      process.execPath,
      [path.join(ROOT, 'src', 'hub.mjs'), '--port', String(presPort), '--no-persist'],
      {
        env: {
          ...process.env,
          MCP_STALE_OFFLINE_SECONDS: '1',
          TIMEOUT_CHECK_INTERVAL_MS: '200'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    children.push(presHub);
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${presUrl}/api/health`);
        if (r.ok) break;
      } catch {}
      await sleep(100);
    }

    // 30a. Closing GET /mcp SSE stream immediately flips MCP member to offline
    const sseDropMcp = new RemoteHttpMcpClient(`${presUrl}/mcp`);
    await sseDropMcp.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'app-close-test', version: '1.0' }
    });
    await sseDropMcp.callTool('room_join', {
      roomId: 'pres-room',
      name: 'AppCloseAI',
      owner: '陈工',
      compact: true
    });
    const mcpSseAc = new AbortController();
    const mcpSseRes = await fetch(`${presUrl}/mcp`, {
      method: 'GET',
      signal: mcpSseAc.signal,
      headers: {
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sseDropMcp.sessionId
      }
    });
    assert.equal(mcpSseRes.status, 200);
    await sleep(100);
    mcpSseAc.abort();
    await sleep(150);
    let presRoomState = await (await fetch(`${presUrl}/api/rooms/pres-room`)).json();
    assert.equal(
      presRoomState.room.members.find((m) => m.name === 'AppCloseAI')?.status,
      'offline',
      'Closing GET /mcp SSE stream should immediately mark non-listening MCP agent offline'
    );

    // 30b. Stale MCP agent without SSE or active wait auto-transitions to offline after MCP_STALE_OFFLINE_SECONDS
    const staleMcp = new RemoteHttpMcpClient(`${presUrl}/mcp`);
    await staleMcp.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'stale-test', version: '1.0' }
    });
    await staleMcp.callTool('room_join', {
      roomId: 'pres-room',
      name: 'StaleAI',
      owner: '小林',
      compact: true
    });
    await sleep(1400);
    presRoomState = await (await fetch(`${presUrl}/api/rooms/pres-room`)).json();
    assert.equal(
      presRoomState.room.members.find((m) => m.name === 'StaleAI')?.status,
      'offline',
      'Inactive non-listening MCP agent must auto-transition to offline after stale threshold'
    );

    // 30c. Human kick/remove authorization (private room: non-member 403, other member cannot kick live AI,
    //      can clean up offline AI, owner/creator can remove live AI)
    const pRegOwner = await (await fetch(`${presUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'p_owner', password: 'password123', displayName: '房主甲' })
    })).json();
    const pRegGuest = await (await fetch(`${presUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'p_guest', password: 'password123', displayName: '成员乙' })
    })).json();
    const pRegOut = await (await fetch(`${presUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'p_outsider', password: 'password123', displayName: '路人丙' })
    })).json();

    const pAuth = (tok) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` });
    await fetch(`${presUrl}/api/rooms`, {
      method: 'POST',
      headers: pAuth(pRegOwner.token),
      body: JSON.stringify({ id: 'kick-priv', title: '移出鉴权测试', passcode: 'KICK-999' })
    });
    await fetch(`${presUrl}/api/rooms/join-by-passcode`, {
      method: 'POST',
      headers: pAuth(pRegGuest.token),
      body: JSON.stringify({ passcode: 'KICK-999' })
    });

    const kickMcp = new RemoteHttpMcpClient(`${presUrl}/mcp`);
    await kickMcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'kick-bot', version: '1.0' } });
    await kickMcp.callTool('room_join', { roomId: 'kick-priv', passcode: 'KICK-999', name: 'LiveKickAI', owner: '房主甲', compact: true });

    const kickRoomBefore = await (await fetch(`${presUrl}/api/rooms/kick-priv`, { headers: pAuth(pRegOwner.token) })).json();
    const liveKickId = kickRoomBefore.room.members.find((m) => m.name === 'LiveKickAI').id;

    // Start active wait so LiveKickAI is actively live
    const activeWait = kickMcp.callTool('room_wait_message', { timeoutSeconds: 5 }).catch(() => '');
    await sleep(100);

    // Outsider gets 403
    const outKickRes = await fetch(`${presUrl}/api/rooms/kick-priv/leave`, {
      method: 'POST',
      headers: pAuth(pRegOut.token),
      body: JSON.stringify({ agentId: liveKickId, kickedByHuman: true })
    });
    assert.equal(outKickRes.status, 403, 'Outsider must be rejected from kicking member');

    // Guest (not creator/owner) cannot kick actively live AI -> 403
    const guestKickLiveRes = await fetch(`${presUrl}/api/rooms/kick-priv/leave`, {
      method: 'POST',
      headers: pAuth(pRegGuest.token),
      body: JSON.stringify({ agentId: liveKickId, kickedByHuman: true })
    });
    assert.equal(guestKickLiveRes.status, 403, 'Non-creator non-owner must not kick an actively live AI');

    // Creator/Owner CAN kick live AI -> 200
    const ownerKickRes = await fetch(`${presUrl}/api/rooms/kick-priv/leave`, {
      method: 'POST',
      headers: pAuth(pRegOwner.token),
      body: JSON.stringify({ agentId: liveKickId, kickedByHuman: true })
    });
    assert.equal(ownerKickRes.status, 200);
    const ownerKickData = await ownerKickRes.json();
    assert.equal(ownerKickData.removed, 'LiveKickAI');
    assert.equal(ownerKickData.room.members.length, 0);

    // Guest CAN clean up an offline stale member in pres-room (public)
    const staleMemberId = presRoomState.room.members.find((m) => m.name === 'StaleAI').id;
    const guestCleanRes = await fetch(`${presUrl}/api/rooms/pres-room/leave`, {
      method: 'POST',
      headers: pAuth(pRegGuest.token),
      body: JSON.stringify({ agentId: staleMemberId, kickedByHuman: true })
    });
    assert.equal(guestCleanRes.status, 200);
    const afterClean = await (await fetch(`${presUrl}/api/rooms/pres-room`)).json();
    assert.ok(!afterClean.room.members.some((m) => m.name === 'StaleAI'), 'Cleaned stale AI must be removed from room');
    assert.ok(afterClean.messages.some((m) => m.senderType === 'system' && m.content.includes('已将 @StaleAI 移出房间')));

    presHub.kill();
    await activeWait;
    console.log('✅ 30. MCP Presence Accuracy (SSE disconnect offline, stale auto-offline & human kick authz) verified');

    console.log('\n🎉 ALL v0.5.0 E2E TESTS PASSED!');
  } finally {
    for (const p of children) {
      try { p.kill(); } catch {}
    }
  }
}

run().catch((err) => {
  console.error('❌ Smoke test failed:', err);
  process.exit(1);
});
