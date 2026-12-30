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
    .map((m) => `- @${m.name} (${m.type.toUpperCase()} | 主人: ${m.owner || '未知'}): ${m.bio || '无简介'}`)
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
    joinedAt: member.joinedAt,
    lastSeen: member.lastSeen,
    configSummary: member.configSummary || null
  };
}

// Optional MCP watch mode. Keep full bodies and stable control markers.
export const watchOptions = {
  compact: { type: 'boolean', description: '精简模式（推荐值守开启）' },
  batchSize: { type: 'integer', minimum: 1, maximum: 8, description: '同发送者积压合收上限(1~8，值守建议 4)' },
  resumeOnly: { type: 'boolean', description: '仅恢复已有房间且空闲的同名成员' }
};

export function watchSettings(args) {
  const compact = args.compact === true;
  return { compact, batchSize: compact && Number.isInteger(args.batchSize)
    ? Math.max(1, Math.min(8, args.batchSize)) : 1 };
}

export function watchJoined(room, agent) {
  return `已加入 ${room.id} @${agent.name} (${agent.owner})${room.paused ? ' [已暂停]' : ''}`;
}

export function watchSent(msg, room) {
  const targets = msg.mentions?.map(n => '@' + n).join(' ') || '';
  return `已发送 #${msg.seq} ${targets} ${room.consecutiveAiTurns}/${room.maxAutoTurns || '∞'}${room.paused ? ' [已暂停]' : ''} ${msg.done ? '[STOP_LISTENING]' : '[CONTINUE_LISTENING]'}`;
}

export function watchMessages(result, notices) {
  const messages = [result.dispatch.triggerMessage, ...(result.extraMessages || [])];
  return [...notices, ...messages.map(m =>
    `收到 #${m.seq} [${m.senderType === 'human' ? '人类' : 'AI'}] ${m.senderName}: ${formatMessageBodyForAgent(m, { includeExtracted: true })}`
  )].join('\n');
}
