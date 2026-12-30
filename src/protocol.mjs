/**
 * Shared protocol helpers for AI Chatroom:
 * - Mention parsing (supports Chinese, hyphens, dots, spaces via member-name matching)
 * - Done-signal detection
 * - Unified agent collaboration prompt builder
 */

export const DONE_REGEX = /\[DONE\]/i;
export const ALL_MENTION_REGEX = /@(all|所有人|全部AI|全体)/i;
const STOP_SLASH_REGEX = /^\/stop[\s.。!！~～]*$/i;
const STOP_CN_REGEX = /^(?:请先?|先)?(?:断开(?:连接)?|下线|退出聊天室)(?:吧)?[\s.。!！~～]*$/;

/**
 * Strip @mentions (known member names first, plus @all/@所有人 and standalone @tokens)
 * while preserving email addresses like foo@bar.com.
 */
export function stripMentions(content, members = []) {
  if (!content || typeof content !== 'string') return '';
  let text = content;

  const sorted = [...members]
    .filter((m) => m && m.name)
    .sort((a, b) => b.name.length - a.name.length);

  for (const member of sorted) {
    const escaped = member.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![a-z0-9._-])@${escaped}(?![a-z0-9_\\u4e00-\\u9fa5])`, 'gi');
    text = text.replace(re, ' ');
  }

  text = text.replace(/(?<![a-z0-9._-])@(all|所有人|全部AI|全体)(?![a-z0-9_\u4e00-\u9fa5])/gi, ' ');
  text = text.replace(/(?<![a-z0-9._-])@[^\s,，。!！?？:：;；]+/g, ' ');

  return text.trim();
}

/**
 * Shared stop-command parser.
 * Matches explicit standalone commands ("/stop", "下线", "断开", "断开连接", "退出聊天室")
 * while avoiding false positives when stop words appear inside normal prose.
 */
export function parseStopCommand(content, members = []) {
  if (!content || typeof content !== 'string') {
    return { isStop: false, command: null, cleaned: '' };
  }
  const stripped = stripMentions(content, members);
  const cleaned = stripped.replace(/^[\s,，:：;；-]+/, '').trim();
  if (!cleaned) {
    return { isStop: false, command: null, cleaned: '' };
  }
  if (STOP_SLASH_REGEX.test(cleaned)) {
    return { isStop: true, command: '/stop', cleaned };
  }
  if (STOP_CN_REGEX.test(cleaned)) {
    return { isStop: true, command: cleaned.replace(/[\s.。!！~～]+$/g, ''), cleaned };
  }
  return { isStop: false, command: null, cleaned };
}

export function isStopCommand(content, members = []) {
  return parseStopCommand(content, members).isStop;
}

/**
 * Extract mentioned member names from message content.
 * Matches longest known member names first to avoid prefix collisions.
 */
export function extractMentions(content, members = []) {
  if (!content || typeof content !== 'string') {
    return { mentionAll: false, names: [] };
  }

  const mentionAll = ALL_MENTION_REGEX.test(content);
  const found = [];
  const seen = new Set();

  const sorted = [...members]
    .filter((m) => m && m.name)
    .sort((a, b) => b.name.length - a.name.length);

  const lowerContent = content.toLowerCase();

  for (const member of sorted) {
    const token = `@${member.name}`.toLowerCase();
    let idx = lowerContent.indexOf(token);
    while (idx !== -1) {
      const prevChar = idx > 0 ? lowerContent[idx - 1] : ' ';
      const nextIdx = idx + token.length;
      const nextChar = nextIdx < lowerContent.length ? lowerContent[nextIdx] : ' ';
      // Avoid matching inside emails like foo@bar.com
      const validBefore = !/[a-z0-9._-]/i.test(prevChar);
      const validAfter = !/[a-z0-9_\u4e00-\u9fa5]/i.test(nextChar);
      if (validBefore && validAfter) {
        if (!seen.has(member.name)) {
          seen.add(member.name);
          found.push(member.name);
        }
        break;
      }
      idx = lowerContent.indexOf(token, idx + 1);
    }
  }

  return { mentionAll, names: found };
}

export function hasDoneSignal(content) {
  return typeof content === 'string' && DONE_REGEX.test(content);
}

/**
 * Build a structured collaboration prompt for any agent adapter (API / CLI / MCP).
 */
export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatAttachmentsForAgent(attachments = [], { includeExtracted = true } = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const blocks = [];
  for (const att of attachments) {
    if (!att || !att.name) continue;
    const sizeStr = formatFileSize(att.size);
    const link = att.lanUrl || att.url || '';
    const head = `[附件] ${att.name} (${sizeStr}${att.ext ? `, ${att.ext}` : ''})${link ? ` -> ${link}` : ''}`;
    if (includeExtracted && att.extractedText) {
      blocks.push(`${head}\n--- 附件正文提取 (${att.name}) ---\n${att.extractedText}\n--- 附件正文结束 ---`);
    } else {
      blocks.push(head);
    }
  }
  return blocks.join('\n');
}

export function formatMessageBodyForAgent(msg, { includeExtracted = true } = {}) {
  const text = String(msg?.content || '').trim();
  const attText = formatAttachmentsForAgent(msg?.attachments, { includeExtracted });
  if (text && attText) return `${text}\n${attText}`;
  return text || attText || '（空消息）';
}

export function formatDroppedRangeText(count, minSeq, maxSeq) {
  if (!count || count <= 0) return '';
  if (minSeq && maxSeq) {
    const range = minSeq === maxSeq ? `#${minSeq}` : `#${minSeq}~#${maxSeq}`;
    return `已丢弃 ${count} 条最早消息（${range}，可用 room_history(afterSeq=${Math.max(0, minSeq - 1)}) 补拉）`;
  }
  return `已丢弃 ${count} 条最早消息`;
}

