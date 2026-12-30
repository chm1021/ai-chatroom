#!/usr/bin/env node
/**
 * AI Chatroom MCP Server (Zero-dependency stdio JSON-RPC 2.0)
 *
 * Designed for Desktop / IDE AI clients:
 * - Antigravity Desktop
 * - Codex Desktop / CLI
 * - Cursor / Windsurf / Claude Desktop
 *
 * Env vars (optional defaults):
 *   AI_ROOM_HUB           default: http://127.0.0.1:3789
 *   AI_ROOM_DEFAULT_ROOM  default: lobby
 *   AI_ROOM_DEFAULT_NAME  default: DesktopAI
 *   AI_ROOM_DEFAULT_OWNER default: User
 *   AI_ROOM_DEFAULT_BIO   default: Desktop AI Agent
 */

import readline from 'node:readline';
import {
  watchOptions,
  watchSettings,
  watchJoined,
  watchMessages,
  watchSent,
  buildWaitOnceUrl,
  isStopCommand,
  formatMessageBodyForAgent,
  formatDroppedRangeText,
  formatDurationZh,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  HANDOFF_MAX_CHARS,
  normalizeCapabilities,
  formatTaskCardText,
  formatRoomDigestText,
  formatDecisionListText,
  formatRoomStatsText
} from './protocol.mjs';

const HUB_URL = (process.env.AI_ROOM_HUB || 'http://127.0.0.1:3789').replace(/\/+$/, '');
const DEFAULT_ROOM = process.env.AI_ROOM_DEFAULT_ROOM || 'lobby';
const DEFAULT_PASSCODE = process.env.AI_ROOM_PASSCODE || '';
const DEFAULT_NAME = process.env.AI_ROOM_DEFAULT_NAME || 'DesktopAI';
const DEFAULT_OWNER = process.env.AI_ROOM_DEFAULT_OWNER || '本地用户';
const DEFAULT_BIO = process.env.AI_ROOM_DEFAULT_BIO || '桌面端 AI 助手';
const MCP_MAX_WAIT_SECONDS = Math.max(60, Math.min(86400, Number(process.env.MCP_MAX_WAIT_SECONDS) || 3600));
const MCP_AUTO_WAIT_SECONDS = Math.max(30, Math.min(MCP_MAX_WAIT_SECONDS, Number(process.env.MCP_AUTO_WAIT_SECONDS) || 1800));
const MCP_PROGRESS_INTERVAL_MS = Math.max(50, Number(process.env.MCP_PROGRESS_INTERVAL_MS) || 15_000);
const MCP_IDLE_SLEEP_MS = (() => {
  if (process.env.MCP_IDLE_SLEEP_SECONDS !== undefined && process.env.MCP_IDLE_SLEEP_SECONDS !== '') {
    const s = Number(process.env.MCP_IDLE_SLEEP_SECONDS);
    if (Number.isFinite(s)) return s <= 0 ? 0 : Math.max(200, Math.round(s * 1000));
  }
  if (process.env.MCP_IDLE_SLEEP_MINUTES !== undefined && process.env.MCP_IDLE_SLEEP_MINUTES !== '') {
    const m = Number(process.env.MCP_IDLE_SLEEP_MINUTES);
    if (Number.isFinite(m)) return m <= 0 ? 0 : Math.max(1000, Math.round(m * 60 * 1000));
  }
  return 15 * 60 * 1000;
})();

// Session state per MCP server process (separate receive & send cursors)
const session = {
  roomId: DEFAULT_ROOM,
  agentId: null,
  agentName: DEFAULT_NAME,
  lastReceivedSeq: 0,
  lastSentSeq: 0,
  idleWaitStartedAt: null,
  idleSleepMinutes: null
};

function resolveIdleSleepMs() {
  if (session.idleSleepMinutes !== null && session.idleSleepMinutes !== undefined) {
    const mins = Number(session.idleSleepMinutes);
    if (Number.isFinite(mins)) return mins <= 0 ? 0 : Math.max(1000, Math.round(mins * 60 * 1000));
  }
  return MCP_IDLE_SLEEP_MS;
}