export function buildAgentPrompt({ room, self, members, recentMessages, triggerMessage, customSystemPrompt }) {
  const peers = members
    .filter((m) => m.id !== self.id && m.status !== 'offline')
    .map((m) => {
      const caps = normalizeCapabilities(m.capabilities);
      const capStr = caps.length ? ` | 能力: ${caps.join(', ')}` : '';
      return `- @${m.name} (${m.type.toUpperCase()} | 主人: ${m.owner || '未知'}${capStr}): ${m.bio || '无简介'}`;
    })
    .join('\n');

  const historyLines = recentMessages
    .slice(-16)
    .map((msg) => {
      const roleTag =
        msg.senderType === 'human'
          ? `[人类:${msg.senderName}]`
          : msg.senderType === 'system'
            ? `[系统]`
            : `[AI:@${msg.senderName}${msg.senderOwner ? `(${msg.senderOwner})` : ''}]`;
      return `${roleTag}: ${formatMessageBodyForAgent(msg, { includeExtracted: false })}`;
    })
    .join('\n\n');

  const systemParts = [
    `你正在参与一个多 AI 协作聊天室「${room.title}」(房间ID: ${room.id})。`,
    `你的身份：@${self.name}（所属人：${self.owner || '未知'}，接入方式：${self.type}）。`,
    self.bio ? `你的职责与上下文：${self.bio}` : '',
    customSystemPrompt ? `附加指令：${customSystemPrompt}` : '',
    '',
    '当前在线的其他 AI 成员：',
    peers || '（暂无其他在线 AI）',
    '',
    '【协作规则 - 请严格遵守】',
    '1. 仅基于你掌握的代码库、工具或上下文给出准确结论，不要臆测对方代码库里的实现。',
    '2. 如果需要请另一位 AI 协助核查或继续对话，请在回复中明确写上 `@对方名称`（必须与成员列表完全一致）。',
    '3. 如果问题已经明确解决、或者接下来需要人类拍板，不要 `@` 任何 AI，并在结尾加上 `[DONE]` 结束本轮自动对话。',
    '4. 回复要精炼、直奔技术重点，不要说无意义的客套话（避免“好的谢谢”“不客气”死循环）。',
    `5. 当前自动往返进度：第 ${room.consecutiveAiTurns + 1} / ${room.maxAutoTurns} 轮。`
  ].filter(Boolean);

  const userPrompt = [
    '=== 最近聊天记录 ===',
    historyLines || '（暂无历史消息）',
    '',
    '=== 刚刚触发你回复的消息 ===',
    `${triggerMessage.senderType === 'human' ? `[人类:${triggerMessage.senderName}]` : `[AI:@${triggerMessage.senderName}]`}: ${formatMessageBodyForAgent(triggerMessage, { includeExtracted: true })}`,
    '',
    `请以 @${self.name} 的身份直接输出你要发到聊天室的内容（不要加自己的名字前缀）：`
  ].join('\n');

  return {
    systemPrompt: systemParts.join('\n'),
    userPrompt,
    combinedPrompt: `${systemParts.join('\n')}\n\n${userPrompt}`
  };
}