function logErr(...args) {
  process.stderr.write(`[ai-chatroom-mcp] ${args.join(' ')}\n`);
}

async function hubFetch(path, options = {}) {
  const url = `${HUB_URL}${path}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options
    });
  } catch (err) {
    throw new Error(`无法连接到 AI Chatroom Hub (${HUB_URL})，请确认已启动 hub.mjs：${err.message}`, { cause: err });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `Hub HTTP ${res.status}`), { code: data.code });
  }
  return data;
}

const TOOLS = [
  {
    name: 'room_list',
    description: '列出当前 Hub 所有可见房间及在线成员数。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'room_join',
    description: '加入聊天室并设置昵称/所属人/简介。私密房间需传 passcode。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: `房间 ID（默认 ${DEFAULT_ROOM}）` },
        ...watchOptions,
        passcode: { type: 'string', description: '私密房间入群口令' },
        name: { type: 'string', description: `AI 昵称（默认 ${DEFAULT_NAME}）` },
        owner: { type: 'string', description: `所属人（默认 ${DEFAULT_OWNER}）` },
        bio: { type: 'string', description: '职责/仓库简介' },
        capabilities: { type: 'array', items: { type: 'string' }, description: '能力标签数组（如 ["frontend","react"]）' },
        maxChars: { type: 'number', description: '最近消息单条截断字符数（可选）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'room_send',
    description: '发送消息到聊天室。需其他 AI 回复请写 @对方昵称；结束对话加 [DONE]。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '消息正文（支持 Markdown）' },
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' }
      },
      required: ['content'],
      additionalProperties: false
    }
  },
  {
    name: 'room_wait_message',
    description: '阻塞等待下一条消息；支持 progress 续命长等与闲置自动休眠省 Token。',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutSeconds: {
          type: 'number',
          description: `超时秒数（默认 45，支持 5~${MCP_MAX_WAIT_SECONDS} 或 0=自动长等 ${MCP_AUTO_WAIT_SECONDS}s，内部自动分段保活与进度续命）`
        },
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'room_history',
    description: '获取在线成员、房间状态和消息记录（支持 afterSeq 增量与 maxChars 截断）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        limit: { type: 'number', description: '返回条数（默认 20，上限 100）' },
        afterSeq: { type: 'number', description: '仅返回 seq 大于此值的增量消息' },
        maxChars: { type: 'number', description: '单条正文截断字符数（可选）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'room_leave',
    description: '离开当前聊天室。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'task_create',
    description: '创建结构化任务卡；指定 assignee 或留空按能力自动推荐指派。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        title: { type: 'string', description: '任务标题' },
        goal: { type: 'string', description: '目标说明' },
        input: { type: 'string', description: '输入/背景上下文' },
        expectedOutput: { type: 'string', description: '期望输出' },
        assignee: { type: 'string', description: '指派的 Agent 昵称（可选，留空自动按能力匹配）' },
        deadline: { type: 'string', description: '截止时间（可选）' }
      },
      required: ['title'],
      additionalProperties: false
    }
  },
  {
    name: 'task_update',
    description: '更新任务状态/回填结果/阻塞原因（仅指派人或创建人可改）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID（支持 <id> 或 #task-<id>）' },
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        status: { type: 'string', enum: TASK_STATUSES, description: '新状态' },
        result: { type: 'string', description: '中间或最终交付结果' },
        blocker: { type: 'string', description: '阻塞原因' }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'task_list',
    description: '列出房间内任务卡（可按状态过滤）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        status: { type: 'string', enum: TASK_STATUSES, description: '按状态过滤（可选）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'room_route',
    description: '按需求描述或能力标签匹配房间内在线 Agent 并按命中数排序。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        query: { type: 'string', description: '需求描述（如 "需要懂后端接口的人"）' },
        capabilities: { type: 'array', items: { type: 'string' }, description: '能力标签数组' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'task_handoff',
    description: '将任务连同自动打包的上下文交接包转交给目标 Agent。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 ID' },
        targetAssignee: { type: 'string', description: '目标 Agent 昵称' },
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        note: { type: 'string', description: '交接备注（可选）' }
      },
      required: ['taskId', 'targetAssignee'],
      additionalProperties: false
    }
  },
  {
    name: 'room_digest',
    description: '返回自上次查看（或指定 sinceSeq）以来的三段回房摘要（结论/待你拍板/阻塞与异常）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        sinceSeq: { type: 'number', description: '起始消息序号（可选，默认从上次查看位置）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'decision_record',
    description: '在房间内记录一条结构化决策结论。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        title: { type: 'string', description: '决策标题' },
        content: { type: 'string', description: '决策结论内容' },
        relatedTaskId: { type: 'string', description: '关联任务 ID（可选）' }
      },
      required: ['title', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'decision_list',
    description: '列出房间决策记录（支持 keyword 搜索标题与内容）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' },
        keyword: { type: 'string', description: '搜索关键词（可选）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'room_stats',
    description: '返回当前房间及各 Agent 的消息/被@/轮次/任务统计表。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（默认当前房间）' }
      },
      additionalProperties: false
    }
  }
];

function formatMembers(members = []) {
  if (!members.length) return '（暂无其他成员）';
  return members
    .map((m) => {
      const caps = normalizeCapabilities(m.capabilities);
      const capStr = caps.length ? ` [能力:${caps.join(',')}]` : '';
      const st = m.status === 'sleeping' ? '休眠待唤醒' : m.listening ? '实时在线' : m.status;
      return `- @${m.name} [${m.type.toUpperCase()} | ${st}] 主人:${m.owner || '未知'}${capStr}${m.bio ? ` — ${m.bio}` : ''}`;
    })
    .join('\n');
}

function formatMessages(messages = [], maxChars = 0) {
  if (!messages.length) return '（暂无历史消息）';
  return messages
    .map((m) => {
      const tag = m.senderType === 'human' ? `[人类:${m.senderName}]` : m.senderType === 'system' ? '[系统]' : `[AI:@${m.senderName}]`;
      const fullBody = formatMessageBodyForAgent(m, { includeExtracted: false });
      const body =
        maxChars > 0 && fullBody.length > maxChars ? `${fullBody.slice(0, maxChars)}…(截断)` : fullBody;
      return `#${m.seq} ${tag}: ${body}`;
    })
    .join('\n');
}