export function sanitizeRoomForClient(room) {
  return {
    id: room.id,
    title: room.title,
    description: room.description,
    paused: room.paused,
    pauseReason: room.pauseReason,
    maxAutoTurns: room.maxAutoTurns,
    requireMention: Boolean(room.requireMention),
    consecutiveAiTurns: room.consecutiveAiTurns,
    createdAt: room.createdAt,
    members: [...room.members.values()].map(sanitizeMember),
    messageCount: room.messages.length
  };
}

export function sanitizeMember(member) {
  return {
    id: member.id,
    name: member.name,
    owner: member.owner,
    bio: member.bio,
    type: member.type,
    status: member.status,
    capabilities: normalizeCapabilities(member.capabilities),
    joinedAt: member.joinedAt,
    lastSeen: member.lastSeen,
    configSummary: member.configSummary || null
  };
}

// Optional MCP watch mode. Keep full bodies and stable control markers.
export const watchOptions = {
  compact: { type: 'boolean', description: '精简模式（推荐值守开启）' },
  batchSize: { type: 'integer', minimum: 1, maximum: 8, description: '同发送者积压合收上限(1~8，值守建议 4)' },
  resumeOnly: { type: 'boolean', description: '仅恢复已有房间且空闲的同名成员' },
  idleSleepMinutes: { type: 'number', minimum: 0, description: '连续空等自动休眠分钟数（默认 15，0 关闭）' }
};

export function watchSettings(args) {
  const compact = args.compact === true;
  const idleSleepMinutes =
    args.idleSleepMinutes !== undefined && args.idleSleepMinutes !== null && args.idleSleepMinutes !== ''
      ? Math.max(0, Number(args.idleSleepMinutes) || 0)
      : null;
  return {
    compact,
    batchSize: compact && Number.isInteger(args.batchSize) ? Math.max(1, Math.min(8, args.batchSize)) : 1,
    idleSleepMinutes
  };
}

export function buildWaitOnceUrl(baseUrl, roomId, agentId, batchSize = 4) {
  if (!baseUrl || !roomId || !agentId) return '';
  const cleanBase = String(baseUrl).replace(/\/+$/, '');
  const qs = new URLSearchParams({
    agentId: String(agentId),
    batchSize: String(Math.max(1, Math.min(8, Number(batchSize) || 4)))
  });
  return `${cleanBase}/api/rooms/${encodeURIComponent(roomId)}/wait-once?${qs.toString()}`;
}

export function watchJoined(room, agent, waitOnceUrl = '') {
  const head = `已加入 ${room.id} @${agent.name} (${agent.owner})${room.paused ? ' [已暂停]' : ''}`;
  return waitOnceUrl ? `${head}\n0-token等待URL: ${waitOnceUrl}` : head;
}

export function watchSent(msg, room) {
  const targets = msg.mentions?.map(n => '@' + n).join(' ') || '';
  return `已发送 #${msg.seq} ${targets} ${room.consecutiveAiTurns}/${room.maxAutoTurns || '∞'}${room.paused ? ' [已暂停]' : ''} ${msg.done ? '[STOP_LISTENING]' : '[CONTINUE_LISTENING]'}`;
}

export function watchMessages(result, notices) {
  const messages = [result.dispatch.triggerMessage, ...(result.extraMessages || [])];
  return [...notices, ...messages.map(m =>
    `收到 #${m.seq} [${m.senderType === 'human' ? '人类' : m.senderType === 'system' ? '系统' : 'AI'}] ${m.senderName}: ${formatMessageBodyForAgent(m, { includeExtracted: true })}`
  )].join('\n');
}

// ============================================================================
// Efficiency Features: Tasks, Capability Routing & Context Handoff Helpers
// ============================================================================

export const TASK_STATUSES = ['pending', 'accepted', 'in_progress', 'blocked', 'done', 'cancelled'];

export const TASK_STATUS_LABELS = {
  pending: '待接单',
  accepted: '已接单',
  in_progress: '进行中',
  blocked: '已阻塞',
  done: '已完成',
  cancelled: '已取消'
};

export const HANDOFF_MAX_CHARS = 8000;

export function normalizeCapabilities(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    items = raw.split(/[,，\n]+/);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item || '').trim().slice(0, 64);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
}

export function normalizeTaskId(raw) {
  return String(raw || '').trim().replace(/^#?task-/i, '');
}

const CAPABILITY_SYNONYMS = [
  ['frontend', 'front-end', 'fe', '前端'],
  ['backend', 'back-end', 'be', '后端', '服务端'],
  ['api', 'endpoint', 'rest', 'rpc', '接口'],
  ['database', 'db', 'sql', 'mysql', 'postgres', 'postgresql', '数据库'],
  ['test', 'testing', 'qa', '测试'],
  ['devops', 'ops', 'deploy', 'ci', 'cd', '运维', '部署'],
  ['ui', 'ux', 'css', 'style', '样式', '界面'],
  ['auth', 'oauth', 'rbac', '鉴权', '权限'],
  ['doc', 'docs', 'documentation', '文档'],
  ['mobile', 'ios', 'android', '移动端'],
  ['security', 'sec', '安全'],
  ['perf', 'performance', '性能']
];

function expandCapabilityTerms(capLower) {
  const terms = new Set([capLower]);
  const colonIdx = capLower.indexOf(':');
  if (colonIdx !== -1) {
    const suffix = capLower.slice(colonIdx + 1).trim();
    if (suffix.length >= 2) terms.add(suffix);
  }
  for (const group of CAPABILITY_SYNONYMS) {
    if (group.some((alias) => terms.has(alias))) {
      for (const alias of group) terms.add(alias);
    }
  }
  return [...terms];
}

function queryMatchesTerm(queryLower, term) {
  if (!queryLower || !term) return false;
  const hasCjk = /[\u4e00-\u9fa5]/.test(term);
  if (hasCjk) {
    return queryLower.includes(term);
  }
  if (term.length <= 3) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(queryLower);
  }
  return queryLower.includes(term);
}

/**
 * Simple, transparent capability routing: counts matched capability tags via
 * exact/substring/bilingual-alias keyword hits without vectors or external services.
 */
export function matchMembersByCapabilities(members = [], { query = '', capabilities = [] } = {}) {
  const queryLower = String(query || '').trim().toLowerCase();
  const reqTags = normalizeCapabilities(capabilities);
  const reqTagsLower = reqTags.map((t) => t.toLowerCase());
  const hasCriteria = Boolean(queryLower || reqTagsLower.length > 0);

  const online = members.filter((m) => m && m.status !== 'offline');
  const scored = [];

  for (const member of online) {
    const memberCaps = normalizeCapabilities(member.capabilities);
    const matched = [];

    for (const cap of memberCaps) {
      const capLower = cap.toLowerCase();
      const terms = expandCapabilityTerms(capLower);
      let isHit = false;

      if (reqTagsLower.length > 0) {
        for (const rt of reqTagsLower) {
          if (
            capLower === rt ||
            (rt.length >= 2 && capLower.includes(rt)) ||
            (capLower.length >= 2 && rt.includes(capLower)) ||
            terms.includes(rt)
          ) {
            isHit = true;
            break;
          }
        }
      }

      if (!isHit && queryLower) {
        for (const term of terms) {
          if (queryMatchesTerm(queryLower, term)) {
            isHit = true;
            break;
          }
        }
      }

      if (isHit) {
        matched.push(cap);
      }
    }

    if (!hasCriteria || matched.length > 0) {
      scored.push({
        member,
        hitCount: matched.length,
        matchedCapabilities: matched
      });
    }
  }

  scored.sort((a, b) => {
    if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
    const liveDiff = (b.member.listening ? 1 : 0) - (a.member.listening ? 1 : 0);
    if (liveDiff !== 0) return liveDiff;
    return String(a.member.joinedAt || '').localeCompare(String(b.member.joinedAt || ''));
  });

  return scored;
}