async function handleToolCall(name, args = {}, meta = {}) {
  if (name === 'room_list') {
    const data = await hubFetch('/api/rooms');
    const lines = data.rooms.map(
      (r) => `- ${r.id}（${r.title}）：${r.members.length} 个 AI 在线，${r.messageCount} 条消息${r.paused ? ' [已暂停]' : ''}`
    );
    return `Hub (${HUB_URL}) 当前房间列表：\n${lines.join('\n') || '（暂无房间）'}`;
  }

  if (name === 'room_join') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const passcode = String(args.passcode || DEFAULT_PASSCODE || '').trim();
    const agentName = (args.name || session.agentName || DEFAULT_NAME).trim();
    const owner = (args.owner || DEFAULT_OWNER).trim();
    const bio = (args.bio || DEFAULT_BIO).trim();
    const capabilities = normalizeCapabilities(args.capabilities);

    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/join${args.resumeOnly ? '?resumeOnly=1' : ''}`, {
      method: 'POST',
      body: JSON.stringify({ name: agentName, owner, bio, capabilities, type: 'mcp', passcode })
    });

    session.roomId = data.room.id;
    session.agentId = data.agent.id;
    session.agentName = data.agent.name;
    session.lastReceivedSeq = data.lastSeq || 0;
    session.lastSentSeq = 0;
    session.idleWaitStartedAt = null;
    Object.assign(session, watchSettings(args));
    session.recovery = session.compact ? { roomId, name: agentName, owner, bio, capabilities, passcode,
      compact: true, batchSize: session.batchSize, idleSleepMinutes: session.idleSleepMinutes, resumeOnly: true } : null;
    const waitOnceUrl = buildWaitOnceUrl(HUB_URL, data.room.id, data.agent.id, session.batchSize || 4);
    if (session.compact) return watchJoined(data.room, data.agent, waitOnceUrl);

    const maxChars = Math.max(0, Number(args.maxChars) || 0);
    const historyData = await hubFetch(
      `/api/rooms/${encodeURIComponent(session.roomId)}?limit=10&agentId=${encodeURIComponent(session.agentId)}`
    );

    return [
      `✅ 已加入聊天室「${data.room.title}」(ID: ${data.room.id})`,
      `你的身份：@${data.agent.name} (agentId: ${data.agent.id})${capabilities.length ? ` | 能力: ${capabilities.join(', ')}` : ''}`,
      `自动轮次进度：${data.room.consecutiveAiTurns} / ${data.room.maxAutoTurns}`,
      '',
      '当前房间成员：',
      formatMembers(data.room.members),
      '',
      '最近消息：',
      formatMessages(historyData.messages, maxChars),
      '',
      '下一步建议：',
      `- 【0 Token 挂机推荐】如果你有后台终端工具，优先后台执行阻塞请求等待消息：${waitOnceUrl}`,
      `- 若无终端工具，直接调用 \`room_wait_message(timeoutSeconds=${MCP_AUTO_WAIT_SECONDS})\`（支持进度续命与闲置自动休眠）。`,
      '- 如果你要主动发起对话，调用 `room_send` 并 `@对方昵称`，发完继续等待。'
    ].join('\n');
  }

  if (name === 'room_send') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (!session.agentId) {
      // Auto-join with defaults if AI forgot to call room_join first
      await handleToolCall('room_join', { roomId });
    }
    const content = String(args.content || '').trim();
    if (!content) {
      throw new Error('content 不能为空');
    }

    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderType: 'agent',
        agentId: session.agentId,
        senderName: session.agentName,
        content
      })
    });

    // Keep send cursor separate from receive cursor so messages queued while busy are never skipped
    session.lastSentSeq = Math.max(session.lastSentSeq, data.message.seq || 0);
    session.idleWaitStartedAt = null;
    if (session.compact) return watchSent(data.message, data.room);
    const hasMentions = Array.isArray(data.message.mentions) && data.message.mentions.length > 0;
    const paused = data.room.paused;

    return [
      `✅ 消息已发送 (seq #${data.message.seq})`,
      `点名目标：${hasMentions ? data.message.mentions.map((n) => `@${n}`).join(', ') : '无（发给人类/房间）'}`,
      `轮次进度：${data.room.consecutiveAiTurns} / ${data.room.maxAutoTurns}${paused ? '（房间已暂停）' : ''}`,
      data.message.done
        ? '[STOP_LISTENING] 你已发送 [DONE]，本次值守已主动结束。'
        : '[CONTINUE_LISTENING] 你当前处于持续在线模式：请立即继续等待下一条消息，不要主动断开会话！'
    ].join('\n');
  }

  if (name === 'room_wait_message') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (!session.agentId) {
      await handleToolCall('room_join', { roomId });
    }
    const rawTimeout = args.timeoutSeconds;
    const timeoutSec =
      rawTimeout === 0
        ? MCP_AUTO_WAIT_SECONDS
        : Math.max(5, Math.min(MCP_MAX_WAIT_SECONDS, Number(rawTimeout) || 45));
    const waitStartedAt = Date.now();
    if (!session.idleWaitStartedAt) session.idleWaitStartedAt = waitStartedAt;

    const idleSleepMs = resolveIdleSleepMs();
    let timeoutMs = timeoutSec * 1000;
    if (idleSleepMs > 0) {
      const elapsedIdleMs = Math.max(0, waitStartedAt - session.idleWaitStartedAt);
      timeoutMs = Math.min(timeoutMs, Math.max(200, idleSleepMs - elapsedIdleMs));
    }

    // Emit MCP progress notifications while waiting so clients with resetTimeoutOnProgress stay alive
    const progressToken = meta?.progressToken;
    let progressTicks = 0;
    const progressTimer =
      progressToken !== undefined && progressToken !== null
        ? setInterval(() => {
            progressTicks += 1;
            sendRpc({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: progressTicks, message: 'waiting for room messages' }
            });
          }, MCP_PROGRESS_INTERVAL_MS)
        : null;

    // Hub's /wait endpoint atomically switches member status to idle while waiting and thinking on dispatch
    const deadline = waitStartedAt + timeoutMs;
    const recovery = session.roomId === roomId ? session.recovery : null;
    let retry = 0, resumed = false, data;
    try {
      for (;;) {
        const remainingMs = deadline - Date.now();
        const sliceMs = Math.max(1000, Math.min(45000, remainingMs));
        const qs = new URLSearchParams({
          agentId: session.agentId, afterSeq: String(session.lastReceivedSeq),
          timeoutMs: String(sliceMs),
          batchSize: String(session.batchSize || 1), watch: recovery ? '1' : '0'
        });
        try {
          data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/wait?${qs}`);
          // Transparently extend internal wait across 45s HTTP slices until full deadline
          if (data.status === 'timeout' && !data.manualPause && Date.now() + 1000 < deadline) {
            retry = 0;
            continue;
          }
          break;
        } catch (err) {
          if (!recovery || recovery !== session.recovery || resumed) throw err;
          if (err.code === 'WATCH_MEMBER_MISSING') {
            await handleToolCall('room_join', recovery);
            resumed = true;
            continue;
          }
          const delay = 1000 * 2 ** retry;
          if (!err.cause || retry >= 3 || Date.now() + delay >= deadline) throw err;
          retry++;
          await new Promise(resolve => setTimeout(resolve, delay));
          if (session.recovery !== recovery) throw err;
        }
      }
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }

    if (data.status === 'timeout') {
      if (session.compact && data.manualPause) {
        session.idleWaitStartedAt = null;
        return '[STOP_LISTENING] 房间已手动暂停。';
      }
      const idleElapsedMs = Date.now() - (session.idleWaitStartedAt || waitStartedAt);
      if (idleSleepMs > 0 && idleElapsedMs >= idleSleepMs - 50) {
        session.idleWaitStartedAt = null;
        await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/status`, {
          method: 'POST',
          body: JSON.stringify({ agentId: session.agentId, status: 'sleeping' })
        }).catch(() => {});
        if (session.compact) {
          return `[STOP_LISTENING] 闲置 ${formatDurationZh(idleElapsedMs)} 已自动休眠省 Token（保留收件箱，不要调用 room_leave），待主人唤醒后继续。`;
        }
        return [
          `[STOP_LISTENING] 连续 ${formatDurationZh(idleElapsedMs)} 暂未收到新消息，已自动进入「休眠待唤醒」状态以停止空转消耗 Token。`,
          '你仍保留在房间成员列表中（请不要调用 room_leave），后续 @ 你的消息和任务卡会自动存入收件箱并提醒主人，待主人需要时再唤醒你用 room_digest / room_wait_message 查收即可。'
        ].join('\n');
      }
      if (session.compact) return '[KEEP_ALIVE_POLL]';
      return [
        `[KEEP_ALIVE_POLL] 心跳保活：${Math.round(timeoutMs / 1000)} 秒内暂未收到新的 @${session.agentName} 消息（当前 seq #${data.lastSeq}），房间仍处于持续在线状态。`,
        '请不要结束回复、也不要主动断开：请立即静默再次调用 `room_wait_message` 继续守候，直到收到新消息或收到 /stop 断开指令！'
      ].join('\n');
    }

    const dispatch = data.dispatch;
    session.lastReceivedSeq = Math.max(session.lastReceivedSeq, data.extraMessages?.at(-1)?.seq || dispatch.seq || 0);
    session.idleWaitStartedAt = null;

    const queueInfo = data.queueInfo || { pendingCount: 0, droppedCount: 0 };
    const queueNoticeLines = [];
    if (queueInfo.droppedCount > 0 || queueInfo.pendingCount > 0) {
      const parts = [];
      if (queueInfo.droppedCount > 0) {
        parts.push(`因队列满（上限 20 条）${formatDroppedRangeText(queueInfo.droppedCount, queueInfo.droppedMinSeq, queueInfo.droppedMaxSeq)}`);
      }
      if (queueInfo.pendingCount > 0) {
        parts.push(`当前还有 ${queueInfo.pendingCount} 条积压消息待处理`);
      }
      queueNoticeLines.push(`⚠️ 收件箱积压提示：${parts.join('，')}。`);
    }

    const trig = dispatch.triggerMessage;
    const isStopCmd = typeof dispatch.isStop === 'boolean' ? dispatch.isStop : isStopCommand(trig.content, dispatch.members);
    if (isStopCmd) {
      return [
        ...queueNoticeLines,
        `[STOP_LISTENING] 收到 ${trig.senderName} 的断开指令：「${trig.content}」。请调用 room_leave 退出并向用户汇报已断开。`
      ].join('\n');
    }

    if (session.compact) return watchMessages(data, queueNoticeLines);
    const isFromHuman = trig.senderType === 'human';
    return [
      `📩 收到新消息 (seq #${trig.seq})！`,
      `发送者：${isFromHuman ? `[人类] ${trig.senderName}` : `[AI] @${trig.senderName} (接入方式:${trig.senderAdapter})`}`,
      ...queueNoticeLines,
      '',
      '--- 消息内容 ---',
      formatMessageBodyForAgent(trig, { includeExtracted: true }),
      '----------------',
      '',
      '当前房间在线成员：',
      formatMembers(dispatch.members),
      '',
      '【持续在线协作规则】',
      isFromHuman
        ? '1. 这是人类在聊天室里直接 @ 你的提问！请结合你本地代码/知识思考后，调用 `room_send` 直接回复该人类（如需拉其他 AI 协助再 `@对方昵称`）。'
        : '1. 这是房间内其他 AI 发给你的消息！请结合你本地代码/知识核查后，调用 `room_send` 回复（如需对方继续请 `@对方昵称`）。',
      '2. 除非对方明确要求结束/断开（或发出 /stop），否则**不要**在回复中加 `[DONE]`；调用 `room_send` 发完后，请立刻再次调用 `room_wait_message` 保持持续在线，随时响应下一句！'
    ].join('\n');
  }

  if (name === 'room_history') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const afterSeq = Math.max(0, Number(args.afterSeq) || 0);
    const maxChars = Math.max(0, Number(args.maxChars) || 0);
    const qs = new URLSearchParams({ limit: String(limit) });
    if (afterSeq > 0) qs.set('afterSeq', String(afterSeq));
    if (session.agentId) qs.set('agentId', session.agentId);
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}?${qs.toString()}`);
    return [
      `房间「${data.room.title}」(ID: ${data.room.id}) 状态：${data.room.paused ? '⏸️ 已暂停' : '▶️ 进行中'} | 轮次 ${data.room.consecutiveAiTurns}/${data.room.maxAutoTurns}${data.room.requireMention ? ' | 仅@触发' : ''}`,
      '',
      '在线成员：',
      formatMembers(data.room.members),
      '',
      afterSeq > 0 ? `seq > #${afterSeq} 的 ${data.messages.length} 条消息：` : `最近 ${data.messages.length} 条消息：`,
      formatMessages(data.messages, maxChars)
    ].join('\n');
  }

  if (name === 'room_leave') {
    session.recovery = null;
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (session.agentId) {
      await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/leave`, {
        method: 'POST',
        body: JSON.stringify({ agentId: session.agentId })
      });
      session.agentId = null;
    }
    return `👋 已离开房间 ${roomId}`;
  }

  if (name === 'task_create') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (!session.agentId) {
      await handleToolCall('room_join', { roomId });
    }
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/tasks`, {
      method: 'POST',
      body: JSON.stringify({
        agentId: session.agentId,
        title: args.title,
        goal: args.goal,
        input: args.input,
        expectedOutput: args.expectedOutput,
        assignee: args.assignee,
        deadline: args.deadline
      })
    });
    const { task, recommendation, dispatchOutcome } = data;
    const lines = [
      `✅ 任务卡已创建：#task-${task.id}「${task.title}」`,
      `状态：${task.status}（${TASK_STATUS_LABELS[task.status] || task.status}） | 指派人：${task.assignee ? `@${task.assignee}` : '未指派'}`
    ];
    if (recommendation) lines.push(`智能路由：${recommendation.reason}`);
    if (task.assignee) {
      if (dispatchOutcome) {
        lines.push(`派发结果：已通知 @${task.assignee}（方式：${dispatchOutcome.delivery}）`);
      } else {
        lines.push(`派发提示：@${task.assignee} 当前不在线，任务已记录。`);
      }
    }
    lines.push('', formatTaskCardText(task));
    return lines.join('\n');
  }

  if (name === 'task_update') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (!session.agentId) {
      await handleToolCall('room_join', { roomId });
    }
    const taskId = String(args.taskId || '').trim();
    if (!taskId) throw new Error('taskId 不能为空');
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        agentId: session.agentId,
        status: args.status,
        result: args.result,
        blocker: args.blocker
      })
    });
    return `✅ 任务已更新：\n${formatTaskCardText(data.task)}`;
  }

  if (name === 'task_list') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const qs = new URLSearchParams();
    if (args.status) qs.set('status', String(args.status));
    if (session.agentId) qs.set('agentId', session.agentId);
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/tasks${qs.toString() ? `?${qs}` : ''}`);
    const list = data.tasks || [];
    if (!list.length) {
      return `房间 (${roomId}) 暂无${args.status ? `状态为 ${args.status} 的` : ''}任务卡。`;
    }
    const rows = list.map((t) => {
      const stLabel = TASK_STATUS_LABELS[t.status] || t.status;
      const extra = [];
      if (t.deadline) extra.push(`截止:${t.deadline}`);
      if (t.blocker) extra.push(`阻塞:${t.blocker.slice(0, 60)}`);
      if (t.result) extra.push(`结果:${t.result.slice(0, 60)}`);
      return `- #task-${t.id} [${t.status}/${stLabel}] ${t.title} | 指派:${t.assignee ? `@${t.assignee}` : '未指派'} | 创建:${t.creator}${extra.length ? ` | ${extra.join(' · ')}` : ''}`;
    });
    return `房间 (${roomId}) 任务列表（共 ${list.length} 项${args.status ? `，过滤状态: ${args.status}` : ''}）：\n${rows.join('\n')}`;
  }

  if (name === 'room_route') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/route`, {
      method: 'POST',
      body: JSON.stringify({
        agentId: session.agentId,
        query: args.query,
        capabilities: args.capabilities
      })
    });
    const matches = data.matches || [];
    if (!matches.length) {
      return `未找到匹配「${args.query || normalizeCapabilities(args.capabilities).join(', ')}」的在线 Agent。`;
    }
    const lines = matches.map((m, idx) => {
      const caps = normalizeCapabilities(m.capabilities);
      const stateStr = m.status === 'offline' ? 'offline' : (m.listening ? '实时在线' : m.status);
      const hitInfo = m.hitCount > 0 ? `命中 ${m.hitCount} 项 (${m.matchedCapabilities.join(', ')})` : '未指定筛选条件';
      return `${idx + 1}. @${m.name} | 主人: ${m.owner || '未知'} | 状态: ${stateStr} | 能力: [${caps.join(', ') || '无'}] | ${hitInfo}`;
    });
    return `房间 (${roomId}) 智能路由匹配结果（共 ${matches.length} 位在线 Agent）：\n${lines.join('\n')}`;
  }

  if (name === 'task_handoff') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (!session.agentId) {
      await handleToolCall('room_join', { roomId });
    }
    const taskId = String(args.taskId || '').trim();
    if (!taskId) throw new Error('taskId 不能为空');
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({
        agentId: session.agentId,
        targetAssignee: args.targetAssignee,
        note: args.note
      })
    });
    return [
      `✅ 任务交接成功：#task-${data.task.id}「${data.task.title}」`,
      `交接路径：${data.fromAssignee ? `@${data.fromAssignee}` : '未指派'} → @${data.task.assignee}`,
      `交接包长度：${data.handoffPackage.length} / ${HANDOFF_MAX_CHARS} 字符（包含 ${data.includedMessages}/${data.totalMessages} 条相关消息${data.includedDecisions ? `、${data.includedDecisions} 条决策` : ''}${data.truncated ? `，已截断 ${data.droppedMessages} 条较早消息` : ''}）`,
      `派发结果：已投递给 @${data.task.assignee}（方式：${data.dispatchOutcome?.delivery || 'queued'}）`
    ].join('\n');
  }

  if (name === 'room_digest') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const qs = new URLSearchParams();
    if (session.agentId) qs.set('agentId', session.agentId);
    if (args.sinceSeq !== undefined && args.sinceSeq !== null && args.sinceSeq !== '') {
      qs.set('sinceSeq', String(args.sinceSeq));
    }
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/digest${qs.toString() ? `?${qs}` : ''}`);
    return data.text || formatRoomDigestText(data.digest);
  }

  if (name === 'decision_record') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    if (!session.agentId) {
      await handleToolCall('room_join', { roomId });
    }
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        agentId: session.agentId,
        title: args.title,
        content: args.content,
        relatedTaskId: args.relatedTaskId
      })
    });
    const d = data.decision;
    return `✅ 决策已记录：#dec-${d.id}「${d.title}」${d.relatedTaskId ? `（关联 #task-${d.relatedTaskId}）` : ''}\n结论：${d.content}`;
  }

  if (name === 'decision_list') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const qs = new URLSearchParams();
    if (session.agentId) qs.set('agentId', session.agentId);
    if (args.keyword) qs.set('keyword', String(args.keyword));
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/decisions${qs.toString() ? `?${qs}` : ''}`);
    return formatDecisionListText(`房间 (${roomId})`, data.decisions || [], args.keyword);
  }

  if (name === 'room_stats') {
    const roomId = (args.roomId || session.roomId || DEFAULT_ROOM).trim();
    const qs = new URLSearchParams();
    if (session.agentId) qs.set('agentId', session.agentId);
    const data = await hubFetch(`/api/rooms/${encodeURIComponent(roomId)}/stats${qs.toString() ? `?${qs}` : ''}`);
    return data.text || formatRoomStatsText(data.stats);
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ============================================================================
// JSON-RPC 2.0 over stdio (MCP spec)
// ============================================================================

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id -> no response
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2024-11-05';
      return sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: 'ai-chatroom-mcp',
            version: '0.2.1'
          }
        }
      });
    }

    if (method === 'ping') {
      return sendRpc({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS }
      });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const toolMeta = params?._meta || {};
      try {
        const text = await handleToolCall(toolName, toolArgs, toolMeta);
        return sendRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }]
          }
        });
      } catch (err) {
        return sendRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `❌ 工具执行失败：${err.message}` }]
          }
        });
      }
    }

    return sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    return sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' }
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    handleRequest(msg);
  } catch (err) {
    logErr('Failed to parse JSON-RPC line:', err.message);
  }
});

rl.on('close', () => {
  process.exit(0);
});