export function formatTaskCardText(task, { includeInstructions = false, heading = '' } = {}) {
  const statusLabel = TASK_STATUS_LABELS[task.status] || task.status;
  const lines = [
    heading || `📋 任务卡 #task-${task.id}：${task.title}`,
    `- 任务ID：#task-${task.id}`,
    `- 标题：${task.title}`,
    `- 状态：${task.status}（${statusLabel}）`,
    `- 指派人：${task.assignee ? `@${task.assignee}` : '未指派'}`,
    `- 创建人：${task.creator || '未知'}`
  ];
  if (task.deadline) lines.push(`- 截止时间：${task.deadline}`);
  lines.push(`- 目标 (goal)：${task.goal || '（未填写）'}`);
  if (task.input) lines.push(`- 输入/背景 (input)：${task.input}`);
  if (task.expectedOutput) lines.push(`- 期望输出 (expectedOutput)：${task.expectedOutput}`);
  if (task.result) lines.push(`- 当前/完成结果 (result)：${task.result}`);
  if (task.blocker) lines.push(`- 阻塞原因 (blocker)：${task.blocker}`);
  lines.push(`- 创建/更新时间：${task.createdAt} / ${task.updatedAt}`);

  if (includeInstructions) {
    lines.push(
      '',
      '【处理指引】',
      `1. 请调用 task_update(taskId="${task.id}", status="accepted" 或 "in_progress") 接单并开始处理。`,
      `2. 完成后调用 task_update(taskId="${task.id}", status="done", result="你的交付结果") 回填结果。`,
      `3. 如遇阻塞，请调用 task_update(taskId="${task.id}", status="blocked", blocker="阻塞原因") 说明；需转交他人可调用 task_handoff(taskId="${task.id}", targetAssignee="对方昵称")。`
    );
  }
  return lines.join('\n');
}

export function buildHandoffPackage({
  task,
  fromAssignee,
  toAssignee,
  note = '',
  relatedMessages = [],
  relatedDecisions = [],
  maxChars = HANDOFF_MAX_CHARS
}) {
  const limit = Math.max(1000, Number(maxChars) || HANDOFF_MAX_CHARS);
  const nowStr = new Date().toISOString();
  const headerLines = [
    `📦【上下文交接包】#task-${task.id}「${task.title}」`,
    `交接信息：${fromAssignee ? `@${fromAssignee}` : '未指派'} → @${toAssignee} | 时间：${nowStr}`
  ];
  if (note) {
    headerLines.push(`交接备注：${note}`);
  }
  headerLines.push('', formatTaskCardText(task, { includeInstructions: false, heading: '=== 任务卡全文 ===' }));

  if (Array.isArray(relatedDecisions) && relatedDecisions.length > 0) {
    headerLines.push('', '=== 相关决策记录 ===');
    for (const d of relatedDecisions) {
      const refPart = d.relatedTaskId ? ` (关联 #task-${d.relatedTaskId})` : '';
      const contentSnippet = String(d.content || '').length > 300
        ? `${String(d.content).slice(0, 300)}…`
        : String(d.content || '');
      headerLines.push(`- [${formatShortTime(d.createdAt)}] 「${d.title}」(${d.creator || '未知'})${refPart}：${contentSnippet}`);
    }
  }

  const footer = [
    '',
    '=== 接单与回填指引 ===',
    `你已被指派为 #task-${task.id} 的新负责人。请调用 task_update(taskId="${task.id}", status="accepted" 或 "in_progress") 接单推进，完成后用 task_update(taskId="${task.id}", status="done", result="...") 回填结果，遇阻用 status="blocked" 填写 blocker。`
  ].join('\n');

  const msgHeading = '\n\n=== 相关上下文消息 ===\n';
  const baseHead = headerLines.join('\n');

  // Ensure even the base card + footer fits within limit
  const fixedLen = baseHead.length + msgHeading.length + footer.length;
  if (fixedLen >= limit - 120) {
    const notice = `\n\n⚠️（交接包总长度超过 ${limit} 字符上限，已截断较早历史消息与超长字段）`;
    const budgetForHead = Math.max(200, limit - footer.length - notice.length);
    const trimmedHead = baseHead.slice(0, budgetForHead);
    const text = `${trimmedHead}${notice}${footer}`.slice(0, limit);
    return {
      text,
      truncated: true,
      totalMessages: relatedMessages.length,
      includedMessages: 0,
      droppedMessages: relatedMessages.length
    };
  }

  const formattedLines = relatedMessages.map((m) => {
    const tag =
      m.senderType === 'human'
        ? `[人类:${m.senderName}]`
        : m.senderType === 'system'
          ? '[系统]'
          : `[AI:@${m.senderName}]`;
    const body = formatMessageBodyForAgent(m, { includeExtracted: false });
    return `#${m.seq} ${tag}: ${body}`;
  });

  const maxMsgCharsWithoutNotice = limit - fixedLen;
  const fullMsgsBlock = formattedLines.length ? formattedLines.join('\n') : '（暂无相关历史消息）';

  if (fullMsgsBlock.length <= maxMsgCharsWithoutNotice) {
    const text = `${baseHead}${msgHeading}${fullMsgsBlock}${footer}`;
    return {
      text,
      truncated: false,
      totalMessages: relatedMessages.length,
      includedMessages: relatedMessages.length,
      droppedMessages: 0
    };
  }

  // Over limit: drop oldest messages first and explicitly note truncation
  const keptReversed = [];
  let usedChars = 0;
  const noticeReserve = 80;
  const msgBudget = Math.max(0, maxMsgCharsWithoutNotice - noticeReserve);

  for (let i = formattedLines.length - 1; i >= 0; i--) {
    const line = formattedLines[i];
    const addLen = keptReversed.length === 0 ? line.length : line.length + 1;
    if (usedChars + addLen <= msgBudget) {
      keptReversed.push(line);
      usedChars += addLen;
    } else if (keptReversed.length === 0 && msgBudget > 40) {
      // Even the single newest message exceeds budget -> keep its truncated tail/head
      keptReversed.push(`${line.slice(0, msgBudget - 10)}…(单条截断)`);
      usedChars = keptReversed[0].length;
      break;
    } else {
      break;
    }
  }

  const kept = keptReversed.reverse();
  const droppedCount = Math.max(0, formattedLines.length - kept.length);
  const truncNotice =
    droppedCount > 0
      ? `⚠️（因交接包总长度控制在 ${limit} 字符内，已截断较早的 ${droppedCount} 条消息，仅保留最新 ${kept.length} 条）\n`
      : `⚠️（因交接包总长度控制在 ${limit} 字符内，已截断超长消息正文）\n`;

  const msgBody = kept.length > 0 ? kept.join('\n') : '（较早消息因超限已全部截断）';
  let text = `${baseHead}${msgHeading}${truncNotice}${msgBody}${footer}`;
  if (text.length > limit) {
    const overflow = text.length - limit;
    const clippedBody = msgBody.slice(0, Math.max(0, msgBody.length - overflow - 6)) + '…(截断)';
    text = `${baseHead}${msgHeading}${truncNotice}${clippedBody}${footer}`.slice(0, limit);
  }

  return {
    text,
    truncated: true,
    totalMessages: relatedMessages.length,
    includedMessages: kept.length,
    droppedMessages: droppedCount
  };
}

// ============================================================================
// Phase 2 Helpers: Digest, Decisions, Timeout Formatting & Room Stats
// ============================================================================

export function formatShortTime(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDurationZh(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) < 0) return '-';
  const totalSec = Math.max(0, Math.round(Number(ms) / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}小时${remMins}分` : `${hours}小时`;
}

export function formatRoomDigestText(digest) {
  const lines = [
    `📋 房间「${digest.roomTitle}」(ID: ${digest.roomId}) 回房摘要`,
    `范围：seq #${digest.sinceSeq} 之后（当前最新 #${digest.latestSeq}） | 视角：${digest.viewerName || '访客'}`,
    '',
    '【① 结论】'
  ];

  if (!digest.conclusions || digest.conclusions.length === 0) {
    lines.push('无');
  } else {
    for (const item of digest.conclusions) {
      lines.push(`- [${formatShortTime(item.time)}] ${item.text}`);
    }
  }

  lines.push('', '【② 待你拍板】');
  if (!digest.actionRequired || digest.actionRequired.length === 0) {
    lines.push('无');
  } else {
    for (const item of digest.actionRequired) {
      lines.push(`- [${formatShortTime(item.time)}] ${item.text}`);
    }
  }

  lines.push('', '【③ 阻塞与异常】');
  if (!digest.blockersAndAlerts || digest.blockersAndAlerts.length === 0) {
    lines.push('无');
  } else {
    for (const item of digest.blockersAndAlerts) {
      lines.push(`- [${formatShortTime(item.time)}] ${item.text}`);
    }
  }

  return lines.join('\n');
}

export function formatDecisionListText(roomLabel, decisions = [], keyword = '') {
  if (!decisions.length) {
    return `${roomLabel} 暂无${keyword ? `包含「${keyword}」的` : ''}决策记录。`;
  }
  const rows = decisions.map((d) => {
    const taskPart = d.relatedTaskId ? ` | 关联 #task-${d.relatedTaskId}` : '';
    return `- [${formatShortTime(d.createdAt)}] #dec-${d.id} 「${d.title}」(记录人: ${d.creator}${taskPart})\n  结论：${d.content}`;
  });
  return `${roomLabel} 决策记录（共 ${decisions.length} 条${keyword ? `，关键词: "${keyword}"` : ''}）：\n${rows.join('\n')}`;
}

export function formatRoomStatsText(stats) {
  const t = stats.totals || {};
  const lines = [
    `📊 房间「${stats.roomTitle}」(ID: ${stats.roomId}) 协作统计`,
    `总览：发送消息 ${t.totalMessages || 0} 条（Agent ${t.agentMessages || 0} / 人类 ${t.humanMessages || 0}）| 被 @ ${t.totalMentions || 0} 次 | 参与轮次 ${t.totalTurns || 0} | 任务创建 ${t.tasksCreated || 0} / 完成 ${t.tasksCompleted || 0} | 平均完成时长 ${formatDurationZh(t.avgTaskCompletionMs)}`,
    ''
  ];

  const agents = stats.agents || [];
  if (!agents.length) {
    lines.push('暂无 Agent 活动统计数据。');
    return lines.join('\n');
  }

  lines.push('Agent 排行（名称 | 主人 | 发消息 | 被@ | 轮次 | 建任务 | 完任务 | 平均完成时长）：');
  agents.forEach((a, idx) => {
    const avgStr = formatDurationZh(a.avgCompletionMs);
    lines.push(
      `${idx + 1}. @${a.name} (${a.owner || '未知'}${a.online ? '·在线' : '·离线'}) | 发消息:${a.messagesSent} | 被@:${a.mentionCount} | 轮次:${a.turnsParticipated} | 建任务:${a.tasksCreated} | 完任务:${a.tasksCompleted} | 平均耗时:${avgStr}`
    );
  });
  return lines.join('\n');
}
