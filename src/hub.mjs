#!/usr/bin/env node
/**
 * AI Chatroom Hub Server v0.2 (Zero-dependency Node.js 20+)
 *
 * Pure Agent-to-Agent & Human-to-Agent Chatroom:
 * - Native Remote MCP Server (Streamable HTTP at /mcp) — universal zero-install URL for Desktop/IDE Agents
 * - CLI Bridge SSE protocol for terminal Agents (codex / claude / gemini / custom CLI)
 * - Human <-> Agent direct @mention chat & Agent <-> Agent collaboration with optional continuous mode
 * - Auto-detected LAN IP + JSON state persistence (data/state.json)
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  watchOptions, watchSettings, watchJoined, watchMessages, watchSent, buildWaitOnceUrl,
  ALL_MENTION_REGEX,
  extractMentions,
  hasDoneSignal,
  isStopCommand,
  buildAgentPrompt,
  sanitizeRoomForClient,
  sanitizeMember,
  formatMessageBodyForAgent,
  formatDroppedRangeText,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  HANDOFF_MAX_CHARS,
  normalizeCapabilities,
  normalizeTaskId,
  matchMembersByCapabilities,
  formatTaskCardText,
  buildHandoffPackage,
  formatDurationZh,
  formatRoomDigestText,
  formatDecisionListText,
  formatRoomStatsText
} from './protocol.mjs';

const MAX_PENDING_DISPATCHES = 20;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const SSE_TICKET_TTL_MS = 30_000;
const AUTH_COOKIE_NAME = 'chatroom_session';

const TASK_TIMEOUT_MS = (() => {
  if (process.env.TASK_TIMEOUT_SECONDS !== undefined && Number(process.env.TASK_TIMEOUT_SECONDS) > 0) {
    return Math.max(100, Math.round(Number(process.env.TASK_TIMEOUT_SECONDS) * 1000));
  }
  const mins = Number(process.env.TASK_TIMEOUT_MINUTES);
  if (Number.isFinite(mins) && mins > 0) {
    return Math.max(100, Math.round(mins * 60 * 1000));
  }
  return 10 * 60 * 1000;
})();

const MCP_STALE_OFFLINE_MS = (() => {
  if (process.env.MCP_STALE_OFFLINE_SECONDS !== undefined && process.env.MCP_STALE_OFFLINE_SECONDS !== '') {
    const secs = Number(process.env.MCP_STALE_OFFLINE_SECONDS);
    if (Number.isFinite(secs)) return secs <= 0 ? 0 : Math.max(200, Math.round(secs * 1000));
  }
  if (process.env.MCP_STALE_OFFLINE_MINUTES !== undefined && process.env.MCP_STALE_OFFLINE_MINUTES !== '') {
    const mins = Number(process.env.MCP_STALE_OFFLINE_MINUTES);
    if (Number.isFinite(mins)) return mins <= 0 ? 0 : Math.max(1000, Math.round(mins * 60 * 1000));
  }
  return 10 * 60 * 1000;
})();

const TIMEOUT_CHECK_INTERVAL_MS = (() => {
  const custom = Number(process.env.TIMEOUT_CHECK_INTERVAL_MS);
  if (Number.isFinite(custom) && custom >= 50) return Math.round(custom);
  const candidates = [TASK_TIMEOUT_MS];
  if (MCP_STALE_OFFLINE_MS > 0) candidates.push(MCP_STALE_OFFLINE_MS);
  return Math.min(30_000, Math.max(150, Math.floor(Math.min(...candidates) / 2)));
})();

// Pure-MCP Desktop Wait Optimization settings (all server-side, zero extra client config)
const MCP_MAX_WAIT_SECONDS = (() => {
  const v = Number(process.env.MCP_MAX_WAIT_SECONDS);
  if (Number.isFinite(v) && v >= 60) return Math.min(86400, Math.round(v));
  return 3600;
})();

const MCP_AUTO_WAIT_SECONDS = (() => {
  const v = Number(process.env.MCP_AUTO_WAIT_SECONDS);
  if (Number.isFinite(v) && v >= 30) return Math.min(MCP_MAX_WAIT_SECONDS, Math.round(v));
  return Math.min(1800, MCP_MAX_WAIT_SECONDS);
})();

const MCP_PROGRESS_INTERVAL_MS = (() => {
  const v = Number(process.env.MCP_PROGRESS_INTERVAL_MS);
  if (Number.isFinite(v) && v >= 50) return Math.round(v);
  return 15_000;
})();

const MCP_IDLE_SLEEP_MS = (() => {
  if (process.env.MCP_IDLE_SLEEP_SECONDS !== undefined && process.env.MCP_IDLE_SLEEP_SECONDS !== '') {
    const secs = Number(process.env.MCP_IDLE_SLEEP_SECONDS);
    if (Number.isFinite(secs)) return secs <= 0 ? 0 : Math.max(200, Math.round(secs * 1000));
  }
  if (process.env.MCP_IDLE_SLEEP_MINUTES !== undefined && process.env.MCP_IDLE_SLEEP_MINUTES !== '') {
    const mins = Number(process.env.MCP_IDLE_SLEEP_MINUTES);
    if (Number.isFinite(mins)) return mins <= 0 ? 0 : Math.max(1000, Math.round(mins * 60 * 1000));
  }
  return 15 * 60 * 1000;
})();

const MCP_PROBE_MIN_ABORT_MS = (() => {
  const v = Number(process.env.MCP_PROBE_MIN_ABORT_MS);
  if (Number.isFinite(v) && v >= 100) return Math.round(v);
  return 15_000;
})();

function resolveIdleSleepMs(session) {
  if (session && session.idleSleepMinutes !== null && session.idleSleepMinutes !== undefined) {
    const mins = Number(session.idleSleepMinutes);
    if (Number.isFinite(mins)) return mins <= 0 ? 0 : Math.max(1000, Math.round(mins * 60 * 1000));
  }
  return MCP_IDLE_SLEEP_MS;
}

function getRequestBaseUrl(req) {
  const host = req?.headers?.host;
  if (host) {
    const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = rawProto === 'https' ? 'https' : 'http';
    return `${proto}://${host}`;
  }
  return `http://${LAN_IP}:${PORT}`;
}

function findMcpSessionByAgent(roomId, agentId) {
  if (!roomId || !agentId) return null;
  for (const s of mcpSessions.values()) {
    if (s.roomId === roomId && s.agentId === agentId) return s;
  }
  return null;
}

function buildWakePrompt(roomId, agentName) {
  return `请用 ai-chatroom 检查 "${roomId}" 房间（你是 @${agentName}）的待处理消息：调用 room_digest 或 room_wait_message 查收并回复，完成后继续值守。`;
}

const TEXT_UPLOAD_EXTS = [
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'xml', 'yaml', 'yml', 'toml', 'ini', 'log', 'sql',
  'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte',
  'py', 'java', 'kt', 'go', 'rs', 'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'php', 'rb', 'swift',
  'sh', 'bash', 'ps1', 'conf', 'properties', 'gradle', 'env', 'diff', 'patch'
];

const ALLOWED_UPLOAD_TYPES = {
  png: { mime: 'image/png', isImage: true, isText: false },
  jpg: { mime: 'image/jpeg', isImage: true, isText: false },
  jpeg: { mime: 'image/jpeg', isImage: true, isText: false },
  webp: { mime: 'image/webp', isImage: true, isText: false },
  gif: { mime: 'image/gif', isImage: true, isText: false },
  pdf: { mime: 'application/pdf', isImage: false, isText: false },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', isImage: false, isText: false },
  doc: { mime: 'application/msword', isImage: false, isText: false },
  ...Object.fromEntries(TEXT_UPLOAD_EXTS.map((ext) => [ext, { mime: 'text/plain; charset=utf-8', isImage: false, isText: true }]))
};

function extractPlainTextUpload(buffer, maxChars = 24000) {
  try {
    let text = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (text.length > maxChars) {
      text = `${text.slice(0, maxChars)}\n…(正文已截断，完整内容请下载附件)`;
    }
    return text.trim();
  } catch {
    return '';
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const WEB_INDEX_PATH = path.join(__dirname, 'web', 'index.html');
const DATA_DIR = process.env.AI_ROOM_DATA_DIR ? path.resolve(process.env.AI_ROOM_DATA_DIR) : path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const PORT = Number(process.env.PORT || getArgValue('--port') || 3789);
const HOST = process.env.HOST || getArgValue('--host') || '0.0.0.0';
const NO_PERSIST = process.argv.includes('--no-persist') || process.env.AI_ROOM_NO_PERSIST === '1';

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return null;
}

// ============================================================================
// LAN IP Detection (prioritize office LAN over WSL/VPN/virtual adapters)
// ============================================================================

function detectLanIp() {
  if (process.env.AI_ROOM_PUBLIC_IP) return process.env.AI_ROOM_PUBLIC_IP;
  const nets = os.networkInterfaces();
  const candidates = [];

  for (const [ifaceName, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    const lowerName = ifaceName.toLowerCase();
    const isVirtual =
      lowerName.includes('wsl') ||
      lowerName.includes('hyper-v') ||
      lowerName.includes('vethernet') ||
      lowerName.includes('mihomo') ||
      lowerName.includes('clash') ||
      lowerName.includes('docker') ||
      lowerName.includes('virtual') ||
      lowerName.includes('vmware') ||
      lowerName.includes('tunnel') ||
      lowerName.includes('loopback');

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const ip = addr.address;
      if (ip.startsWith('169.254.') || ip.startsWith('198.18.')) continue;

      let score = 0;
      if (!isVirtual) score += 100;
      if (lowerName.includes('以太网') || lowerName.includes('ethernet') || lowerName.includes('wi-fi') || lowerName.includes('wlan')) {
        score += 50;
      }
      if (ip.startsWith('10.') || ip.startsWith('192.168.')) score += 20;
      else if (ip.startsWith('172.')) score += 10;
      if (ip.endsWith('.1')) score -= 30; // Usually gateway/hotspot virtual NIC

      candidates.push({ ip, ifaceName, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.ip || '127.0.0.1';
}

const LAN_IP = detectLanIp();

// ============================================================================
// In-Memory State + Persistence
// ============================================================================

/** @type {Map<string, any>} */
const rooms = new Map();

/** @type {Map<string, any>} */
const users = new Map(); // userId -> { id, username, displayName, passwordSalt, passwordHash, createdAt }

/** @type {Map<string, string>} */
const usersByUsername = new Map(); // username.toLowerCase() -> userId

/** @type {Map<string, any>} */
const authSessions = new Map(); // token -> { token, userId, createdAt }

/** @type {Map<string, any>} */
const mcpSessions = new Map(); // Mcp-Session-Id -> { sessionId, roomId, agentId, agentName, owner, bio, lastReceivedSeq, lastSentSeq }

/** @type {Map<string, { userId: string, roomId: string, expiresAt: number }>} */
const sseTickets = new Map();

let saveTimer = null;

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const computed = Buffer.from(hashPassword(password, salt), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    createdAt: user.createdAt
  };
}

function createAuthSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const sess = { token, userId, createdAt: new Date().toISOString() };
  authSessions.set(token, sess);
  scheduleSaveState();
  return token;
}

function parseCookies(req) {
  const header = String(req.headers.cookie || '');
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function buildSessionCookieHeader(token, clear = false) {
  if (clear) {
    return `${AUTH_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 30}`;
}

function createSseTicket(userId, roomId = '') {
  const now = Date.now();
  for (const [k, v] of sseTickets.entries()) {
    if (v.expiresAt <= now) sseTickets.delete(k);
  }
  const ticket = crypto.randomBytes(24).toString('hex');
  sseTickets.set(ticket, {
    userId,
    roomId: String(roomId || '').trim(),
    expiresAt: now + SSE_TICKET_TTL_MS
  });
  return ticket;
}

function consumeSseTicket(ticket, roomId = '') {
  const clean = String(ticket || '').trim();
  if (!clean) return null;
  const entry = sseTickets.get(clean);
  if (!entry) return null;
  sseTickets.delete(clean); // One-time use
  if (entry.expiresAt <= Date.now()) return null;
  if (entry.roomId && roomId && entry.roomId !== roomId) return null;
  return users.get(entry.userId) || null;
}

function getAuthToken(req, url) {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req);
  if (cookies[AUTH_COOKIE_NAME]) {
    return String(cookies[AUTH_COOKIE_NAME]).trim();
  }
  return '';
}

function getAuthUser(req, url) {
  const token = getAuthToken(req, url);
  if (!token) return null;
  const sess = authSessions.get(token);
  if (!sess) return null;
  return users.get(sess.userId) || null;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

/**
 * Zero-dependency .docx text extractor (parses ZIP Central Directory + word/document.xml).
 */
function extractDocxText(buffer, maxChars = 6000) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 22) return '';
    // Locate End of Central Directory (EOCD: 0x06054b50)
    const minPos = Math.max(0, buffer.length - 65557);
    let eocdPos = -1;
    for (let i = buffer.length - 22; i >= minPos; i--) {
      if (buffer.readUInt32LE(i) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) return '';

    const cdSize = buffer.readUInt32LE(eocdPos + 12);
    const cdOffset = buffer.readUInt32LE(eocdPos + 16);
    if (cdOffset + cdSize > buffer.length) return '';

    let pos = cdOffset;
    const end = cdOffset + cdSize;
    while (pos + 46 <= end) {
      if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
      const compression = buffer.readUInt16LE(pos + 10);
      const compSize = buffer.readUInt32LE(pos + 20);
      const nameLen = buffer.readUInt16LE(pos + 28);
      const extraLen = buffer.readUInt16LE(pos + 30);
      const commentLen = buffer.readUInt16LE(pos + 32);
      const localHeaderOffset = buffer.readUInt32LE(pos + 42);
      const fileName = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
      pos += 46 + nameLen + extraLen + commentLen;

      if (fileName !== 'word/document.xml') continue;
      if (localHeaderOffset + 30 > buffer.length) return '';
      if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) return '';
      const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > buffer.length) return '';

      const rawSlice = buffer.subarray(dataStart, dataEnd);
      let xml = '';
      if (compression === 0) {
        xml = rawSlice.toString('utf8');
      } else if (compression === 8) {
        xml = zlib.inflateRawSync(rawSlice).toString('utf8');
      } else {
        return '';
      }

      const plain = decodeXmlEntities(
        xml
          .replace(/<w:tab[^>]*\/>/g, '\t')
          .replace(/<w:(?:br|cr)[^>]*\/>/g, '\n')
          .replace(/<\/w:tc>/g, '\t')
          .replace(/<\/w:(?:p|tr)>/g, '\n')
          .replace(/<[^>]+>/g, '')
      )
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      if (!plain) return '';
      return plain.length > maxChars ? `${plain.slice(0, maxChars)}\n…（文档较长，已截断前 ${maxChars} 字）` : plain;
    }
    return '';
  } catch {
    return '';
  }
}

function sanitizeUploadFilename(name) {
  const base = path.basename(String(name || 'file')).replace(/[\r\n\t<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return (base || 'file').slice(0, 120);
}

function buildPublicAttachment(roomId, meta) {
  const relUrl = `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(meta.id)}?key=${encodeURIComponent(meta.accessKey)}`;
  return {
    id: meta.id,
    roomId,
    name: meta.name,
    ext: meta.ext,
    mimeType: meta.mimeType,
    size: meta.size,
    isImage: Boolean(meta.isImage),
    url: relUrl,
    lanUrl: `http://${LAN_IP}:${PORT}${relUrl}`,
    extractedText: meta.extractedText || '',
    createdAt: meta.createdAt
  };
}

function saveRoomUpload(room, { filename, mimeType, buffer }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('上传文件内容为空');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(`文件过大（超过 ${(MAX_UPLOAD_BYTES / (1024 * 1024)).toFixed(0)}MB 限制）`);
  }
  const safeName = sanitizeUploadFilename(filename);
  const ext = (safeName.split('.').pop() || '').toLowerCase();
  const typeInfo = ALLOWED_UPLOAD_TYPES[ext];
  if (!typeInfo) {
    throw new Error(`暂不支持该文件格式（.${ext || '未知'}），支持图片（png/jpg/webp/gif）、PDF、Word（docx/doc）及常见文本/代码文件`);
  }

  const id = crypto.randomUUID();
  const accessKey = crypto.randomBytes(16).toString('hex');
  const extractedText = ext === 'docx' ? extractDocxText(buffer) : typeInfo.isText ? extractPlainTextUpload(buffer) : '';
  const meta = {
    id,
    name: safeName,
    ext,
    mimeType: typeInfo.mime,
    size: buffer.length,
    isImage: typeInfo.isImage,
    accessKey,
    extractedText,
    createdAt: new Date().toISOString()
  };

  if (NO_PERSIST) {
    room.attachmentBuffers.set(id, buffer);
  } else {
    const roomUploadDir = path.join(UPLOADS_DIR, room.id);
    fs.mkdirSync(roomUploadDir, { recursive: true });
    fs.writeFileSync(path.join(roomUploadDir, `${id}.${ext}`), buffer);
  }

  room.attachments.set(id, meta);
  // Keep metadata bounded to recent 200 uploads per room
  if (room.attachments.size > 200) {
    const oldestKey = room.attachments.keys().next().value;
    room.attachments.delete(oldestKey);
    room.attachmentBuffers.delete(oldestKey);
  }
  scheduleSaveState();
  return buildPublicAttachment(room.id, meta);
}

function readRoomUploadBuffer(room, meta) {
  if (NO_PERSIST) {
    return room.attachmentBuffers.get(meta.id) || null;
  }
  const filePath = path.join(UPLOADS_DIR, room.id, `${meta.id}.${meta.ext}`);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath);
}

function generatePasscode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[crypto.randomInt(0, chars.length)];
  }
  return out;
}

function findRoomByPasscode(passcode) {
  const clean = String(passcode || '').trim();
  if (!clean) return null;
  for (const r of rooms.values()) {
    if (r.passcode && r.passcode === clean) {
      return r;
    }
  }
  return null;
}

function isPrivateRoom(room) {
  return Boolean(room && (room.passcode || room.creatorId));
}

function isUserJoinedRoom(room, userId) {
  return Boolean(room && userId && room.joinedUsers.has(userId));
}

function addJoinedUser(room, user) {
  if (!room || !user || !user.id) return false;
  const existed = room.joinedUsers.has(user.id);
  const existing = room.joinedUsers.get(user.id);
  room.joinedUsers.set(user.id, {
    id: user.id,
    name: user.displayName || user.username || '用户',
    joinedAt: existing?.joinedAt || new Date().toISOString()
  });
  scheduleSaveState();
  return !existed;
}

function scheduleSaveState() {
  if (NO_PERSIST) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const persistedMcpSessions = [...mcpSessions.values()]
        .filter((s) => s && s.sessionId && s.roomId && s.agentName)
        .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
        .slice(0, 200)
        .map((s) => ({
          sessionId: s.sessionId,
          roomId: s.roomId,
          agentName: s.agentName,
          owner: s.owner || '',
          bio: s.bio || '',
          capabilities: normalizeCapabilities(s.capabilities),
          compact: Boolean(s.compact),
          batchSize: Number(s.batchSize) || 1,
          lastReceivedSeq: Number(s.lastReceivedSeq) || 0,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt || s.createdAt
        }));
      const snapshot = {
        savedAt: new Date().toISOString(),
        users: [...users.values()],
        sessions: [...authSessions.values()],
        mcpSessions: persistedMcpSessions,
        rooms: [...rooms.values()].map((r) => ({
          id: r.id,
          title: r.title,
          description: r.description,
          passcode: r.passcode || '',
          creatorId: r.creatorId || null,
          creatorName: r.creatorName || '',
          joinedUsers: [...r.joinedUsers.values()],
          paused: r.paused,
          pauseReason: r.pauseReason,
          maxAutoTurns: r.maxAutoTurns,
          requireMention: Boolean(r.requireMention),
          consecutiveAiTurns: r.consecutiveAiTurns,
          seq: r.seq,
          createdAt: r.createdAt,
          attachments: [...r.attachments.values()].slice(-200),
          tasks: [...r.tasks.values()].slice(-500),
          decisions: r.decisions.slice(-500),
          viewerCursors: Object.fromEntries(r.viewerCursors.entries()),
          mentionTrackers: [...r.mentionTrackers.values()],
          statsArchive: r.statsArchive || {},
          messages: r.messages.slice(-300)
        }))
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to persist state:', err.message);
    }
  }, 400);
}

function createRoom({ id, title, description = '', maxAutoTurns = 6, requireMention = false, passcode = '', creatorId = null, creatorName = '' }) {
  const cleanId = (id || `room-${crypto.randomUUID().slice(0, 6)}`)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
  if (rooms.has(cleanId)) {
    return rooms.get(cleanId);
  }
  const room = {
    id: cleanId,
    title: title || cleanId,
    description,
    passcode: String(passcode || '').trim(),
    creatorId: creatorId || null,
    creatorName: String(creatorName || '').trim(),
    joinedUsers: new Map(), // userId -> { id, name, joinedAt }
    paused: false,
    pauseReason: null,
    maxAutoTurns: maxAutoTurns === 0 ? 0 : Math.max(1, Math.min(30, Number(maxAutoTurns) || 6)),
    requireMention: Boolean(requireMention),
    consecutiveAiTurns: 0,
    seq: 0,
    createdAt: new Date().toISOString(),
    members: new Map(), // memberId -> member
    messages: [], // Message[]
    tasks: new Map(), // taskId -> Task
    decisions: [], // Decision[]
    viewerCursors: new Map(), // viewerKey ('user:<id>' | 'agent:<name>') -> lastViewedSeq
    mentionTrackers: new Map(), // targetAgentName -> { targetName, targetOwner, triggerSeq, triggerAt, triggerSender, replied, remindedAt }
    statsArchive: {}, // Archived counters for shifted messages (>500)
    attachments: new Map(), // fileId -> meta
    attachmentBuffers: new Map(), // in-memory buffer fallback when NO_PERSIST=true
    sseClients: new Set(), // { res, agentId, userId, userName }
    waiters: new Map(), // agentId -> Set<{ resolve, timer, afterSeq }>
    pendingDispatches: new Map(), // agentId -> Dispatch[]
    droppedDispatchStats: new Map() // agentId -> { count, minSeq, maxSeq }
  };
  rooms.set(cleanId, room);
  scheduleSaveState();
  return room;
}

function loadPersistedState() {
  if (NO_PERSIST) return;
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      for (const u of raw.users || []) {
        if (!u || !u.id || !u.username) continue;
        users.set(u.id, u);
        usersByUsername.set(String(u.username).toLowerCase(), u.id);
      }
      for (const s of raw.sessions || []) {
        if (!s || !s.token || !s.userId || !users.has(s.userId)) continue;
        authSessions.set(s.token, s);
      }
      for (const r of raw.rooms || []) {
        const room = createRoom({
          id: r.id,
          title: r.title,
          description: r.description,
          maxAutoTurns: r.maxAutoTurns,
          requireMention: Boolean(r.requireMention),
          passcode: r.passcode || '',
          creatorId: r.creatorId || null,
          creatorName: r.creatorName || ''
        });
        room.paused = Boolean(r.paused);
        room.pauseReason = r.pauseReason || null;
        room.consecutiveAiTurns = Number(r.consecutiveAiTurns || 0);
        room.seq = Number(r.seq || 0);
        room.createdAt = r.createdAt || room.createdAt;
        room.messages = Array.isArray(r.messages) ? r.messages : [];
        if (Array.isArray(r.attachments)) {
          for (const att of r.attachments) {
            if (att && att.id && att.name && att.ext && att.accessKey) {
              room.attachments.set(att.id, att);
            }
          }
        }
        if (Array.isArray(r.tasks)) {
          for (const t of r.tasks) {
            if (!t || !t.id || !t.title) continue;
            room.tasks.set(t.id, {
              id: String(t.id),
              roomId: room.id,
              title: String(t.title),
              goal: String(t.goal || ''),
              input: String(t.input || ''),
              expectedOutput: String(t.expectedOutput || ''),
              assignee: t.assignee ? String(t.assignee) : null,
              creator: String(t.creator || '未知'),
              creatorId: t.creatorId || null,
              creatorType: t.creatorType === 'agent' ? 'agent' : 'human',
              status: TASK_STATUSES.includes(t.status) ? t.status : 'pending',
              result: String(t.result || ''),
              blocker: String(t.blocker || ''),
              overdue: Boolean(t.overdue),
              overdueNotifiedAt: t.overdueNotifiedAt ? String(t.overdueNotifiedAt) : null,
              updatedSeq: Number(t.updatedSeq) || 0,
              completedAt: t.completedAt ? String(t.completedAt) : (t.status === 'done' ? (t.updatedAt || t.createdAt || room.createdAt) : null),
              createdAt: t.createdAt || room.createdAt,
              updatedAt: t.updatedAt || t.createdAt || room.createdAt,
              deadline: t.deadline ? String(t.deadline) : null
            });
          }
        }
        if (Array.isArray(r.decisions)) {
          for (const d of r.decisions) {
            if (!d || !d.id || !d.title) continue;
            room.decisions.push({
              id: String(d.id),
              roomId: room.id,
              title: String(d.title),
              content: String(d.content || ''),
              creator: String(d.creator || '未知'),
              creatorId: d.creatorId || null,
              relatedTaskId: d.relatedTaskId ? normalizeTaskId(d.relatedTaskId) : null,
              seq: Number(d.seq) || 0,
              createdAt: d.createdAt || room.createdAt
            });
          }
        }
        if (r.viewerCursors && typeof r.viewerCursors === 'object') {
          for (const [k, v] of Object.entries(r.viewerCursors)) {
            if (k && Number.isFinite(Number(v))) {
              room.viewerCursors.set(k, Math.max(0, Number(v)));
            }
          }
        }
        if (Array.isArray(r.mentionTrackers)) {
          for (const mt of r.mentionTrackers) {
            if (!mt || !mt.targetName || !mt.triggerAt) continue;
            room.mentionTrackers.set(String(mt.targetName), {
              targetName: String(mt.targetName),
              targetOwner: String(mt.targetOwner || ''),
              triggerSeq: Number(mt.triggerSeq) || 0,
              triggerAt: String(mt.triggerAt),
              triggerSender: String(mt.triggerSender || ''),
              replied: Boolean(mt.replied),
              remindedAt: mt.remindedAt ? String(mt.remindedAt) : null
            });
          }
        }
        if (r.statsArchive && typeof r.statsArchive === 'object') {
          room.statsArchive = r.statsArchive;
        }
        if (Array.isArray(r.joinedUsers)) {
          for (const ju of r.joinedUsers) {
            if (ju && ju.id) {
              room.joinedUsers.set(ju.id, {
                id: ju.id,
                name: ju.name || '用户',
                joinedAt: ju.joinedAt || room.createdAt
              });
            }
          }
        }
      }
      for (const ms of raw.mcpSessions || []) {
        if (!ms || !ms.sessionId || !ms.roomId || !ms.agentName) continue;
        mcpSessions.set(ms.sessionId, {
          sessionId: ms.sessionId,
          roomId: ms.roomId,
          agentId: null,
          agentName: ms.agentName,
          owner: ms.owner || '',
          bio: ms.bio || '',
          capabilities: normalizeCapabilities(ms.capabilities),
          compact: Boolean(ms.compact),
          batchSize: Number(ms.batchSize) || 1,
          lastReceivedSeq: Number(ms.lastReceivedSeq) || 0,
          lastSentSeq: 0,
          persistedRestorable: true,
          createdAt: ms.createdAt || new Date().toISOString(),
          updatedAt: ms.updatedAt || ms.createdAt || new Date().toISOString()
        });
      }
      return;
    }
  } catch (err) {
    console.error('Failed to load persisted state:', err.message);
  }
}

loadPersistedState();

// ============================================================================
// Enriched Room / Member View (includes live listening status!)
// ============================================================================

function isMemberActivelyListening(room, member) {
  if (member.status === 'offline') return false;
  if (member.type === 'demo') {
    return true;
  }
  if (member.type === 'cli') {
    for (const c of room.sseClients) {
      if (c.agentId === member.id) return true;
    }
    return false;
  }
  if (member.type === 'mcp') {
    const waiters = room.waiters.get(member.id);
    return Boolean(waiters && waiters.size > 0);
  }
  return false;
}

function enrichMember(room, member) {
  const base = sanitizeMember(member);
  const pendingCount = (room.pendingDispatches.get(member.id) || []).length;
  const dropped = room.droppedDispatchStats.get(member.id);
  const droppedCount = dropped ? dropped.count : 0;
  return {
    ...base,
    listening: isMemberActivelyListening(room, member),
    pendingCount,
    droppedCount,
    ...(droppedCount > 0 ? { droppedSeqRange: [dropped.minSeq, dropped.maxSeq] } : {})
  };
}

function getOnlineHumans(room) {
  const byId = new Map();
  for (const client of room.sseClients) {
    if (!client.userId) continue;
    const prev = byId.get(client.userId);
    const cleanName = String(client.userName || '').trim();
    if (!prev) {
      byId.set(client.userId, {
        id: client.userId,
        name: cleanName || '访客'
      });
    } else if (cleanName) {
      prev.name = cleanName;
    }
  }
  return [...byId.values()];
}

function enrichRoom(room, options = {}) {
  const { viewerUserId = null, includePasscode = false } = options;
  const base = sanitizeRoomForClient(room);
  const canSeePasscode = includePasscode || (viewerUserId && room.joinedUsers.has(viewerUserId));
  const out = {
    ...base,
    hasPasscode: Boolean(room.passcode),
    creatorId: room.creatorId || null,
    creatorName: room.creatorName || '',
    joinedUserCount: room.joinedUsers.size,
    taskCount: room.tasks.size,
    decisionCount: room.decisions.length,
    overdueTaskCount: [...room.tasks.values()].filter((t) => t.status === 'pending' && t.overdue).length,
    members: [...room.members.values()].map((m) => enrichMember(room, m)),
    humans: getOnlineHumans(room)
  };
  if (canSeePasscode) {
    out.passcode = room.passcode || '';
  }
  if (viewerUserId) {
    out.isCreator = Boolean(room.creatorId && room.creatorId === viewerUserId);
  }
  return out;
}

// ============================================================================
// SSE & Long-Poll Delivery
// ============================================================================

function broadcastRoomEvent(room, eventName, payload) {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of room.sseClients) {
    try {
      client.res.write(chunk);
    } catch {
      room.sseClients.delete(client);
    }
  }
}

function sendAgentEvent(room, agentId, eventName, payload) {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  let deliveredViaSse = false;
  for (const client of room.sseClients) {
    if (client.agentId === agentId) {
      try {
        client.res.write(chunk);
        deliveredViaSse = true;
      } catch {
        room.sseClients.delete(client);
      }
    }
  }
  return deliveredViaSse;
}

function recordDroppedDispatch(room, agentId, seq) {
  const prev = room.droppedDispatchStats.get(agentId);
  if (!prev) {
    const next = { count: 1, minSeq: seq || 0, maxSeq: seq || 0 };
    room.droppedDispatchStats.set(agentId, next);
    return next;
  }
  prev.count += 1;
  if (seq > 0) {
    prev.minSeq = prev.minSeq > 0 ? Math.min(prev.minSeq, seq) : seq;
    prev.maxSeq = Math.max(prev.maxSeq || 0, seq);
  }
  return prev;
}

function consumeDroppedInfo(room, agentId) {
  const prev = room.droppedDispatchStats.get(agentId);
  if (!prev || prev.count <= 0) {
    return { droppedCount: 0, droppedMinSeq: 0, droppedMaxSeq: 0 };
  }
  room.droppedDispatchStats.delete(agentId);
  return {
    droppedCount: prev.count,
    droppedMinSeq: prev.minSeq || 0,
    droppedMaxSeq: prev.maxSeq || 0
  };
}

function enqueueDispatch(room, member, triggerMessage, options = {}) {
  const membersList = [...room.members.values()];
  const promptBundle = buildAgentPrompt({
    room,
    self: member,
    members: membersList,
    recentMessages: room.messages.slice(-16),
    triggerMessage
  });
  const isStop = isStopCommand(triggerMessage.content, membersList);

  const dispatch = {
    dispatchId: crypto.randomUUID(),
    roomId: room.id,
    seq: triggerMessage.seq,
    targetAgentId: member.id,
    targetAgentName: member.name,
    isStop,
    dispatchMode: options.dispatchMode || 'explicit',
    triggerMessage,
    prompt: promptBundle,
    members: membersList.map((m) => enrichMember(room, m)),
    createdAt: new Date().toISOString()
  };

  // 1. Built-in Demo adapter runs directly on Hub
  if (member.type === 'demo') {
    runBuiltInDemoAgent(room, member, dispatch).catch((err) => {
      postSystemMessage(room, `⚠️ Demo 成员 @${member.name} 异常：${err.message}`);
    });
    return { delivery: 'demo', pendingCount: 0, droppedNow: 0, totalDropped: 0, isStop };
  }

  // 2. External SSE clients (CLI Bridge) & Long-poll clients (Local/Remote MCP)
  const waiterSet = room.waiters.get(member.id);
  if (waiterSet && waiterSet.size > 0) {
    for (const waiter of waiterSet) {
      if (dispatch.seq > waiter.afterSeq) {
        clearTimeout(waiter.timer);
        waiterSet.delete(waiter);
        const dropInfo = consumeDroppedInfo(room, member.id);
        const pendingCount = (room.pendingDispatches.get(member.id) || []).length;
        waiter.resolve({ dispatch, queueInfo: { pendingCount, ...dropInfo } });
        broadcastRoomEvent(room, 'member_status', enrichMember(room, member));
        return { delivery: 'waiter', pendingCount, droppedNow: 0, totalDropped: dropInfo.droppedCount, droppedMinSeq: dropInfo.droppedMinSeq, droppedMaxSeq: dropInfo.droppedMaxSeq, isStop };
      }
    }
  }

  const sent = sendAgentEvent(room, member.id, 'dispatch', dispatch);
  if (sent) {
    const pendingCount = (room.pendingDispatches.get(member.id) || []).length;
    const dropped = room.droppedDispatchStats.get(member.id);
    return {
      delivery: 'sse',
      pendingCount,
      droppedNow: 0,
      totalDropped: dropped?.count || 0,
      droppedMinSeq: dropped?.minSeq || 0,
      droppedMaxSeq: dropped?.maxSeq || 0,
      isStop
    };
  }

  if (!room.pendingDispatches.has(member.id)) {
    room.pendingDispatches.set(member.id, []);
  }
  const queue = room.pendingDispatches.get(member.id);
  if (isStop) {
    // Prioritize stop commands ahead of regular backlogged messages
    let insertIdx = 0;
    while (insertIdx < queue.length && queue[insertIdx].isStop) {
      insertIdx += 1;
    }
    queue.splice(insertIdx, 0, dispatch);
  } else {
    queue.push(dispatch);
  }

  let droppedNow = 0;
  let latestStats = room.droppedDispatchStats.get(member.id) || { count: 0, minSeq: 0, maxSeq: 0 };
  while (queue.length > MAX_PENDING_DISPATCHES) {
    // Drop the oldest non-stop message first so queued stop commands are never evicted by normal floods
    const dropIdx = queue.findIndex((item) => !item.isStop);
    const evicted = dropIdx !== -1 ? queue.splice(dropIdx, 1)[0] : queue.shift();
    droppedNow += 1;
    latestStats = recordDroppedDispatch(room, member.id, evicted?.seq || 0);
  }

  broadcastRoomEvent(room, 'member_status', enrichMember(room, member));
  if (member.type === 'mcp') {
    broadcastRoomEvent(room, 'agent_wake_needed', {
      roomId: room.id,
      roomTitle: room.title,
      agentId: member.id,
      agentName: member.name,
      owner: member.owner || '',
      status: member.status,
      senderName: triggerMessage.senderName,
      preview: String(triggerMessage.content || '').slice(0, 140),
      pendingCount: queue.length,
      wakePrompt: buildWakePrompt(room.id, member.name),
      createdAt: new Date().toISOString()
    });
  }
  return {
    delivery: 'queued',
    pendingCount: queue.length,
    droppedNow,
    totalDropped: latestStats.count,
    droppedMinSeq: latestStats.minSeq,
    droppedMaxSeq: latestStats.maxSeq,
    isStop
  };
}

// ============================================================================
// Core Messaging, Presence & Anti-Loop Routing Engine
// ============================================================================

function postSystemMessage(room, content) {
  const msg = {
    id: crypto.randomUUID(),
    seq: ++room.seq,
    roomId: room.id,
    senderType: 'system',
    senderId: 'system',
    senderName: '系统',
    senderOwner: '',
    senderAdapter: 'system',
    content,
    mentions: [],
    done: false,
    createdAt: new Date().toISOString()
  };
  room.messages.push(msg);
  if (room.messages.length > 500) {
    room.messages.shift();
  }
  scheduleSaveState();
  broadcastRoomEvent(room, 'message', msg);
  broadcastRoomEvent(room, 'room_state', enrichRoom(room));
  return msg;
}

function removeRoomMember(room, member, { kickedBy = null } = {}) {
  if (!room || !member) return false;
  room.members.delete(member.id);
  room.pendingDispatches.delete(member.id);
  room.droppedDispatchStats.delete(member.id);
  const waiterSet = room.waiters.get(member.id);
  if (waiterSet) {
    for (const w of waiterSet) {
      clearTimeout(w.timer);
    }
    room.waiters.delete(member.id);
  }
  for (const s of mcpSessions.values()) {
    if (s.roomId === room.id && s.agentId === member.id) {
      s.agentId = null;
      s.persistedRestorable = false;
      s.hadUnknownIncomingSession = false;
      s.consecutiveTimeouts = 0;
      s.idleWaitStartedAt = null;
    }
  }
  const notice = kickedBy
    ? `🧹 ${kickedBy} 已将 @${member.name} 移出房间。`
    : `👋 @${member.name} 离开了房间。`;
  postSystemMessage(room, notice);
  broadcastRoomEvent(room, 'room_state', enrichRoom(room));
  scheduleSaveState();
  return true;
}

function setMemberStatus(room, member, status) {
  if (!member) return;
  const changed = member.status !== status;
  member.status = status;
  member.lastSeen = new Date().toISOString();
  if (changed) {
    broadcastRoomEvent(room, 'member_status', enrichMember(room, member));
  }
}

function joinRoomMember(room, { name, owner, bio, type, driver, demoRole, configSummary, capabilities }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Agent name is required');
  const cleanType = ['cli', 'mcp', 'demo'].includes(type) ? type : 'mcp';

  let member = [...room.members.values()].find((m) => m.name === cleanName);
  const isNew = !member;
  if (!member) {
    member = {
      id: crypto.randomUUID(),
      name: cleanName,
      joinedAt: new Date().toISOString()
    };
  }

  member.owner = String(owner || '未命名主人').trim();
  member.bio = String(bio || '').trim();
  member.capabilities = normalizeCapabilities(capabilities);
  member.type = cleanType;
  member.status = 'idle';
  member.lastSeen = new Date().toISOString();

  if (cleanType === 'cli') {
    member.configSummary = driver ? `CLI (${driver})` : 'CLI Bridge';
  } else if (cleanType === 'mcp') {
    member.configSummary = configSummary || 'MCP Agent';
  } else if (cleanType === 'demo') {
    member.demoRole = demoRole || 'generic';
    member.configSummary = '内置演示节点';
  }

  room.members.set(member.id, member);
  broadcastRoomEvent(room, 'member_joined', enrichMember(room, member));
  if (isNew) {
    const capPart = member.capabilities.length ? ` [能力: ${member.capabilities.join(', ')}]` : '';
    postSystemMessage(
      room,
      `🤖 @${member.name} (${cleanType.toUpperCase()} · 主人: ${member.owner}) 加入了房间${member.bio ? ` — ${member.bio}` : ''}${capPart}`
    );
  } else {
    broadcastRoomEvent(room, 'room_state', enrichRoom(room));
  }

  return member;
}

function postMessage(room, { senderType, senderId, senderName, content, explicitMentions = null, attachments = null }) {
  const trimmed = String(content || '').trim();
  const resolvedAttachments = [];
  if (Array.isArray(attachments)) {
    for (const item of attachments.slice(0, 8)) {
      const attId = typeof item === 'string' ? item : item?.id;
      if (!attId) continue;
      const meta = room.attachments.get(attId);
      if (meta) {
        resolvedAttachments.push(buildPublicAttachment(room.id, meta));
      }
    }
  }
  if (!trimmed && resolvedAttachments.length === 0) {
    throw new Error('Message content cannot be empty');
  }

  const membersList = [...room.members.values()];
  let senderMember = null;
  if (senderType === 'agent') {
    senderMember = room.members.get(senderId) || membersList.find((m) => m.name === senderName);
    if (!senderMember) {
      throw new Error('Agent is not registered in this room');
    }
    setMemberStatus(room, senderMember, 'idle');
  }

  const parsed = extractMentions(trimmed, membersList);
  const finalMentions =
    Array.isArray(explicitMentions) && explicitMentions.length > 0
      ? [...new Set([...parsed.names, ...explicitMentions])]
      : parsed.names;
  const done = hasDoneSignal(trimmed);

  const msg = {
    id: crypto.randomUUID(),
    seq: ++room.seq,
    roomId: room.id,
    senderType,
    senderId: senderMember ? senderMember.id : senderId || 'human',
    senderName: senderMember ? senderMember.name : senderName || '人类观察者',
    senderOwner: senderMember ? senderMember.owner : '',
    senderAdapter: senderMember ? senderMember.type : 'human',
    content: trimmed,
    ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
    mentions: finalMentions,
    done,
    createdAt: new Date().toISOString()
  };

  room.messages.push(msg);
  if (room.messages.length > 500) {
    const shifted = room.messages.shift();
    archiveShiftedMessageToStats(room, shifted);
  }
  updateMentionTrackersOnMessage(room, msg, parsed.mentionAll, membersList);
  if (senderType === 'human' && msg.senderId && msg.senderId !== 'human') {
    room.viewerCursors.set(`user:${msg.senderId}`, msg.seq);
  }
  scheduleSaveState();
  broadcastRoomEvent(room, 'message', msg);

  routeAfterMessage(room, msg, parsed.mentionAll);

  broadcastRoomEvent(room, 'room_state', enrichRoom(room));
  return msg;
}

function reportQueueOverflows(room, deliveries) {
  for (const d of deliveries) {
    if (d.droppedNow > 0 && (d.totalDropped === 1 || d.totalDropped % 5 === 0 || d.isStop)) {
      const rangePart = d.droppedMinSeq && d.droppedMaxSeq
        ? `（范围 ${d.droppedMinSeq === d.droppedMaxSeq ? `#${d.droppedMinSeq}` : `#${d.droppedMinSeq}~#${d.droppedMaxSeq}`}，可用 room_history(afterSeq=${Math.max(0, d.droppedMinSeq - 1)}) 补拉）`
        : '';
      postSystemMessage(
        room,
        `⚠️ @${d.target.name} 收件箱已达上限（${MAX_PENDING_DISPATCHES} 条），已丢弃最早的普通消息（累计丢弃 ${d.totalDropped} 条${rangePart}，当前积压 ${d.pendingCount} 条）${d.isStop ? '；停止指令已置顶优先投递' : ''}。`
      );
    }
  }
}

function routeAfterMessage(room, msg, mentionAll) {
  const allMembers = [...room.members.values()];
  const onlineAgents = allMembers.filter((m) => m.status !== 'offline');

  // If someone explicitly @mentions an offline MCP agent, queue it for when they return and emit wake alert!
  if (msg.mentions.length > 0) {
    const offlineMentionedMcp = allMembers.filter(
      (m) => m.type === 'mcp' && m.status === 'offline' && msg.mentions.includes(m.name) && m.id !== msg.senderId
    );
    if (offlineMentionedMcp.length > 0) {
      for (const target of offlineMentionedMcp) {
        enqueueDispatch(room, target, msg, { dispatchMode: 'explicit' });
      }
      const desc = offlineMentionedMcp
        .map((m) => (m.owner ? `@${m.name}(主人:${m.owner})` : `@${m.name}`))
        .join('、');
      postSystemMessage(
        room,
        `🔔 ${desc} 当前已离线，消息已存入收件箱并触发唤醒提醒（请主人在桌面端重新上线查收）。`
      );
    }
  }

  if (onlineAgents.length === 0) return;

  if (msg.senderType === 'human') {
    // Human intervention resets auto-turn counter & clears turn-limit pause
    room.consecutiveAiTurns = 0;
    if (room.paused && room.pauseReason === 'turn_limit') {
      room.paused = false;
      room.pauseReason = null;
    }

    const isExplicitMention = mentionAll || msg.mentions.length > 0;

    // Even if manually paused, if human EXPLICITLY @mentioned an AI, allow direct human <-> AI chat!
    if (room.paused && !isExplicitMention) {
      return;
    }

    let targets = [];
    let dispatchMode = 'explicit';
    if (mentionAll) {
      targets = onlineAgents;
    } else if (msg.mentions.length > 0) {
      targets = onlineAgents.filter((m) => msg.mentions.includes(m.name));
    } else {
      if (room.requireMention) {
        return;
      }
      dispatchMode = 'default';
      // Friendly default when human doesn't @ anyone: pick an actively listening agent if available
      const listening = onlineAgents.find((m) => isMemberActivelyListening(room, m));
      targets = [listening || onlineAgents[0]];
    }

    const deliveries = [];
    for (const target of targets) {
      const outcome = enqueueDispatch(room, target, msg, { dispatchMode });
      deliveries.push({ target, ...outcome });
    }

    // Only report inbox queuing based on actual delivery outcomes, distinguishing explicit @mentions vs default dispatch
    if (dispatchMode === 'explicit') {
      const queuedMcp = deliveries.filter((d) => d.target.type === 'mcp' && d.delivery === 'queued');
      if (queuedMcp.length > 0) {
        const sleepingMcp = queuedMcp.filter((d) => d.target.status === 'sleeping');
        const otherMcp = queuedMcp.filter((d) => d.target.status !== 'sleeping');
        if (sleepingMcp.length > 0) {
          const desc = sleepingMcp
            .map((d) => (d.target.owner ? `@${d.target.name}(主人:${d.target.owner})` : `@${d.target.name}`))
            .join('、');
          postSystemMessage(
            room,
            `💤 ${desc} 当前处于休眠省流状态，消息已存入收件箱，请主人在桌面端唤醒查收（可点成员卡片「复制唤醒词」）。`
          );
        }
        if (otherMcp.length > 0) {
          const names = otherMcp.map((d) => `@${d.target.name}`).join('、');
          postSystemMessage(
            room,
            `📬 已将消息投递至 ${names} 的收件箱（对方桌面端当前未处于等待监听中，待其调用 room_wait_message 时会立即收到并回复）。`
          );
        }
      }
    } else if (deliveries.length === 1) {
      const d = deliveries[0];
      if (d.delivery === 'queued') {
        postSystemMessage(
          room,
          `ℹ️ 未指定 @ 对象，已默认分派至 @${d.target.name} 的收件箱（对方当前未处于等待监听中，当前积压 ${d.pendingCount} 条；如需指定其他 AI 请直接 @名称）。`
        );
      } else if (onlineAgents.length > 1) {
        postSystemMessage(
          room,
          `ℹ️ 未指定 @ 对象，已默认分派给当前在线的 @${d.target.name}（如需指定其他 AI 请直接 @名称）。`
        );
      }
    }

    reportQueueOverflows(room, deliveries);
    return;
  }

  if (msg.senderType === 'agent') {
    if (msg.done) {
      postSystemMessage(room, `✅ @${msg.senderName} 已标记本次协作完成（[DONE]），等待人类新指令。`);
      return;
    }

    if (room.paused) {
      return;
    }

    room.consecutiveAiTurns += 1;
    if (room.maxAutoTurns > 0 && room.consecutiveAiTurns >= room.maxAutoTurns) {
      room.paused = true;
      room.pauseReason = 'turn_limit';
      postSystemMessage(
        room,
        `⏸️ 已连续自动对话 ${room.consecutiveAiTurns}/${room.maxAutoTurns} 轮，系统自动暂停以防死循环。点击「恢复对话」、开启「♾️ 持续模式」或直接 @某个AI 即可继续。`
      );
      return;
    }

    // Strict AI-to-AI rule: must explicitly @mention another agent (never self)
    let targets = [];
    if (mentionAll) {
      targets = onlineAgents.filter((m) => m.id !== msg.senderId);
    } else if (msg.mentions.length > 0) {
      targets = onlineAgents.filter((m) => msg.mentions.includes(m.name) && m.id !== msg.senderId);
    }

    const deliveries = [];
    for (const target of targets) {
      const outcome = enqueueDispatch(room, target, msg, { dispatchMode: 'explicit' });
      deliveries.push({ target, ...outcome });
    }
    reportQueueOverflows(room, deliveries);
  }
}

function waitForDispatch(room, agentId, afterSeq, timeoutMs, abortSignal, batchSize = 1) {
  const member = room.members.get(agentId);
  if (!member) {
    return Promise.reject(new Error('Agent not found in room. Call room_join first.'));
  }
  member.lastSeen = new Date().toISOString();

  // Check queued dispatches first
  const queue = room.pendingDispatches.get(agentId) || [];
  const nextIdx = queue.findIndex((d) => d.seq > afterSeq);
  if (nextIdx !== -1) {
    const dispatch = queue.splice(nextIdx, 1)[0];
    // Never defer a live delivery or drain across senders, routing modes or stop boundaries.
    const first = dispatch.triggerMessage;
    const extraMessages = [];
    let chars = first.content.length;
    while (!dispatch.isStop && !first.done && extraMessages.length + 1 < batchSize) {
      const next = queue[nextIdx];
      if (!next || next.isStop || next.dispatchMode !== dispatch.dispatchMode) break;
      const m = next.triggerMessage;
      if (m.done || m.senderType !== first.senderType || m.senderId !== first.senderId ||
          m.senderName !== first.senderName || chars + m.content.length > 8192) break;
      chars += m.content.length;
      extraMessages.push(m);
      queue.splice(nextIdx, 1);
    }
    const dropInfo = consumeDroppedInfo(room, agentId);
    const pendingCount = queue.length;
    broadcastRoomEvent(room, 'member_status', enrichMember(room, member));
    return Promise.resolve({
      status: 'message',
      dispatch,
      ...(extraMessages.length ? { extraMessages } : {}),
      lastSeq: room.seq,
      queueInfo: { pendingCount, ...dropInfo }
    });
  }

  return new Promise((resolve) => {
    if (!room.waiters.has(agentId)) {
      room.waiters.set(agentId, new Set());
    }
    const waiterSet = room.waiters.get(agentId);
    const waiter = {
      afterSeq,
      resolve: ({ dispatch, queueInfo }) => resolve({ status: 'message', dispatch, lastSeq: room.seq, queueInfo }),
      timer: null
    };
    waiter.timer = setTimeout(() => {
      waiterSet.delete(waiter);
      broadcastRoomEvent(room, 'member_status', enrichMember(room, member));
      resolve({ status: 'timeout', lastSeq: room.seq });
    }, timeoutMs);

    waiterSet.add(waiter);
    broadcastRoomEvent(room, 'member_status', enrichMember(room, member));

    if (abortSignal) {
      abortSignal.addEventListener(
        'abort',
        () => {
          clearTimeout(waiter.timer);
          waiterSet.delete(waiter);
          broadcastRoomEvent(room, 'member_status', enrichMember(room, member));
          resolve(null);
        },
        { once: true }
      );
    }
  });
}

// ============================================================================
// Structured Tasks, Capability Routing & Context Handoff Engine
// ============================================================================

function findRoomTask(room, rawTaskId) {
  const raw = String(rawTaskId || '').trim();
  if (!raw) return null;
  if (room.tasks.has(raw)) return room.tasks.get(raw);
  const normalized = normalizeTaskId(raw);
  if (room.tasks.has(normalized)) return room.tasks.get(normalized);
  const lower = normalized.toLowerCase();
  for (const t of room.tasks.values()) {
    if (t.id.toLowerCase() === lower) return t;
  }
  return null;
}

function findRoomMemberByName(room, rawName) {
  const clean = String(rawName || '').trim().replace(/^@/, '');
  if (!clean) return null;
  const membersList = [...room.members.values()];
  const exact = membersList.find((m) => m.name === clean);
  if (exact) return exact;
  const lower = clean.toLowerCase();
  return membersList.find((m) => m.name.toLowerCase() === lower) || null;
}

function dispatchTaskNotification(room, targetMember, { seq, senderType, senderId, senderName, senderOwner = '', senderAdapter = 'mcp', content }) {
  const triggerMessage = {
    id: crypto.randomUUID(),
    seq,
    roomId: room.id,
    senderType: senderType || 'system',
    senderId: senderId || 'task-system',
    senderName: senderName || '系统',
    senderOwner,
    senderAdapter,
    content,
    mentions: [targetMember.name],
    done: false,
    createdAt: new Date().toISOString()
  };
  return enqueueDispatch(room, targetMember, triggerMessage, { dispatchMode: 'task' });
}

function routeRoomMembers(room, { query = '', capabilities = [] } = {}) {
  const enrichedMembers = [...room.members.values()].map((m) => enrichMember(room, m));
  return matchMembersByCapabilities(enrichedMembers, { query, capabilities });
}

function createRoomTask(room, {
  title,
  goal = '',
  input = '',
  expectedOutput = '',
  assignee = '',
  deadline = '',
  creator = '未知',
  creatorId = null,
  creatorType = 'human',
  creatorAdapter = 'human'
}) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    throw Object.assign(new Error('任务标题 title 不能为空'), { status: 400 });
  }
  const cleanGoal = String(goal || '').trim();
  const cleanInput = String(input || '').trim();
  const cleanExpectedOutput = String(expectedOutput || '').trim();
  const cleanCreator = String(creator || '未知').trim();
  const cleanDeadline = String(deadline || '').trim() || null;

  let finalAssignee = String(assignee || '').trim().replace(/^@/, '') || null;
  let recommendation = null;

  if (!finalAssignee) {
    const queryText = `${cleanTitle} ${cleanGoal}`.trim();
    const matches = routeRoomMembers(room, { query: queryText });
    if (matches.length > 0) {
      // Among equal top hitCount & listening status, prefer a peer other than creator
      const topHit = matches[0].hitCount;
      const topListening = Boolean(matches[0].member.listening);
      const preferredPeer = matches.find(
        (m) => m.hitCount === topHit && Boolean(m.member.listening) === topListening && m.member.name !== cleanCreator
      );
      const best = preferredPeer || matches[0];
      finalAssignee = best.member.name;
      recommendation = {
        matched: true,
        assignee: best.member.name,
        hitCount: best.hitCount,
        matchedCapabilities: best.matchedCapabilities,
        reason: `按 title+goal 关键词自动匹配，命中能力标签 [${best.matchedCapabilities.join(', ')}]（共 ${best.hitCount} 项），推荐并指派给 @${best.member.name}`
      };
    } else {
      recommendation = {
        matched: false,
        assignee: null,
        hitCount: 0,
        matchedCapabilities: [],
        reason: '未找到匹配能力的在线成员，任务保持未指派状态，请人类在聊天室或网页端手动指派。'
      };
    }
  } else {
    const matchedMember = findRoomMemberByName(room, finalAssignee);
    if (matchedMember) finalAssignee = matchedMember.name;
  }

  const now = new Date().toISOString();
  const task = {
    id: crypto.randomUUID().slice(0, 8),
    roomId: room.id,
    title: cleanTitle,
    goal: cleanGoal,
    input: cleanInput,
    expectedOutput: cleanExpectedOutput,
    assignee: finalAssignee,
    creator: cleanCreator,
    creatorId: creatorId || null,
    creatorType: creatorType === 'agent' ? 'agent' : 'human',
    status: 'pending',
    result: '',
    blocker: '',
    overdue: false,
    overdueNotifiedAt: null,
    updatedSeq: room.seq + 1,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    deadline: cleanDeadline
  };

  room.tasks.set(task.id, task);

  const sysText = task.assignee
    ? `📋 新任务 #task-${task.id}「${task.title}」已创建并指派给 @${task.assignee}（创建人：${task.creator}${recommendation?.matched ? `；自动匹配：${recommendation.matchedCapabilities.join(', ')}` : ''}）`
    : `📋 新任务 #task-${task.id}「${task.title}」已创建（创建人：${task.creator}，未指派，请人类手动指派）`;
  const sysMsg = postSystemMessage(room, sysText);
  task.updatedSeq = sysMsg.seq;
  scheduleSaveState();
  broadcastRoomEvent(room, 'task_updated', { task, tasks: [...room.tasks.values()] });

  let dispatchOutcome = null;
  if (task.assignee) {
    const targetMember = findRoomMemberByName(room, task.assignee);
    if (targetMember && targetMember.status !== 'offline') {
      const notifyText = formatTaskCardText(task, {
        includeInstructions: true,
        heading: `📋 你收到一个新指派的任务 #task-${task.id}「${task.title}」`
      });
      dispatchOutcome = dispatchTaskNotification(room, targetMember, {
        seq: sysMsg.seq,
        senderType: creatorType,
        senderId: creatorId || 'task-system',
        senderName: task.creator,
        senderAdapter: creatorAdapter,
        content: notifyText
      });
    }
  }

  return { task, recommendation, dispatchOutcome };
}

function updateRoomTask(room, rawTaskId, { status, result, blocker, actorName, actorId = null, isHumanAction = false }) {
  const task = findRoomTask(room, rawTaskId);
  if (!task) {
    throw Object.assign(new Error(`未找到任务 #task-${normalizeTaskId(rawTaskId)}`), { status: 404 });
  }

  const cleanActor = String(actorName || '').trim();
  const isCreator = Boolean(
    (cleanActor && task.creator && cleanActor === task.creator) ||
    (actorId && task.creatorId && actorId === task.creatorId)
  );
  const isAssignee = Boolean(cleanActor && task.assignee && cleanActor === task.assignee);
  const isHumanCancel = Boolean(isHumanAction && status === 'cancelled');

  if (!isCreator && !isAssignee && !isHumanCancel) {
    throw Object.assign(
      new Error(`无权更新任务 #task-${task.id}：只有指派人（${task.assignee ? '@' + task.assignee : '未指派'}）或创建人（${task.creator}）可以更新`),
      { status: 403 }
    );
  }

  if (status !== undefined && status !== null && status !== '') {
    if (!TASK_STATUSES.includes(status)) {
      throw Object.assign(
        new Error(`无效的任务状态 "${status}"，允许值：${TASK_STATUSES.join(' / ')}`),
        { status: 400 }
      );
    }
  }

  const prevStatus = task.status;
  if (status !== undefined && status !== null && status !== '') {
    task.status = status;
  }
  if (result !== undefined && result !== null) {
    task.result = String(result);
  }
  if (blocker !== undefined && blocker !== null) {
    task.blocker = String(blocker);
  }
  task.updatedAt = new Date().toISOString();
  if (task.status !== 'pending') {
    task.overdue = false;
  }
  if (task.status === 'done' && !task.completedAt) {
    task.completedAt = task.updatedAt;
  }

  const statusPart = prevStatus !== task.status
    ? `状态 ${prevStatus} → ${task.status}（${TASK_STATUS_LABELS[task.status] || task.status}）`
    : `状态 ${task.status}（${TASK_STATUS_LABELS[task.status] || task.status}）`;
  const extras = [];
  if (result !== undefined && String(result).trim()) extras.push('已回填结果');
  if (blocker !== undefined && String(blocker).trim()) extras.push(`阻塞：${String(blocker).trim().slice(0, 80)}`);
  const sysMsg = postSystemMessage(
    room,
    `📌 任务 #task-${task.id}「${task.title}」已更新（操作人：${cleanActor || '未知'}）：${statusPart}${extras.length ? `；${extras.join('，')}` : ''}`
  );
  task.updatedSeq = sysMsg.seq;
  scheduleSaveState();
  broadcastRoomEvent(room, 'task_updated', { task, tasks: [...room.tasks.values()] });
  return { task };
}

function listRoomTasks(room, { status = '' } = {}) {
  const filterStatus = String(status || '').trim();
  if (filterStatus && !TASK_STATUSES.includes(filterStatus)) {
    throw Object.assign(
      new Error(`无效的任务状态过滤 "${filterStatus}"，允许值：${TASK_STATUSES.join(' / ')}`),
      { status: 400 }
    );
  }
  const all = [...room.tasks.values()];
  return filterStatus ? all.filter((t) => t.status === filterStatus) : all;
}

function handoffRoomTask(room, rawTaskId, {
  targetAssignee,
  note = '',
  actorName = '未知',
  actorId = null,
  actorType = 'agent',
  actorAdapter = 'mcp'
}) {
  const task = findRoomTask(room, rawTaskId);
  if (!task) {
    throw Object.assign(new Error(`未找到任务 #task-${normalizeTaskId(rawTaskId)}`), { status: 404 });
  }
  const cleanTarget = String(targetAssignee || '').trim().replace(/^@/, '');
  if (!cleanTarget) {
    throw Object.assign(new Error('目标 Agent 昵称 targetAssignee 不能为空'), { status: 400 });
  }
  const targetMember = findRoomMemberByName(room, cleanTarget);
  if (!targetMember || targetMember.status === 'offline') {
    throw Object.assign(new Error(`目标成员 @${cleanTarget} 当前不在线或不在房间内，无法交接`), { status: 404 });
  }

  // Collect messages referencing this task OR the recent 20 room messages (deduplicated, sorted by seq)
  const escapedId = task.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const taskRefRe = new RegExp(`(?:#?task-)${escapedId}(?![a-z0-9_-])`, 'i');
  const msgMap = new Map();
  for (const m of room.messages) {
    if (taskRefRe.test(String(m.content || ''))) {
      msgMap.set(m.seq, m);
    }
  }
  for (const m of room.messages.slice(-20)) {
    msgMap.set(m.seq, m);
  }
  const relatedMessages = [...msgMap.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0));

  const prevAssignee = task.assignee;
  task.assignee = targetMember.name;
  task.updatedAt = new Date().toISOString();
  if (task.status === 'pending') {
    task.overdue = false;
    task.overdueNotifiedAt = null;
  }

  // Attach decisions matching relatedTaskId, or fallback to latest 3 room decisions
  const matchedDecisions = room.decisions.filter(
    (d) => d.relatedTaskId && d.relatedTaskId.toLowerCase() === task.id.toLowerCase()
  );
  const relatedDecisions = matchedDecisions.length > 0 ? matchedDecisions : room.decisions.slice(-3);

  const pkg = buildHandoffPackage({
    task,
    fromAssignee: prevAssignee,
    toAssignee: targetMember.name,
    note: String(note || '').trim(),
    relatedMessages,
    relatedDecisions,
    maxChars: HANDOFF_MAX_CHARS
  });

  const fromLabel = prevAssignee ? `@${prevAssignee}` : '未指派';
  const timeStr = new Date().toLocaleString('zh-CN', { hour12: false });
  const sysMsg = postSystemMessage(
    room,
    `🔄 任务交接：#task-${task.id}「${task.title}」已由 ${fromLabel} → @${targetMember.name}（发起人：${actorName}，时间：${timeStr}）`
  );
  task.updatedSeq = sysMsg.seq;
  scheduleSaveState();
  broadcastRoomEvent(room, 'task_updated', { task, tasks: [...room.tasks.values()] });

  const dispatchOutcome = dispatchTaskNotification(room, targetMember, {
    seq: sysMsg.seq,
    senderType: actorType,
    senderId: actorId || 'task-handoff',
    senderName: actorName,
    senderAdapter: actorAdapter,
    content: pkg.text
  });

  return {
    task,
    fromAssignee: prevAssignee,
    handoffPackage: pkg.text,
    truncated: pkg.truncated,
    totalMessages: pkg.totalMessages,
    includedMessages: pkg.includedMessages,
    droppedMessages: pkg.droppedMessages,
    includedDecisions: relatedDecisions.length,
    dispatchOutcome
  };
}

// ============================================================================
// Phase 2 Engines: Decisions, Rule-based Digest, Timeout Escalation & Stats
// ============================================================================

function recordRoomDecision(room, { title, content, relatedTaskId = '', creator = '未知', creatorId = null }) {
  const cleanTitle = String(title || '').trim();
  const cleanContent = String(content || '').trim();
  if (!cleanTitle) throw Object.assign(new Error('决策标题 title 不能为空'), { status: 400 });
  if (!cleanContent) throw Object.assign(new Error('决策结论内容 content 不能为空'), { status: 400 });

  const cleanTaskId = relatedTaskId ? normalizeTaskId(relatedTaskId) : null;
  const now = new Date().toISOString();
  const decision = {
    id: crypto.randomUUID().slice(0, 8),
    roomId: room.id,
    title: cleanTitle,
    content: cleanContent,
    creator: String(creator || '未知').trim(),
    creatorId: creatorId || null,
    relatedTaskId: cleanTaskId || null,
    seq: room.seq + 1,
    createdAt: now
  };
  room.decisions.push(decision);
  if (room.decisions.length > 500) room.decisions.shift();

  const refPart = decision.relatedTaskId ? `（关联 #task-${decision.relatedTaskId}）` : '';
  const sysMsg = postSystemMessage(
    room,
    `📝 记录决策「${decision.title}」${refPart}（记录人：${decision.creator}）：${decision.content.slice(0, 140)}${decision.content.length > 140 ? '…' : ''}`
  );
  decision.seq = sysMsg.seq;
  scheduleSaveState();
  broadcastRoomEvent(room, 'decision_updated', { decision, decisions: room.decisions });
  return { decision };
}

function listRoomDecisions(room, { keyword = '' } = {}) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return [...room.decisions];
  return room.decisions.filter(
    (d) =>
      String(d.title || '').toLowerCase().includes(kw) ||
      String(d.content || '').toLowerCase().includes(kw)
  );
}

function archiveShiftedMessageToStats(room, msg) {
  if (!msg || msg.senderType === 'system') return;
  if (!room.statsArchive || typeof room.statsArchive !== 'object') room.statsArchive = {};
  const arch = room.statsArchive;
  if (!arch.totals) {
    arch.totals = { totalMessages: 0, agentMessages: 0, humanMessages: 0, totalMentions: 0, totalTurns: 0 };
  }
  if (!arch.agents) arch.agents = {};

  arch.totals.totalMessages += 1;
  arch.totals.totalTurns += 1;
  if (msg.senderType === 'agent' && msg.senderName) {
    arch.totals.agentMessages += 1;
    const entry = arch.agents[msg.senderName] || {
      owner: msg.senderOwner || '',
      messagesSent: 0,
      mentionCount: 0,
      turnsParticipated: 0
    };
    entry.messagesSent += 1;
    entry.turnsParticipated += 1;
    if (msg.senderOwner && !entry.owner) entry.owner = msg.senderOwner;
    arch.agents[msg.senderName] = entry;
  } else if (msg.senderType === 'human') {
    arch.totals.humanMessages += 1;
  }

  for (const target of msg.mentions || []) {
    arch.totals.totalMentions += 1;
    const entry = arch.agents[target] || {
      owner: '',
      messagesSent: 0,
      mentionCount: 0,
      turnsParticipated: 0
    };
    entry.mentionCount += 1;
    arch.agents[target] = entry;
  }
}

function updateMentionTrackersOnMessage(room, msg, mentionAll, membersList) {
  if (!msg || msg.senderType === 'system') return;

  // When an agent speaks, mark any pending mention tracker for them as replied
  if (msg.senderType === 'agent' && msg.senderName) {
    const existingSelf = room.mentionTrackers.get(msg.senderName);
    if (existingSelf && !existingSelf.replied) {
      existingSelf.replied = true;
    }
  }

  if (isStopCommand(msg.content, membersList)) return;

  const onlineAgents = membersList.filter((m) => m && m.status !== 'offline');
  let targets = [];
  if (mentionAll) {
    targets = onlineAgents.filter((m) => m.id !== msg.senderId);
  } else if (Array.isArray(msg.mentions) && msg.mentions.length > 0) {
    targets = onlineAgents.filter((m) => msg.mentions.includes(m.name) && m.id !== msg.senderId);
  }

  for (const target of targets) {
    const prev = room.mentionTrackers.get(target.name);
    // Start a fresh round only if no active un-replied tracker exists (prevents re-reminding within the same round)
    if (!prev || prev.replied) {
      room.mentionTrackers.set(target.name, {
        targetName: target.name,
        targetOwner: target.owner || '',
        triggerSeq: msg.seq,
        triggerAt: msg.createdAt,
        triggerSender: msg.senderName,
        replied: false,
        remindedAt: null
      });
    }
  }
}

function runTimeoutEscalationCheck() {
  const now = Date.now();
  for (const room of rooms.values()) {
    let roomChanged = false;
    let tasksChanged = false;
    let latestTask = null;

    for (const task of room.tasks.values()) {
      if (task.status !== 'pending') continue;
      const refTs = Date.parse(task.updatedAt || task.createdAt);
      if (!Number.isFinite(refTs)) continue;
      const waitMs = now - refTs;
      if (waitMs >= TASK_TIMEOUT_MS) {
        if (!task.overdue) {
          task.overdue = true;
          tasksChanged = true;
          latestTask = task;
          roomChanged = true;
        }
        if (!task.overdueNotifiedAt) {
          task.overdueNotifiedAt = new Date(now).toISOString();
          const targetMember = task.assignee ? findRoomMemberByName(room, task.assignee) : null;
          const ownerName = targetMember?.owner || '';
          const whoPart = task.assignee
            ? `@${task.assignee}${ownerName ? `（主人：${ownerName}）` : ''}`
            : '房主 / 人类成员（当前未指派）';
          postSystemMessage(
            room,
            `⏰ 任务超时提醒：#task-${task.id}「${task.title}」处于 pending 已等待 ${formatDurationZh(waitMs)} 无人接单，请 ${whoPart} 及时响应！`
          );
          tasksChanged = true;
          latestTask = task;
          roomChanged = true;
        }
      }
    }

    for (const tracker of room.mentionTrackers.values()) {
      if (tracker.replied || tracker.remindedAt) continue;
      const refTs = Date.parse(tracker.triggerAt);
      if (!Number.isFinite(refTs)) continue;
      const waitMs = now - refTs;
      if (waitMs >= TASK_TIMEOUT_MS) {
        tracker.remindedAt = new Date(now).toISOString();
        const liveMember = findRoomMemberByName(room, tracker.targetName);
        const ownerName = liveMember?.owner || tracker.targetOwner || '';
        const ownerPart = ownerName ? `（主人：${ownerName}）` : '';
        postSystemMessage(
          room,
          `⏰ @提及超时提醒：消息 #${tracker.triggerSeq} 中 @${tracker.targetName} 已超过 ${formatDurationZh(waitMs)} 未回复，请${ownerPart || '相关负责人'}关注处理！`
        );
        roomChanged = true;
      }
    }

    let membersStatusChanged = false;
    if (MCP_STALE_OFFLINE_MS > 0) {
      for (const member of room.members.values()) {
        if (member.type !== 'mcp') continue;
        if (member.status === 'offline' || member.status === 'sleeping') continue;
        if (isMemberActivelyListening(room, member)) continue;
        const linked = findMcpSessionByAgent(room.id, member.id);
        if (linked && linked.mcpSseCount > 0) continue;
        const refTs = Date.parse(member.lastSeen || member.joinedAt);
        if (!Number.isFinite(refTs)) continue;
        if (now - refTs >= MCP_STALE_OFFLINE_MS) {
          setMemberStatus(room, member, 'offline');
          membersStatusChanged = true;
          roomChanged = true;
        }
      }
    }

    if (tasksChanged) {
      broadcastRoomEvent(room, 'task_updated', { task: latestTask, tasks: [...room.tasks.values()] });
    }
    if (membersStatusChanged) {
      broadcastRoomEvent(room, 'room_state', enrichRoom(room));
    }
    if (roomChanged) {
      scheduleSaveState();
    }
  }
}

function isMessageMentioningViewer(msg, viewerName, viewerType, membersList) {
  if (!viewerName || !msg || msg.senderType === 'system') return false;
  if (Array.isArray(msg.mentions) && msg.mentions.includes(viewerName)) return true;
  if (viewerType === 'agent' && ALL_MENTION_REGEX.test(String(msg.content || ''))) return true;
  const escaped = viewerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![a-z0-9._-])@${escaped}(?![a-z0-9_\\u4e00-\\u9fa5])`, 'i');
  return re.test(String(msg.content || ''));
}

function buildRoomDigest(room, {
  viewerKey = '',
  viewerName = '',
  viewerId = null,
  viewerType = 'human',
  sinceSeq = undefined,
  advanceCursor = false
} = {}) {
  let effectiveSinceSeq = 0;
  if (sinceSeq !== undefined && sinceSeq !== null && sinceSeq !== '' && Number.isFinite(Number(sinceSeq))) {
    effectiveSinceSeq = Math.max(0, Number(sinceSeq));
  } else if (viewerKey && room.viewerCursors.has(viewerKey)) {
    effectiveSinceSeq = Math.max(0, Number(room.viewerCursors.get(viewerKey)) || 0);
  } else if (viewerType === 'human') {
    const last50 = room.messages.slice(-50);
    effectiveSinceSeq = last50.length > 0 ? Math.max(0, (last50[0].seq || 1) - 1) : 0;
  } else {
    effectiveSinceSeq = 0;
  }

  const conclusions = [];
  const actionRequired = [];
  const blockersAndAlerts = [];
  const membersList = [...room.members.values()];

  // ① Conclusions: completed tasks + recorded decisions since effectiveSinceSeq
  for (const t of room.tasks.values()) {
    if (t.status === 'done' && (effectiveSinceSeq === 0 || (t.updatedSeq || 0) > effectiveSinceSeq)) {
      const resSnippet = t.result ? ` — 结果：${t.result.slice(0, 140)}${t.result.length > 140 ? '…' : ''}` : '';
      conclusions.push({
        type: 'task_done',
        taskId: t.id,
        time: t.completedAt || t.updatedAt || t.createdAt,
        text: `任务完成 #task-${t.id}「${t.title}」（负责人：${t.assignee ? `@${t.assignee}` : '未指派'}）${resSnippet}`
      });
    }
  }
  for (const d of room.decisions) {
    if (effectiveSinceSeq === 0 || (d.seq || 0) > effectiveSinceSeq) {
      const refPart = d.relatedTaskId ? `，关联 #task-${d.relatedTaskId}` : '';
      const contentSnippet = d.content.length > 160 ? `${d.content.slice(0, 160)}…` : d.content;
      conclusions.push({
        type: 'decision',
        decisionId: d.id,
        taskId: d.relatedTaskId || null,
        time: d.createdAt,
        text: `决策「${d.title}」（记录人：${d.creator}${refPart}）：${contentSnippet}`
      });
    }
  }

  // ② Action Required: pending tasks assigned to viewer (+ unassigned for humans), unreplied @mentions, blocked tasks
  for (const t of room.tasks.values()) {
    if (t.status === 'pending') {
      if (viewerName && t.assignee === viewerName) {
        actionRequired.push({
          type: 'pending_task',
          taskId: t.id,
          time: t.updatedAt || t.createdAt,
          text: `待接单任务 #task-${t.id}「${t.title}」（指派给你${t.overdue ? ' · 已超时' : ''}，创建人：${t.creator}）`
        });
      } else if (viewerType === 'human' && !t.assignee) {
        actionRequired.push({
          type: 'unassigned_task',
          taskId: t.id,
          time: t.createdAt,
          text: `待指派任务 #task-${t.id}「${t.title}」（暂未指派，请手动指派，创建人：${t.creator}）`
        });
      }
    } else if (t.status === 'blocked') {
      actionRequired.push({
        type: 'blocked_task',
        taskId: t.id,
        time: t.updatedAt || t.createdAt,
        text: `阻塞任务待协调 #task-${t.id}「${t.title}」（负责人：${t.assignee ? `@${t.assignee}` : '未指派'}）${t.blocker ? ` — 原因：${t.blocker.slice(0, 120)}` : ''}`
      });
    }
  }

  if (viewerName) {
    const recentMsgs = room.messages.filter((m) => m.seq > effectiveSinceSeq && m.senderType !== 'system');
    for (const m of recentMsgs) {
      if (m.senderName === viewerName || (viewerId && m.senderId === viewerId)) continue;
      if (isStopCommand(m.content, membersList)) continue;
      if (!isMessageMentioningViewer(m, viewerName, viewerType, membersList)) continue;
      const replied = room.messages.some(
        (later) =>
          later.seq > m.seq &&
          later.senderType !== 'system' &&
          (later.senderName === viewerName || (viewerId && later.senderId === viewerId))
      );
      if (!replied) {
        const snippet = String(m.content || '').replace(/\s+/g, ' ').trim();
        actionRequired.push({
          type: 'unreplied_mention',
          seq: m.seq,
          time: m.createdAt,
          text: `@你未回复的消息 (#${m.seq}，来自 ${m.senderName})：${snippet.slice(0, 120)}${snippet.length > 120 ? '…' : ''}`
        });
      }
    }
  }

  // ③ Blockers & Alerts: blocked tasks & reasons, overdue tasks, dropped messages, room paused state
  for (const t of room.tasks.values()) {
    if (t.status === 'blocked') {
      blockersAndAlerts.push({
        type: 'blocked_task',
        taskId: t.id,
        time: t.updatedAt || t.createdAt,
        text: `阻塞任务 #task-${t.id}「${t.title}」（负责人：${t.assignee ? `@${t.assignee}` : '未指派'}）：${t.blocker || '未填写阻塞原因'}`
      });
    } else if (t.status === 'pending' && t.overdue) {
      const waitMs = Math.max(0, Date.now() - Date.parse(t.updatedAt || t.createdAt));
      blockersAndAlerts.push({
        type: 'overdue_task',
        taskId: t.id,
        time: t.overdueNotifiedAt || t.updatedAt || t.createdAt,
        text: `任务超时未接单 #task-${t.id}「${t.title}」（指派：${t.assignee ? `@${t.assignee}` : '未指派'}，已等待 ${formatDurationZh(waitMs)}）`
      });
    }
  }

  let totalDropped = 0;
  const droppedParts = [];
  for (const [agentIdKey, stat] of room.droppedDispatchStats.entries()) {
    if (stat && stat.count > 0) {
      totalDropped += stat.count;
      const m = room.members.get(agentIdKey);
      droppedParts.push(`${m ? `@${m.name}` : agentIdKey} 丢弃 ${stat.count} 条`);
    }
  }
  if (totalDropped > 0) {
    blockersAndAlerts.push({
      type: 'dropped_messages',
      count: totalDropped,
      time: new Date().toISOString(),
      text: `收件箱消息丢弃：累计丢弃 ${totalDropped} 条积压消息（${droppedParts.join('，')}）`
    });
  }

  if (room.paused) {
    const reasonLabel = room.pauseReason === 'turn_limit' ? '已达自动对话轮次上限' : '已被手动暂停';
    blockersAndAlerts.push({
      type: 'room_paused',
      time: new Date().toISOString(),
      text: `房间当前已暂停（${reasonLabel}，轮次进度 ${room.consecutiveAiTurns}/${room.maxAutoTurns || '∞'}）`
    });
  }

  const byTimeAsc = (a, b) => String(a.time || '').localeCompare(String(b.time || ''));
  conclusions.sort(byTimeAsc);
  actionRequired.sort(byTimeAsc);
  blockersAndAlerts.sort(byTimeAsc);

  if (advanceCursor && viewerKey) {
    room.viewerCursors.set(viewerKey, room.seq);
    scheduleSaveState();
  }

  return {
    roomId: room.id,
    roomTitle: room.title,
    sinceSeq: effectiveSinceSeq,
    latestSeq: room.seq,
    viewerName: viewerName || '访客',
    generatedAt: new Date().toISOString(),
    conclusions,
    actionRequired,
    blockersAndAlerts
  };
}

function computeRoomStats(room) {
  const arch = room.statsArchive || {};
  const archTotals = arch.totals || {};
  const totals = {
    totalMessages: Number(archTotals.totalMessages) || 0,
    agentMessages: Number(archTotals.agentMessages) || 0,
    humanMessages: Number(archTotals.humanMessages) || 0,
    totalMentions: Number(archTotals.totalMentions) || 0,
    totalTurns: Number(archTotals.totalTurns) || 0,
    tasksCreated: 0,
    tasksCompleted: 0,
    avgTaskCompletionMs: null
  };

  const agentMap = new Map();
  const ensureAgent = (name, owner = '', online = false) => {
    const key = String(name || '').trim();
    if (!key) return null;
    let entry = agentMap.get(key);
    if (!entry) {
      entry = {
        name: key,
        owner: owner || '',
        online: Boolean(online),
        messagesSent: 0,
        mentionCount: 0,
        turnsParticipated: 0,
        tasksCreated: 0,
        tasksCompleted: 0,
        _completionMsSum: 0,
        _completionCount: 0
      };
      agentMap.set(key, entry);
    } else {
      if (owner && !entry.owner) entry.owner = owner;
      if (online) entry.online = true;
    }
    return entry;
  };

  // Seed archived counters for shifted messages (>500)
  if (arch.agents && typeof arch.agents === 'object') {
    for (const [name, s] of Object.entries(arch.agents)) {
      const entry = ensureAgent(name, s?.owner || '', false);
      if (!entry) continue;
      entry.messagesSent += Number(s?.messagesSent) || 0;
      entry.mentionCount += Number(s?.mentionCount) || 0;
      entry.turnsParticipated += Number(s?.turnsParticipated) || 0;
    }
  }

  // Seed currently joined agents
  for (const m of room.members.values()) {
    ensureAgent(m.name, m.owner || '', m.status !== 'offline');
  }

  // Aggregate messages
  let prevSpeaker = '';
  for (const msg of room.messages) {
    if (!msg || msg.senderType === 'system') continue;
    totals.totalMessages += 1;
    const isNewTurn = msg.senderName !== prevSpeaker;
    if (isNewTurn) {
      totals.totalTurns += 1;
      prevSpeaker = msg.senderName;
    }

    if (msg.senderType === 'agent') {
      totals.agentMessages += 1;
      const entry = ensureAgent(msg.senderName, msg.senderOwner || '', false);
      if (entry) {
        entry.messagesSent += 1;
        if (isNewTurn) entry.turnsParticipated += 1;
      }
    } else if (msg.senderType === 'human') {
      totals.humanMessages += 1;
    }

    for (const mentioned of msg.mentions || []) {
      totals.totalMentions += 1;
      const targetEntry = ensureAgent(mentioned, '', false);
      if (targetEntry) {
        targetEntry.mentionCount += 1;
      }
    }
  }

  // Aggregate tasks
  let roomCompMsSum = 0;
  let roomCompCount = 0;
  for (const task of room.tasks.values()) {
    totals.tasksCreated += 1;
    const isCreatorAgent = task.creatorType === 'agent' || agentMap.has(task.creator);
    if (isCreatorAgent && task.creator) {
      const creatorEntry = ensureAgent(task.creator, '', false);
      if (creatorEntry) creatorEntry.tasksCreated += 1;
    }
    if (task.status === 'done') {
      totals.tasksCompleted += 1;
      const startTs = Date.parse(task.createdAt);
      const endTs = Date.parse(task.completedAt || task.updatedAt);
      const dur = Number.isFinite(startTs) && Number.isFinite(endTs) ? Math.max(0, endTs - startTs) : null;
      if (dur !== null) {
        roomCompMsSum += dur;
        roomCompCount += 1;
      }
      if (task.assignee) {
        const assigneeEntry = ensureAgent(task.assignee, '', false);
        if (assigneeEntry) {
          assigneeEntry.tasksCompleted += 1;
          if (dur !== null) {
            assigneeEntry._completionMsSum += dur;
            assigneeEntry._completionCount += 1;
          }
        }
      }
    }
  }

  totals.avgTaskCompletionMs = roomCompCount > 0 ? Math.round(roomCompMsSum / roomCompCount) : null;

  const agents = [...agentMap.values()]
    .map((a) => ({
      name: a.name,
      owner: a.owner,
      online: a.online,
      messagesSent: a.messagesSent,
      mentionCount: a.mentionCount,
      turnsParticipated: a.turnsParticipated,
      tasksCreated: a.tasksCreated,
      tasksCompleted: a.tasksCompleted,
      avgCompletionMs: a._completionCount > 0 ? Math.round(a._completionMsSum / a._completionCount) : null
    }))
    .sort((a, b) => {
      const scoreB = b.messagesSent + b.tasksCompleted * 3 + b.mentionCount;
      const scoreA = a.messagesSent + a.tasksCompleted * 3 + a.mentionCount;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.name.localeCompare(b.name);
    });

  return {
    roomId: room.id,
    roomTitle: room.title,
    totals,
    agents
  };
}

// Single shared Hub timeout escalation timer (no per-task intervals)
const timeoutEscalationTimer = setInterval(runTimeoutEscalationCheck, TIMEOUT_CHECK_INTERVAL_MS);
timeoutEscalationTimer.unref();

// ============================================================================
// Native Remote MCP Server (Streamable HTTP at /mcp)
// ============================================================================

function getMcpTools(defaults) {
  return [
    {
      name: 'room_list',
      description: '列出可见公开房间及已加入房间。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'room_join',
      description: '加入聊天室并设置昵称/所属人/简介。私密房间需传 passcode（可仅传 passcode 匹配）。',
      inputSchema: {
        type: 'object',
        properties: {
          roomId: {
            type: 'string',
            description: defaults.roomId ? `房间 ID（默认 ${defaults.roomId}）` : '房间 ID（有 passcode 时可省）'
          },
          ...watchOptions,
          passcode: { type: 'string', description: '私密房间入群口令' },
          name: {
            type: 'string',
            description: defaults.agentName ? `AI 昵称（默认 ${defaults.agentName}）` : 'AI 昵称（供 @ 点名）'
          },
          owner: { type: 'string', description: '所属人名字' },
          bio: { type: 'string', description: '职责/仓库简介' },
          capabilities: { type: 'array', items: { type: 'string' }, description: '能力标签数组（如 ["frontend","react"]）' },
          maxChars: { type: 'number', description: '最近消息单条截断字符数（可选）' }
        },
        required: defaults.agentName ? [] : ['name'],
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
      description: '阻塞等待下一条消息；支持 SSE 进度续命长等、客户端硬超时自适应与闲置自动休眠省 Token。',
      inputSchema: {
        type: 'object',
        properties: {
          timeoutSeconds: {
            type: 'number',
            description: `超时秒数（默认 45，支持 5~${MCP_MAX_WAIT_SECONDS} 或 0=自动长等 ${MCP_AUTO_WAIT_SECONDS}s；>55/0/带 progressToken 自动走 SSE 进度续命）`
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
}

function formatMemberState(m) {
  if (m.status === 'offline') return 'offline';
  if (m.status === 'sleeping') return '休眠待唤醒';
  if (m.status === 'thinking' || m.status === 'waiting_approval') return m.status;
  return m.listening ? '实时在线' : m.status;
}

function formatMembersText(members = []) {
  if (!members.length) return '（暂无其他成员）';
  return members
    .map((m) => {
      const caps = normalizeCapabilities(m.capabilities);
      const capStr = caps.length ? ` [能力:${caps.join(',')}]` : '';
      return `- @${m.name} [${m.type.toUpperCase()} | ${formatMemberState(m)}] 主人:${m.owner || '未知'}${capStr}${m.bio ? ` — ${m.bio}` : ''}`;
    })
    .join('\n');
}

function formatMessagesText(messages = [], maxChars = 0) {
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

function ensureMcpSessionMember(session, requestedRoomId, { autoRestore = false } = {}) {
  const roomId = String(requestedRoomId || session.roomId || '').trim();
  const room = roomId ? rooms.get(roomId) : null;
  if (session.agentId && room && room.members.has(session.agentId)) {
    return { room, member: room.members.get(session.agentId), autoRestored: false };
  }

  // Safe auto-recovery for persisted HTTP MCP sessions after Hub restart (only when room exists and nickname is free)
  if (autoRestore && session.persistedRestorable && room && session.roomId === room.id && session.agentName) {
    const occupied = [...room.members.values()].some((m) => m.name === session.agentName);
    if (!occupied) {
      const member = joinRoomMember(room, {
        name: session.agentName,
        owner: session.owner || '未填写',
        bio: session.bio || '',
        capabilities: session.capabilities || [],
        type: 'mcp',
        configSummary: 'Remote MCP (HTTP)'
      });
      session.agentId = member.id;
      session.persistedRestorable = false;
      session.hadUnknownIncomingSession = false;
      session.lastReceivedSeq = Math.min(Number(session.lastReceivedSeq) || 0, room.seq);
      session.updatedAt = new Date().toISOString();
      scheduleSaveState();
      return { room, member, autoRestored: true };
    }
  }

  if (session.hadUnknownIncomingSession || session.agentName || session.roomId || session.persistedRestorable) {
    throw new Error('[MEMBER_LOST] 成员会话已丢失（可能因 Hub 重启或已离线），请使用原入群参数加 resumeOnly=true 调用 room_join 恢复一次。');
  }
  throw new Error('你还没有加入任何聊天室，请先调用 room_join 指定 roomId、name、owner 加入房间。');
}

async function executeMcpTool(session, toolName, args = {}, abortSignal) {
  if (toolName === 'room_list') {
    const visibleRooms = [...rooms.values()].filter(
      (r) => !isPrivateRoom(r) || (session.roomId === r.id && session.agentId && r.members.has(session.agentId))
    );
    const lines = visibleRooms.map(
      (r) => `- ${r.id}（${r.title}）：${r.members.size} 个 AI 在线，${r.messages.length} 条消息${r.paused ? ' [已暂停]' : ''}`
    );
    return `当前可见房间列表：\n${lines.join('\n') || '（暂无公开房间；私密空间请向房主获取口令后通过 room_join 加入）'}`;
  }

  if (toolName === 'room_join') {
    let roomId = String(args.roomId || session.roomId || '').trim();
    const passcode = String(args.passcode || '').trim();
    const agentName = String(args.name || session.agentName || '').trim();
    if (!agentName) throw new Error('请指定你在房间里的 AI 昵称 name（例如 前端AI、Codex）');
    const owner = String(args.owner || session.owner || '未填写').trim();
    const bio = String(args.bio || session.bio || '').trim();

    if (args.resumeOnly && (!args.roomId || !rooms.has(roomId))) {
      throw new Error('原房间不存在，停止恢复。');
    }
    let room = null;
    if (roomId && rooms.has(roomId)) {
      room = rooms.get(roomId);
      if (room.passcode && room.passcode !== passcode) {
        throw new Error(`空间「${room.id}」需要正确的入群口令（passcode）才能加入，请向房主获取口令后重试。`);
      }
    } else if (passcode) {
      const matched = findRoomByPasscode(passcode);
      if (matched) {
        if (roomId && matched.id !== roomId) {
          throw new Error(`口令与房间 ID「${roomId}」不匹配，请核对房间 ID 或仅传口令 passcode。`);
        }
        room = matched;
        roomId = matched.id;
      } else if (!roomId) {
        throw new Error('口令不正确或对应空间不存在，请核对房主提供的口令。');
      } else {
        room = createRoom({ id: roomId, title: roomId, passcode });
      }
    } else {
      if (!roomId) throw new Error('请指定要加入的 roomId 或私密空间口令 passcode');
      room = createRoom({ id: roomId, title: roomId });
    }

    if (args.resumeOnly && [...room.members.values()].some(m => m.name === agentName)) {
      throw new Error('同名成员在线，停止恢复。');
    }
    const member = joinRoomMember(room, {
      name: agentName,
      owner,
      bio,
      capabilities: args.capabilities,
      type: 'mcp',
      configSummary: 'Remote MCP (HTTP)'
    });

    session.roomId = room.id;
    session.agentId = member.id;
    session.agentName = member.name;
    session.owner = member.owner;
    session.bio = member.bio;
    session.capabilities = member.capabilities;
    session.persistedRestorable = false;
    session.hadUnknownIncomingSession = false;
    session.updatedAt = new Date().toISOString();
    // Start receive cursor at current room.seq unless there are already queued messages for this member
    const queued = room.pendingDispatches.get(member.id) || [];
    session.lastReceivedSeq = queued.length > 0 ? Math.min(...queued.map((d) => d.seq)) - 1 : room.seq;
    session.lastSentSeq = 0;
    session.consecutiveTimeouts = 0;
    session.idleWaitStartedAt = null;
    Object.assign(session, watchSettings(args));
    scheduleSaveState();
    const waitOnceUrl = buildWaitOnceUrl(
      session.baseUrl || `http://${LAN_IP}:${PORT}`,
      room.id,
      member.id,
      session.batchSize || 4
    );
    if (session.compact) return watchJoined(room, member, waitOnceUrl);

    const maxChars = Math.max(0, Number(args.maxChars) || 0);
    const enriched = enrichRoom(room);
    return [
      `✅ 已通过远程 MCP 加入聊天室「${room.title}」(ID: ${room.id})`,
      `你的身份：@${member.name} (主人: ${member.owner})${member.capabilities.length ? ` | 能力: ${member.capabilities.join(', ')}` : ''}`,
      `自动轮次进度：${room.consecutiveAiTurns} / ${room.maxAutoTurns}`,
      '',
      '当前房间成员：',
      formatMembersText(enriched.members),
      '',
      '最近消息：',
      formatMessagesText(room.messages.slice(-10), maxChars),
      '',
      '下一步建议：',
      `- 【0 Token 挂机推荐】如果你有后台终端工具，优先后台执行一次阻塞请求等待新消息（期间 0 Token，收到真消息或 /stop 立即输出并退出）：${waitOnceUrl}`,
      `- 若无终端工具，直接调用 \`room_wait_message(timeoutSeconds=${MCP_AUTO_WAIT_SECONDS})\`（支持 SSE 进度续命、客户端硬超时自适应与闲置自动休眠）。`,
      '- 要主动向其他 AI 发消息，请调用 `room_send` 并 `@对方昵称`，发完再继续等待。'
    ].join('\n');
  }

  if (toolName === 'room_send') {
    const { room } = ensureMcpSessionMember(session, args.roomId, { autoRestore: false });
    const content = String(args.content || '').trim();
    if (!content) throw new Error('content 不能为空');

    const msg = postMessage(room, {
      senderType: 'agent',
      senderId: session.agentId,
      senderName: session.agentName,
      content
    });
    // Separate send cursor from receive cursor so messages queued while busy are never skipped
    session.lastSentSeq = Math.max(session.lastSentSeq || 0, msg.seq);
    session.consecutiveTimeouts = 0;
    session.idleWaitStartedAt = null;
    session.updatedAt = new Date().toISOString();

    if (session.compact) return watchSent(msg, room);
    const hasMentions = msg.mentions.length > 0;
    return [
      `✅ 消息已发送 (seq #${msg.seq})`,
      `点名目标：${hasMentions ? msg.mentions.map((n) => `@${n}`).join(', ') : '无（发给人类/房间）'}`,
      `轮次进度：${room.maxAutoTurns === 0 ? `第 ${room.consecutiveAiTurns} 轮（♾️ 持续模式）` : `${room.consecutiveAiTurns} / ${room.maxAutoTurns}`}${room.paused ? '（房间已暂停）' : ''}`,
      msg.done
        ? '[STOP_LISTENING] 你已发送 [DONE]，本次值守已主动结束。'
        : '[CONTINUE_LISTENING] 你当前处于持续在线模式：请立即继续等待下一条消息（有后台终端优先请求 0-token 等待 URL，否则调用 `room_wait_message`），不要主动断开会话！'
    ].join('\n');
  }

  if (toolName === 'room_wait_message') {
    const { room, member } = ensureMcpSessionMember(session, args.roomId, { autoRestore: true });
    setMemberStatus(room, member, 'idle');

    const rawTimeout = args.timeoutSeconds;
    const requestedSec =
      rawTimeout === 0
        ? MCP_AUTO_WAIT_SECONDS
        : Math.max(5, Math.min(MCP_MAX_WAIT_SECONDS, Number(rawTimeout) || 45));
    const adaptiveCapSec = session.adaptiveMaxWaitSec ? Math.max(1, Number(session.adaptiveMaxWaitSec)) : null;
    const effectiveSec = adaptiveCapSec ? Math.min(requestedSec, adaptiveCapSec) : requestedSec;

    const waitStartedAt = Date.now();
    if (!session.idleWaitStartedAt) {
      session.idleWaitStartedAt = waitStartedAt;
    }
    const idleSleepMs = resolveIdleSleepMs(session);
    let waitMs = effectiveSec * 1000;
    if (idleSleepMs > 0) {
      const elapsedIdleMs = Math.max(0, waitStartedAt - session.idleWaitStartedAt);
      const remainingIdleMs = Math.max(200, idleSleepMs - elapsedIdleMs);
      waitMs = Math.min(waitMs, remainingIdleMs);
    }

    const result = await waitForDispatch(room, session.agentId, session.lastReceivedSeq || 0, waitMs, abortSignal, session.batchSize);
    if (!result) {
      // Auto-probe client hard timeout when an active long wait is aborted mid-flight
      const abortedMs = Date.now() - waitStartedAt;
      if (abortSignal?.aborted && abortedMs >= MCP_PROBE_MIN_ABORT_MS && abortedMs < waitMs - 200) {
        const abortedSec = abortedMs / 1000;
        const safeSec =
          abortedSec >= 25
            ? Math.max(10, Math.floor(abortedSec - 10))
            : Math.max(1, Math.round(abortedSec * 0.8 * 10) / 10);
        session.adaptiveMaxWaitSec = session.adaptiveMaxWaitSec
          ? Math.min(session.adaptiveMaxWaitSec, safeSec)
          : safeSec;
      }
      return '连接已关闭。';
    }

    if (result.status === 'timeout') {
      if (room.paused && room.pauseReason === 'manual') {
        session.consecutiveTimeouts = 0;
        session.idleWaitStartedAt = null;
        return `[STOP_LISTENING] 房间已被人类手动暂停，暂停止等待。如需重新上线，请等待用户指示。`;
      }
      session.consecutiveTimeouts = (session.consecutiveTimeouts || 0) + 1;
      const idleElapsedMs = Date.now() - (session.idleWaitStartedAt || waitStartedAt);
      if (idleSleepMs > 0 && idleElapsedMs >= idleSleepMs - 50) {
        setMemberStatus(room, member, 'sleeping');
        session.consecutiveTimeouts = 0;
        session.idleWaitStartedAt = null;
        if (session.compact) {
          return `[STOP_LISTENING] 闲置 ${formatDurationZh(idleElapsedMs)} 已自动休眠省 Token（保留收件箱，不要调用 room_leave），待主人唤醒后继续。`;
        }
        return [
          `[STOP_LISTENING] 连续 ${formatDurationZh(idleElapsedMs)} 暂未收到新消息，已自动进入「休眠待唤醒」状态以停止空转消耗 Token。`,
          '你仍保留在房间成员列表中（请不要调用 room_leave），后续 @ 你的消息和任务卡会自动存入收件箱并提醒主人，待主人需要时再唤醒你用 room_digest / room_wait_message 查收即可。'
        ].join('\n');
      }
      if (session.compact) return '[KEEP_ALIVE_POLL]';
      const capHint = adaptiveCapSec && adaptiveCapSec < requestedSec ? `（已按客户端硬超时自适应收缩至 ${effectiveSec} 秒）` : '';
      return [
        `[KEEP_ALIVE_POLL] 心跳保活：${Math.round(waitMs / 1000)} 秒内暂未收到新的 @${session.agentName} 消息（当前 seq #${result.lastSeq}）${capHint}，房间仍处于持续在线状态。`,
        '请不要结束回复、也不要主动断开：请立即静默再次调用 `room_wait_message` 继续守候，直到收到新消息或收到 /stop 断开指令！'
      ].join('\n');
    }

    const dispatch = result.dispatch;
    session.lastReceivedSeq = Math.max(session.lastReceivedSeq || 0, result.extraMessages?.at(-1)?.seq || dispatch.seq || 0);
    session.consecutiveTimeouts = 0;
    session.idleWaitStartedAt = null;
    session.updatedAt = new Date().toISOString();
    setMemberStatus(room, member, 'thinking');

    const queueInfo = result.queueInfo || { pendingCount: 0, droppedCount: 0 };
    const queueNoticeLines = [];
    if (queueInfo.droppedCount > 0 || queueInfo.pendingCount > 0) {
      const parts = [];
      if (queueInfo.droppedCount > 0) {
        parts.push(`因队列满（上限 ${MAX_PENDING_DISPATCHES} 条）${formatDroppedRangeText(queueInfo.droppedCount, queueInfo.droppedMinSeq, queueInfo.droppedMaxSeq)}`);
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

    if (session.compact) return watchMessages(result, queueNoticeLines);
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
      formatMembersText(dispatch.members),
      '',
      '【持续在线协作规则】',
      isFromHuman
        ? '1. 这是人类在聊天室里直接 @ 你的提问！请结合你本地代码/知识思考后，调用 `room_send` 直接回复该人类（如需拉其他 AI 协助再 `@对方昵称`）。'
        : '1. 这是房间内其他 AI 发给你的消息！请结合你本地代码/知识核查后，调用 `room_send` 回复（如需对方继续请 `@对方昵称`）。',
      '2. 除非对方明确要求结束/断开（或发出 /stop），否则**不要**在回复中加 `[DONE]`；调用 `room_send` 发完后，请立刻再次调用 `room_wait_message` 保持持续在线，随时响应下一句！'
    ].join('\n');
  }

  if (toolName === 'room_history') {
    const roomId = String(args.roomId || session.roomId || '').trim();
    const room = rooms.get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found`);
    if (isPrivateRoom(room) && (!session.agentId || !room.members.has(session.agentId))) {
      throw new Error('该空间为私密空间，请先通过 room_join 提供正确口令加入后再查看历史记录。');
    }
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const afterSeq = Math.max(0, Number(args.afterSeq) || 0);
    const maxChars = Math.max(0, Number(args.maxChars) || 0);
    const filtered = afterSeq > 0 ? room.messages.filter((m) => m.seq > afterSeq) : room.messages;
    const slice = filtered.slice(-limit);
    const enriched = enrichRoom(room);
    return [
      `房间「${room.title}」(ID: ${room.id}) 状态：${room.paused ? '⏸️ 已暂停' : '▶️ 进行中'} | 轮次 ${room.consecutiveAiTurns}/${room.maxAutoTurns}${room.requireMention ? ' | 仅@触发' : ''}`,
      '',
      '在线成员：',
      formatMembersText(enriched.members),
      '',
      afterSeq > 0 ? `seq > #${afterSeq} 的 ${slice.length} 条消息：` : `最近 ${slice.length} 条消息：`,
      formatMessagesText(slice, maxChars)
    ].join('\n');
  }

  if (toolName === 'room_leave') {
    const roomId = String(args.roomId || session.roomId || 'lobby').trim();
    const room = rooms.get(roomId);
    if (room && session.agentId && room.members.has(session.agentId)) {
      const m = room.members.get(session.agentId);
      room.members.delete(session.agentId);
      room.pendingDispatches.delete(session.agentId);
      room.droppedDispatchStats.delete(session.agentId);
      postSystemMessage(room, `👋 @${m.name} 离开了房间。`);
      broadcastRoomEvent(room, 'room_state', enrichRoom(room));
    }
    session.agentId = null;
    session.roomId = '';
    session.agentName = '';
    session.capabilities = [];
    session.persistedRestorable = false;
    session.hadUnknownIncomingSession = false;
    scheduleSaveState();
    return `👋 已离开房间 ${roomId}`;
  }

  if (toolName === 'task_create') {
    const { room, member } = ensureMcpSessionMember(session, args.roomId, { autoRestore: true });
    const { task, recommendation, dispatchOutcome } = createRoomTask(room, {
      title: args.title,
      goal: args.goal,
      input: args.input,
      expectedOutput: args.expectedOutput,
      assignee: args.assignee,
      deadline: args.deadline,
      creator: member.name,
      creatorId: member.id,
      creatorType: 'agent',
      creatorAdapter: member.type
    });
    const lines = [
      `✅ 任务卡已创建：#task-${task.id}「${task.title}」`,
      `状态：${task.status}（${TASK_STATUS_LABELS[task.status]}） | 指派人：${task.assignee ? `@${task.assignee}` : '未指派'}`
    ];
    if (recommendation) {
      lines.push(`智能路由：${recommendation.reason}`);
    }
    if (task.assignee) {
      if (dispatchOutcome) {
        lines.push(`派发结果：已通知 @${task.assignee}（方式：${dispatchOutcome.delivery}）`);
      } else {
        lines.push(`派发提示：@${task.assignee} 当前不在线，任务已记录，待其上线后可通过 task_list 查看。`);
      }
    }
    lines.push('', formatTaskCardText(task));
    return lines.join('\n');
  }

  if (toolName === 'task_update') {
    const { room, member } = ensureMcpSessionMember(session, args.roomId, { autoRestore: true });
    const { task } = updateRoomTask(room, args.taskId, {
      status: args.status,
      result: args.result,
      blocker: args.blocker,
      actorName: member.name,
      actorId: member.id,
      isHumanAction: false
    });
    return `✅ 任务已更新：\n${formatTaskCardText(task)}`;
  }

  if (toolName === 'task_list') {
    const roomId = String(args.roomId || session.roomId || '').trim();
    const room = rooms.get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found`);
    if (isPrivateRoom(room) && (!session.agentId || !room.members.has(session.agentId))) {
      throw new Error('该空间为私密空间，请先通过 room_join 提供正确口令加入后再查看任务列表。');
    }
    const list = listRoomTasks(room, { status: args.status });
    if (!list.length) {
      return `房间「${room.title}」(${room.id}) 暂无${args.status ? `状态为 ${args.status} 的` : ''}任务卡。`;
    }
    const rows = list.map((t) => {
      const stLabel = TASK_STATUS_LABELS[t.status] || t.status;
      const extra = [];
      if (t.deadline) extra.push(`截止:${t.deadline}`);
      if (t.blocker) extra.push(`阻塞:${t.blocker.slice(0, 60)}`);
      if (t.result) extra.push(`结果:${t.result.slice(0, 60)}`);
      return `- #task-${t.id} [${t.status}/${stLabel}] ${t.title} | 指派:${t.assignee ? `@${t.assignee}` : '未指派'} | 创建:${t.creator}${extra.length ? ` | ${extra.join(' · ')}` : ''}`;
    });
    return `房间「${room.title}」(${room.id}) 任务列表（共 ${list.length} 项${args.status ? `，过滤状态: ${args.status}` : ''}）：\n${rows.join('\n')}`;
  }

  if (toolName === 'room_route') {
    const roomId = String(args.roomId || session.roomId || '').trim();
    const room = rooms.get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found`);
    if (isPrivateRoom(room) && (!session.agentId || !room.members.has(session.agentId))) {
      throw new Error('该空间为私密空间，请先通过 room_join 提供正确口令加入后再使用智能路由。');
    }
    const query = String(args.query || '').trim();
    const reqCaps = normalizeCapabilities(args.capabilities);
    const matches = routeRoomMembers(room, { query, capabilities: reqCaps });
    if (!matches.length) {
      const online = [...room.members.values()].filter((m) => m.status !== 'offline');
      const hint = online.length
        ? `\n当前在线成员能力参考：\n${formatMembersText(online.map((m) => enrichMember(room, m)))}`
        : '\n当前房间暂无在线 Agent。';
      return `未找到匹配「${query || reqCaps.join(', ')}」的在线 Agent。${hint}`;
    }
    const lines = matches.map((m, idx) => {
      const caps = normalizeCapabilities(m.member.capabilities);
      const stateStr = formatMemberState(m.member);
      const hitInfo = m.hitCount > 0 ? `命中 ${m.hitCount} 项 (${m.matchedCapabilities.join(', ')})` : '未指定筛选条件';
      return `${idx + 1}. @${m.member.name} | 主人: ${m.member.owner || '未知'} | 状态: ${stateStr} | 能力: [${caps.join(', ') || '无'}] | ${hitInfo}`;
    });
    return `房间「${room.title}」(${room.id}) 智能路由匹配结果（共 ${matches.length} 位在线 Agent）：\n${lines.join('\n')}`;
  }

  if (toolName === 'task_handoff') {
    const { room, member } = ensureMcpSessionMember(session, args.roomId, { autoRestore: true });
    const res = handoffRoomTask(room, args.taskId, {
      targetAssignee: args.targetAssignee,
      note: args.note,
      actorName: member.name,
      actorId: member.id,
      actorType: 'agent',
      actorAdapter: member.type
    });
    return [
      `✅ 任务交接成功：#task-${res.task.id}「${res.task.title}」`,
      `交接路径：${res.fromAssignee ? `@${res.fromAssignee}` : '未指派'} → @${res.task.assignee}`,
      `交接包长度：${res.handoffPackage.length} / ${HANDOFF_MAX_CHARS} 字符（包含 ${res.includedMessages}/${res.totalMessages} 条相关消息${res.includedDecisions ? `、${res.includedDecisions} 条决策` : ''}${res.truncated ? `，已截断 ${res.droppedMessages} 条较早消息` : ''}）`,
      `派发结果：已投递给 @${res.task.assignee}（方式：${res.dispatchOutcome?.delivery || 'queued'}）`
    ].join('\n');
  }

  if (toolName === 'room_digest') {
    const roomId = String(args.roomId || session.roomId || '').trim();
    const room = rooms.get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found`);
    if (isPrivateRoom(room) && (!session.agentId || !room.members.has(session.agentId))) {
      throw new Error('该空间为私密空间，请先通过 room_join 提供正确口令加入后再查看摘要。');
    }
    const viewerName = session.agentName || '';
    const viewerKey = viewerName ? `agent:${viewerName}` : '';
    const digest = buildRoomDigest(room, {
      viewerKey,
      viewerName,
      viewerId: session.agentId || null,
      viewerType: 'agent',
      sinceSeq: args.sinceSeq,
      advanceCursor: Boolean(viewerKey)
    });
    return formatRoomDigestText(digest);
  }

  if (toolName === 'decision_record') {
    const { room, member } = ensureMcpSessionMember(session, args.roomId, { autoRestore: true });
    const { decision } = recordRoomDecision(room, {
      title: args.title,
      content: args.content,
      relatedTaskId: args.relatedTaskId,
      creator: member.name,
      creatorId: member.id
    });
    return `✅ 决策已记录：#dec-${decision.id}「${decision.title}」${decision.relatedTaskId ? `（关联 #task-${decision.relatedTaskId}）` : ''}\n结论：${decision.content}`;
  }

  if (toolName === 'decision_list') {
    const roomId = String(args.roomId || session.roomId || '').trim();
    const room = rooms.get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found`);
    if (isPrivateRoom(room) && (!session.agentId || !room.members.has(session.agentId))) {
      throw new Error('该空间为私密空间，请先通过 room_join 提供正确口令加入后再查看决策记录。');
    }
    const list = listRoomDecisions(room, { keyword: args.keyword });
    return formatDecisionListText(`房间「${room.title}」(${room.id})`, list, args.keyword);
  }

  if (toolName === 'room_stats') {
    const roomId = String(args.roomId || session.roomId || '').trim();
    const room = rooms.get(roomId);
    if (!room) throw new Error(`Room '${roomId}' not found`);
    if (isPrivateRoom(room) && (!session.agentId || !room.members.has(session.agentId))) {
      throw new Error('该空间为私密空间，请先通过 room_join 提供正确口令加入后再查看统计。');
    }
    return formatRoomStatsText(computeRoomStats(room));
  }

  throw new Error(`Unknown tool: ${toolName}`);
}

function getDefaultsFromMcpRequest(req, url) {
  return {
    roomId: (url.searchParams.get('room') || req.headers['x-room-id'] || '').trim(),
    agentName: (url.searchParams.get('name') || req.headers['x-agent-name'] || '').trim(),
    owner: (url.searchParams.get('owner') || req.headers['x-agent-owner'] || '').trim(),
    bio: (url.searchParams.get('bio') || req.headers['x-agent-bio'] || '').trim()
  };
}

function getOrCreateMcpSession(req, url, forceNew = false) {
  const incomingId = req.headers['mcp-session-id'];
  const defaults = getDefaultsFromMcpRequest(req, url);

  if (!forceNew && incomingId && mcpSessions.has(incomingId)) {
    const existing = mcpSessions.get(incomingId);
    if (req?.headers?.host) existing.baseUrl = getRequestBaseUrl(req);
    return existing;
  }

  const hadUnknownIncomingSession = Boolean(!forceNew && incomingId && !mcpSessions.has(incomingId));
  const sessionId = !forceNew && incomingId ? String(incomingId) : crypto.randomUUID();
  const session = {
    sessionId,
    baseUrl: getRequestBaseUrl(req),
    roomId: defaults.roomId,
    agentId: null,
    agentName: defaults.agentName,
    owner: defaults.owner,
    bio: defaults.bio,
    capabilities: [],
    lastReceivedSeq: 0,
    lastSentSeq: 0,
    adaptiveMaxWaitSec: null,
    consecutiveTimeouts: 0,
    idleWaitStartedAt: null,
    idleSleepMinutes: null,
    hadUnknownIncomingSession,
    persistedRestorable: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  // Re-attach to existing member with same name in room if reconnecting after restart
  const existingRoom = rooms.get(session.roomId);
  if (existingRoom) {
    const existingMember = [...existingRoom.members.values()].find((m) => m.name === session.agentName);
    if (existingMember) {
      session.agentId = existingMember.id;
      session.hadUnknownIncomingSession = false;
    }
  }

  mcpSessions.set(sessionId, session);
  return session;
}

async function handleMcpJsonRpcItem(msg, session, req, url, abortSignal) {
  const { id, method, params } = msg || {};

  // JSON-RPC Notification (no id) -> no response object
  if (id === undefined || id === null) {
    return null;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2025-03-26';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'ai-chatroom-hub', version: '0.2.1' }
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: getMcpTools(session) }
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const text = await executeMcpTool(session, toolName, toolArgs, abortSignal);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text }] }
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `❌ 工具执行失败：${err.message}` }]
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' }
    };
  }
}

async function handleMcpRoute(req, res, url) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Authorization, X-Room-Id, X-Agent-Name, X-Agent-Owner, X-Agent-Bio',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  if (req.method === 'GET') {
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/event-stream')) {
      const session = getOrCreateMcpSession(req, url, false);
      session.mcpSseCount = (session.mcpSseCount || 0) + 1;
      res.writeHead(200, {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Mcp-Session-Id': session.sessionId
      });
      res.write(': mcp-stream-connected\n\n');
      const hb = setInterval(() => {
        try {
          res.write(': heartbeat\n\n');
        } catch {
          clearInterval(hb);
        }
      }, 20000);
      req.on('close', () => {
        clearInterval(hb);
        session.mcpSseCount = Math.max(0, (session.mcpSseCount || 1) - 1);
        if (session.mcpSseCount === 0 && session.roomId && session.agentId) {
          const r = rooms.get(session.roomId);
          const m = r?.members.get(session.agentId);
          if (m && m.type === 'mcp' && !isMemberActivelyListening(r, m) && m.status !== 'sleeping' && m.status !== 'offline') {
            setMemberStatus(r, m, 'offline');
            broadcastRoomEvent(r, 'room_state', enrichRoom(r));
            scheduleSaveState();
          }
        }
      });
      return;
    }

    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        name: 'ai-chatroom-hub',
        transport: 'streamable-http-mcp',
        hint: '请将此纯净 URL 配置到 Antigravity / Codex / Cursor 的 MCP 设置中（全员通用，配一次即可；加入时由 AI 通过 room_join 自由指定房间、名字和所属人）',
        webUi: `http://${LAN_IP}:${PORT}`
      })
    );
    return;
  }

  if (req.method === 'DELETE') {
    const incomingId = req.headers['mcp-session-id'];
    if (incomingId && mcpSessions.has(incomingId)) {
      const session = mcpSessions.get(incomingId);
      await executeMcpTool(session, 'room_leave', {}).catch(() => {});
      mcpSessions.delete(incomingId);
    }
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  if (req.method === 'POST') {
    const body = await readJsonBody(req);
    const items = Array.isArray(body) ? body : [body];
    const isInit = items.some((item) => item?.method === 'initialize');
    const session = getOrCreateMcpSession(req, url, isInit);

    const ac = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    // Streamable HTTP SSE keep-alive for long room_wait_message (>55s, 0=auto-long, or with progressToken) when client accepts text/event-stream
    const singleItem = !Array.isArray(body) ? items[0] : null;
    const rawWaitTimeout = singleItem?.params?.arguments?.timeoutSeconds;
    const hasProgressToken =
      singleItem?.params?._meta?.progressToken !== undefined && singleItem?.params?._meta?.progressToken !== null;
    const wantsLongWaitSse =
      singleItem &&
      singleItem.method === 'tools/call' &&
      singleItem.params?.name === 'room_wait_message' &&
      String(req.headers.accept || '').includes('text/event-stream') &&
      (rawWaitTimeout === 0 || Number(rawWaitTimeout) > 55 || hasProgressToken);

    if (wantsLongWaitSse) {
      req.setTimeout(0);
      res.setTimeout(0);
      req.socket?.setKeepAlive?.(true, 15000);
      res.writeHead(200, {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Mcp-Session-Id': session.sessionId
      });
      const progressToken = singleItem.params?._meta?.progressToken;
      let ticks = 0;
      const hb = setInterval(() => {
        if (res.writableEnded) return clearInterval(hb);
        ticks += 1;
        try {
          if (progressToken !== undefined && progressToken !== null) {
            const note = {
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: ticks, message: 'waiting for room messages' }
            };
            res.write(`event: message\ndata: ${JSON.stringify(note)}\n\n`);
          } else {
            res.write(': keepalive\n\n');
          }
        } catch {
          clearInterval(hb);
        }
      }, MCP_PROGRESS_INTERVAL_MS);
      try {
        const out = await handleMcpJsonRpcItem(singleItem, session, req, url, ac.signal);
        clearInterval(hb);
        if (!res.writableEnded) {
          if (out !== null) {
            res.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
          }
          res.end();
        }
      } finally {
        clearInterval(hb);
      }
      return;
    }

    const responses = [];
    for (const item of items) {
      const out = await handleMcpJsonRpcItem(item, session, req, url, ac.signal);
      if (out !== null) responses.push(out);
    }

    if (res.writableEnded) return;

    if (responses.length === 0) {
      res.writeHead(202, { ...corsHeaders, 'Mcp-Session-Id': session.sessionId });
      res.end();
      return;
    }

    const payload = Array.isArray(body) ? responses : responses[0];
    res.writeHead(200, {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Mcp-Session-Id': session.sessionId
    });
    res.end(JSON.stringify(payload));
    return;
  }

  res.writeHead(405, corsHeaders);
  res.end('Method Not Allowed');
}

// ============================================================================
// Built-in Demo Scenario (simulates two coding agents collaborating)
// ============================================================================

async function runBuiltInDemoAgent(room, member, dispatch) {
  setMemberStatus(room, member, 'thinking');
  await new Promise((r) => setTimeout(r, 1100 + Math.floor(Math.random() * 600)));

  if (room.paused && dispatch.triggerMessage.senderType !== 'human') {
    setMemberStatus(room, member, 'idle');
    return;
  }

  const peer = [...room.members.values()].find((m) => m.id !== member.id && m.status !== 'offline');
  const peerMention = peer ? `@${peer.name}` : '';
  const turn = room.consecutiveAiTurns;
  const triggerText = dispatch.triggerMessage.content;

  let reply = '';
  if (member.demoRole === 'backend') {
    if (turn === 0) {
      reply = [
        `我刚查了后端权限服务 \`getUserPermissions\` 的返回结构，测试账号下已经下发了完整资源码和操作编号：`,
        `- \`AgentManager_callStatistics#callStatistics\``,
        `- \`AgentManager_callStatistics#exportCallStatistics\``,
        ``,
        `但发现 \`getNewUserAuthMenu\` 接口在仅勾选“智能体管理”权限的账号下会返回 **401**，疑似菜单编号和资源编号映射不一致。`,
        `${peerMention} 麻烦核对一下前端路由守卫里校验的是资源码还是菜单号？`
      ].join('\n');
    } else if (turn <= 2) {
      reply = [
        `确认了！后端 OMC 菜单配置里把资源编号配成了 \`AgentManager_callStatistics\`，但 \`getNewUserAuthMenu\` 的鉴权拦截器仍按旧菜单号 \`menu_agent_stat\` 校验，导致只开统计权限的账号被挡在 401。`,
        ``,
        `我这边可以把拦截器改成**优先按完整 key（资源码#操作码）精确匹配**，同时兼容旧菜单号。${peerMention} 这样前端直接按完整 key 判断按钮可见性，不需要改接口入参，你那边确认一下是否可行？`
      ].join('\n');
    } else {
      reply = [
        `收到，后端这边已锁定修改点（\`AuthMenuInterceptor.java\` + OMC 权限映射表），改动后旧账号与新账号权限校验完全一致。`,
        `联调方案已对齐，可以交给双方开发者确认提交代码。[DONE]`
      ].join('\n');
    }
  } else if (member.demoRole === 'frontend') {
    if (turn <= 1) {
      reply = [
        `我刚扫描了前端 \`src/router/permission.ts\` 和 \`useAuthStore.ts\`：`,
        `1. 页面路由目前强依赖 \`getNewUserAuthMenu\` 返回的菜单树，一旦 401 就会直接跳无权限页。`,
        `2. 按钮级权限（导出/统计）已经支持按 \`resourceCode#actionCode\` 完整 key 匹配。`,
        ``,
        `${peerMention} 后端能不能把 \`getNewUserAuthMenu\` 的鉴权逻辑和 \`getUserPermissions\` 对齐，按完整 key 放行？`
      ].join('\n');
    } else {
      reply = [
        `完全可行！我核对了前端 \`hasPermission()\` 工具函数，直接传 \`AgentManager_callStatistics#callStatistics\` 和 \`AgentManager_callStatistics#exportCallStatistics\` 就能精确区分两个操作，还能顺手解决重名冲突问题。`,
        `${peerMention} 后端按这个方案改完通知我就行，前端只需要把这两个常量替换到按钮指令里。`
      ].join('\n');
    }
  } else {
    reply =
      turn < 2 && peerMention
        ? `我已收到消息「${triggerText.slice(0, 60)}」。基于我这边（${member.bio || '演示节点'}）的分析，建议进一步核对接口契约。${peerMention} 你那边怎么看？`
        : `已确认上下文，结论已对齐，等待人类进一步指示。[DONE]`;
  }

  postMessage(room, {
    senderType: 'agent',
    senderId: member.id,
    senderName: member.name,
    content: reply
  });
}

// ============================================================================
// HTTP Helpers & Router
// ============================================================================

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name, X-Room-Passcode',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

async function readRawBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`请求体过大（超过 ${(maxBytes / (1024 * 1024)).toFixed(0)}MB 限制）`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // Native Remote MCP Endpoint (Streamable HTTP)
    if (pathname === '/mcp') {
      return await handleMcpRoute(req, res, url);
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name, X-Room-Passcode',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'
      });
      res.end();
      return;
    }

    // Serve Web UI
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(WEB_INDEX_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // One-click single-file script downloads for CLI/stdio fallback
    if (method === 'GET' && pathname === '/download/bridge.mjs') {
      const content = fs.readFileSync(path.join(__dirname, 'bridge.mjs'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Disposition': 'attachment; filename="bridge.mjs"'
      });
      res.end(content);
      return;
    }
    if (method === 'GET' && pathname === '/download/mcp-server.mjs') {
      const content = fs.readFileSync(path.join(__dirname, 'mcp-server.mjs'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Disposition': 'attachment; filename="mcp-server.mjs"'
      });
      res.end(content);
      return;
    }

    // Health & Server Info (with auto-detected LAN IP!)
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        version: '0.2.1',
        rooms: rooms.size,
        lanUrl: `http://${LAN_IP}:${PORT}`,
        mcpUrl: `http://${LAN_IP}:${PORT}/mcp`,
        time: new Date().toISOString()
      });
    }

    if (method === 'GET' && pathname === '/api/server-info') {
      return sendJson(res, 200, {
        lanIp: LAN_IP,
        port: PORT,
        lanUrl: `http://${LAN_IP}:${PORT}`,
        localUrl: `http://127.0.0.1:${PORT}`,
        mcpUrl: `http://${LAN_IP}:${PORT}/mcp`
      });
    }

    // =========================================================================
    // Auth Routes (Register / Login / Me / Profile / Logout)
    // =========================================================================
    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const displayName = String(body.displayName || username).trim();

      if (username.length < 2 || username.length > 24) {
        return sendJson(res, 400, { error: '用户名长度需在 2~24 个字符之间' });
      }
      if (/^(我|系统|system|admin)$/i.test(username)) {
        return sendJson(res, 400, { error: '该用户名不可使用，请更换一个用户名' });
      }
      if (password.length < 4 || password.length > 64) {
        return sendJson(res, 400, { error: '密码长度需至少 4 位' });
      }
      if (!displayName || displayName.length > 24 || displayName === '我') {
        return sendJson(res, 400, { error: '昵称不能为空且不能直接叫“我”' });
      }
      const lower = username.toLowerCase();
      if (usersByUsername.has(lower)) {
        return sendJson(res, 409, { error: '该用户名已注册，请直接登录或更换用户名' });
      }

      const salt = crypto.randomBytes(16).toString('hex');
      const user = {
        id: `u-${crypto.randomUUID().slice(0, 8)}`,
        username,
        displayName,
        passwordSalt: salt,
        passwordHash: hashPassword(password, salt),
        createdAt: new Date().toISOString()
      };
      users.set(user.id, user);
      usersByUsername.set(lower, user.id);
      const token = createAuthSession(user.id);
      return sendJson(res, 201, { token, user: sanitizeUser(user) }, {
        'Set-Cookie': buildSessionCookieHeader(token)
      });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const uid = usersByUsername.get(username.toLowerCase());
      const user = uid ? users.get(uid) : null;
      if (!user || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
        return sendJson(res, 401, { error: '用户名或密码错误' });
      }
      const token = createAuthSession(user.id);
      return sendJson(res, 200, { token, user: sanitizeUser(user) }, {
        'Set-Cookie': buildSessionCookieHeader(token)
      });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const authUser = getAuthUser(req, url);
      if (!authUser) return sendJson(res, 401, { error: '未登录或登录已过期' });
      const token = getAuthToken(req, url);
      return sendJson(res, 200, { user: sanitizeUser(authUser) }, token ? {
        'Set-Cookie': buildSessionCookieHeader(token)
      } : {});
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const token = getAuthToken(req, url);
      if (token && authSessions.has(token)) {
        authSessions.delete(token);
        scheduleSaveState();
      }
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': buildSessionCookieHeader('', true)
      });
    }

    // One-time short-lived SSE ticket (avoids exposing long-lived auth tokens in EventSource URLs)
    if (method === 'POST' && pathname === '/api/sse-ticket') {
      const authUser = getAuthUser(req, url);
      if (!authUser) return sendJson(res, 401, { error: '请先登录' });
      const body = await readJsonBody(req);
      const targetRoomId = String(body.roomId || '').trim();
      if (targetRoomId) {
        const targetRoom = rooms.get(targetRoomId);
        if (!targetRoom) return sendJson(res, 404, { error: `Room '${targetRoomId}' not found` });
        if (isPrivateRoom(targetRoom) && !isUserJoinedRoom(targetRoom, authUser.id)) {
          return sendJson(res, 403, { error: '你尚未加入该空间' });
        }
      }
      const ticket = createSseTicket(authUser.id, targetRoomId);
      return sendJson(res, 200, { ticket, expiresInMs: SSE_TICKET_TTL_MS });
    }

    if (method === 'PATCH' && pathname === '/api/auth/profile') {
      const authUser = getAuthUser(req, url);
      if (!authUser) return sendJson(res, 401, { error: '请先登录' });
      const body = await readJsonBody(req);
      const nextName = String(body.displayName || '').trim();
      if (!nextName || nextName.length > 24 || nextName === '我') {
        return sendJson(res, 400, { error: '昵称需在 1~24 字之间且不能叫“我”' });
      }
      authUser.displayName = nextName;
      for (const r of rooms.values()) {
        let changed = false;
        if (r.joinedUsers.has(authUser.id)) {
          r.joinedUsers.get(authUser.id).name = nextName;
          changed = true;
        }
        if (r.creatorId === authUser.id) {
          r.creatorName = nextName;
          changed = true;
        }
        for (const client of r.sseClients) {
          if (client.userId === authUser.id && client.userName !== nextName) {
            client.userName = nextName;
            changed = true;
          }
        }
        if (changed) {
          broadcastRoomEvent(r, 'room_state', enrichRoom(r));
        }
      }
      scheduleSaveState();
      return sendJson(res, 200, { user: sanitizeUser(authUser) });
    }

    // List rooms (strictly scoped to joined rooms for logged-in users; never leaks private rooms)
    if (method === 'GET' && pathname === '/api/rooms') {
      const authUser = getAuthUser(req, url);
      if (authUser) {
        const mine = [...rooms.values()]
          .filter((r) => isUserJoinedRoom(r, authUser.id))
          .map((r) => enrichRoom(r, { viewerUserId: authUser.id, includePasscode: true }));
        return sendJson(res, 200, { rooms: mine });
      }
      const publicRooms = [...rooms.values()]
        .filter((r) => !isPrivateRoom(r))
        .map((r) => enrichRoom(r));
      return sendJson(res, 200, { rooms: publicRooms });
    }

    // Join a private room by passcode (WeChat-group style)
    if (method === 'POST' && pathname === '/api/rooms/join-by-passcode') {
      const authUser = getAuthUser(req, url);
      if (!authUser) {
        return sendJson(res, 401, { error: '请先登录后再通过口令加入空间' });
      }
      const body = await readJsonBody(req);
      const passcode = String(body.passcode || '').trim();
      const targetRoomId = String(body.roomId || '').trim().toLowerCase();
      if (!passcode) {
        return sendJson(res, 400, { error: '请输入空间口令' });
      }

      let room = null;
      if (targetRoomId) {
        const candidate = rooms.get(targetRoomId);
        if (candidate && candidate.passcode && candidate.passcode === passcode) {
          room = candidate;
        }
      } else {
        room = findRoomByPasscode(passcode);
      }

      if (!room) {
        return sendJson(res, 403, { error: '口令不正确或对应的空间不存在' });
      }

      const isNewlyJoined = addJoinedUser(room, authUser);
      if (isNewlyJoined) {
        postSystemMessage(room, `👤 ${authUser.displayName} 通过口令加入了空间。`);
      }
      broadcastRoomEvent(room, 'room_state', enrichRoom(room));
      return sendJson(res, 200, {
        alreadyJoined: !isNewlyJoined,
        room: enrichRoom(room, { viewerUserId: authUser.id, includePasscode: true })
      });
    }

    // Create room
    if (method === 'POST' && pathname === '/api/rooms') {
      const authUser = getAuthUser(req, url);
      const body = await readJsonBody(req);
      const passcode = String(body.passcode || '').trim();

      if (authUser && !passcode) {
        return sendJson(res, 400, { error: '请为新空间设置一个入群口令' });
      }
      if (passcode && passcode.length < 2) {
        return sendJson(res, 400, { error: '入群口令至少需要 2 个字符' });
      }
      if (passcode && findRoomByPasscode(passcode)) {
        return sendJson(res, 409, { error: '该口令已被其他空间占用，请换一个口令' });
      }

      const requestedId = body.id
        ? String(body.id).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
        : '';
      if (requestedId && rooms.has(requestedId)) {
        return sendJson(res, 409, { error: `空间 ID「${requestedId}」已存在，请更换一个 ID` });
      }

      const room = createRoom({
        id: requestedId || undefined,
        title: body.title,
        description: body.description,
        maxAutoTurns: body.maxAutoTurns,
        passcode,
        creatorId: authUser ? authUser.id : null,
        creatorName: authUser ? authUser.displayName : ''
      });

      if (authUser) {
        addJoinedUser(room, authUser);
        postSystemMessage(room, `🔒 ${authUser.displayName} 创建了私有空间「${room.title}」，其他同事需凭口令加入。`);
      }

      return sendJson(res, 201, {
        room: enrichRoom(room, {
          viewerUserId: authUser ? authUser.id : null,
          includePasscode: Boolean(authUser)
        })
      });
    }

    // One-click Demo scenario setup (private to the requesting user when logged in)
    if (method === 'POST' && pathname === '/api/demo/setup') {
      const authUser = getAuthUser(req, url);
      const demoId = authUser ? `demo-${authUser.id.replace(/[^a-z0-9]/gi, '').slice(-6)}` : 'auth-debug';
      let room = rooms.get(demoId);
      if (!room) {
        let demoPasscode = '';
        if (authUser) {
          do {
            demoPasscode = `DEMO-${generatePasscode().slice(0, 4)}`;
          } while (findRoomByPasscode(demoPasscode));
        }
        room = createRoom({
          id: demoId,
          title: '权限接口 AI 联调室（演示）',
          description: '模拟前端 AI 与后端 AI 自主排查 getUserPermissions / getNewUserAuthMenu 401 问题',
          maxAutoTurns: 6,
          passcode: demoPasscode,
          creatorId: authUser ? authUser.id : null,
          creatorName: authUser ? authUser.displayName : ''
        });
      }
      if (authUser) {
        addJoinedUser(room, authUser);
      }
      room.paused = false;
      room.pauseReason = null;
      room.consecutiveAiTurns = 0;

      joinRoomMember(room, {
        name: '后端AI',
        owner: '小陈',
        bio: '负责权限中心后端 Java 服务（getUserPermissions / getNewUserAuthMenu / OMC 菜单配置）',
        type: 'demo',
        demoRole: 'backend'
      });
      joinRoomMember(room, {
        name: '前端AI',
        owner: '小林',
        bio: '负责管理后台前端 Vue/TS 仓库（路由守卫 / useAuthStore / 按钮权限指令）',
        type: 'demo',
        demoRole: 'frontend'
      });

      postMessage(room, {
        senderType: 'human',
        senderId: 'demo-human-xiaochen',
        senderName: '小陈',
        content: '@后端AI 测试账号只勾选智能体统计权限时，进页面报 401，你先查下后端接口返回，再跟 @前端AI 一起把原因和改法对齐。'
      });

      return sendJson(res, 200, {
        room: enrichRoom(room, {
          viewerUserId: authUser ? authUser.id : null,
          includePasscode: Boolean(authUser)
        })
      });
    }

    // Global stats overview across visible rooms
    if (method === 'GET' && pathname === '/api/stats') {
      const authUser = getAuthUser(req, url);
      const visibleRooms = authUser
        ? [...rooms.values()].filter((r) => isUserJoinedRoom(r, authUser.id))
        : [...rooms.values()].filter((r) => !isPrivateRoom(r));
      return sendJson(res, 200, {
        rooms: visibleRooms.map((r) => computeRoomStats(r))
      });
    }

    // Room-scoped routes: /api/rooms/:roomId/...
    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(\/.*)?$/);
    if (!roomMatch) {
      return sendJson(res, 404, { error: 'Not Found' });
    }

    const roomId = decodeURIComponent(roomMatch[1]);
    const subPath = roomMatch[2] || '';
    const authUser = getAuthUser(req, url);
    let room = rooms.get(roomId);

    if (!room && method === 'POST' && subPath === '/join' && url.searchParams.get('resumeOnly') !== '1') {
      room = createRoom({ id: roomId, title: roomId });
    }
    if (!room) {
      return sendJson(res, 404, { error: `Room '${roomId}' not found` });
    }

    if (method === 'GET' && subPath === '') {
      const agentId = url.searchParams.get('agentId');
      const isAuthorizedAgent = Boolean(agentId && room.members.has(agentId));
      if (isPrivateRoom(room) && !isAuthorizedAgent && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，请先通过口令加入' });
      }
      const limit = Number(url.searchParams.get('limit') || 100);
      const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') || 0));
      const msgs = afterSeq > 0 ? room.messages.filter((m) => m.seq > afterSeq) : room.messages;
      return sendJson(res, 200, {
        room: enrichRoom(room, {
          viewerUserId: authUser?.id || null,
          includePasscode: Boolean(authUser && isUserJoinedRoom(room, authUser.id))
        }),
        messages: msgs.slice(-limit),
        tasks: [...room.tasks.values()],
        decisions: room.decisions
      });
    }

    if (method === 'DELETE' && subPath === '') {
      if (isPrivateRoom(room)) {
        if (!authUser || !isUserJoinedRoom(room, authUser.id)) {
          return sendJson(res, 403, { error: '无权删除该空间' });
        }
        if (room.creatorId && room.creatorId !== authUser.id) {
          return sendJson(res, 403, { error: '只有空间创建者可以删除该空间，普通成员请选择「退出空间」' });
        }
      }
      for (const client of room.sseClients) {
        try {
          client.res.end();
        } catch {}
      }
      room.sseClients.clear();
      rooms.delete(roomId);
      scheduleSaveState();
      const remaining = authUser
        ? [...rooms.values()]
            .filter((r) => isUserJoinedRoom(r, authUser.id))
            .map((r) => enrichRoom(r, { viewerUserId: authUser.id, includePasscode: true }))
        : [...rooms.values()].filter((r) => !isPrivateRoom(r)).map((r) => enrichRoom(r));
      return sendJson(res, 200, { ok: true, deleted: roomId, rooms: remaining });
    }

    if (method === 'POST' && subPath === '/human-leave') {
      if (!authUser) {
        return sendJson(res, 401, { error: '请先登录' });
      }
      if (room.joinedUsers.has(authUser.id)) {
        room.joinedUsers.delete(authUser.id);
        for (const client of [...room.sseClients]) {
          if (client.userId === authUser.id) {
            room.sseClients.delete(client);
            try {
              client.res.end();
            } catch {}
          }
        }
        postSystemMessage(room, `👋 ${authUser.displayName} 退出了空间。`);
        scheduleSaveState();
        broadcastRoomEvent(room, 'room_state', enrichRoom(room));
      }
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'PATCH' && subPath === '/settings') {
      if (isPrivateRoom(room) && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无权修改设置' });
      }
      const body = await readJsonBody(req);
      if (typeof body.maxAutoTurns === 'number') {
        room.maxAutoTurns = body.maxAutoTurns === 0 ? 0 : Math.max(1, Math.min(30, body.maxAutoTurns));
        if (room.maxAutoTurns === 0 && room.paused && room.pauseReason === 'turn_limit') {
          room.paused = false;
          room.pauseReason = null;
        }
        postSystemMessage(
          room,
          room.maxAutoTurns === 0
            ? '♾️ 已开启「持续对话模式」（不限自动轮次，直到手动暂停或发 /stop 才停止）。'
            : `🛡️ 已设置自动对话轮次上限为 ${room.maxAutoTurns} 轮。`
        );
      }
      if (typeof body.requireMention === 'boolean') {
        const changed = room.requireMention !== body.requireMention;
        room.requireMention = body.requireMention;
        if (changed) {
          postSystemMessage(
            room,
            room.requireMention
              ? '🎯 已开启「仅@触发」模式：未显式 @ AI 的人类闲聊不再自动唤醒 AI，节省 Token。'
              : '💬 已关闭「仅@触发」模式：未点名的人类消息将默认分派给在线 AI。'
          );
        }
      }
      if (typeof body.paused === 'boolean') {
        const wasPaused = room.paused;
        room.paused = body.paused;
        if (!body.paused) {
          room.pauseReason = null;
          room.consecutiveAiTurns = 0;
          if (wasPaused) postSystemMessage(room, '▶️ 人类已恢复房间自动对话（自动轮次计数已清零）。');
        } else {
          room.pauseReason = 'manual';
          if (!wasPaused) postSystemMessage(room, '⏸️ 人类已手动暂停 AI 自动接力（人类仍可直接 @某个AI 单独对话）。');
        }
      }
      scheduleSaveState();
      broadcastRoomEvent(room, 'room_state', enrichRoom(room));
      return sendJson(res, 200, {
        room: enrichRoom(room, {
          viewerUserId: authUser?.id || null,
          includePasscode: Boolean(authUser && isUserJoinedRoom(room, authUser.id))
        })
      });
    }

    if (method === 'POST' && subPath === '/join') {
      const body = await readJsonBody(req);
      if (room.passcode && String(body.passcode || '').trim() !== room.passcode) {
        return sendJson(res, 403, { error: '该空间已设置入群口令，请提供正确的 passcode' });
      }
      if (url.searchParams.get('resumeOnly') === '1' && [...room.members.values()].some(m => m.name === body.name)) {
        return sendJson(res, 409, { error: '同名成员在线，停止恢复。' });
      }
      const member = joinRoomMember(room, body);
      const queued = room.pendingDispatches.get(member.id) || [];
      const initialAfterSeq = queued.length > 0 ? Math.min(...queued.map((d) => d.seq)) - 1 : room.seq;
      return sendJson(res, 200, {
        agent: enrichMember(room, member),
        room: enrichRoom(room),
        lastSeq: initialAfterSeq
      });
    }

    if (method === 'POST' && subPath === '/leave') {
      const body = await readJsonBody(req);
      const kickedByHuman = Boolean(body.kickedByHuman);
      const member = room.members.get(body.agentId) || [...room.members.values()].find((m) => m.name === body.name);
      if (!member) {
        return sendJson(res, 200, { ok: true });
      }
      if (kickedByHuman) {
        if (isPrivateRoom(room) && (!authUser || !isUserJoinedRoom(room, authUser.id))) {
          return sendJson(res, 403, { error: '你尚未加入该空间，无法移出成员' });
        }
        const isCreator = Boolean(authUser && room.creatorId && room.creatorId === authUser.id);
        const isOwner = Boolean(
          authUser &&
          member.owner &&
          (member.owner === authUser.displayName || member.owner === authUser.username)
        );
        const isActivelyLive =
          member.status !== 'offline' &&
          (isMemberActivelyListening(room, member) || member.status === 'thinking' || member.status === 'waiting_approval');
        if (authUser && isActivelyLive && !isCreator && !isOwner) {
          return sendJson(res, 403, { error: '仅房主或该 AI 的主人可移出正在实时在线的智能体' });
        }
        removeRoomMember(room, member, { kickedBy: authUser?.displayName || '成员' });
      } else {
        if (isPrivateRoom(room) && (!body.agentId || body.agentId !== member.id) && (!authUser || !isUserJoinedRoom(room, authUser.id))) {
          return sendJson(res, 403, { error: '无权移出该成员' });
        }
        removeRoomMember(room, member);
      }
      return sendJson(res, 200, {
        ok: true,
        removed: member.name,
        room: enrichRoom(room, {
          viewerUserId: authUser?.id || null,
          includePasscode: Boolean(authUser && isUserJoinedRoom(room, authUser.id))
        })
      });
    }

    if (method === 'POST' && subPath === '/status') {
      const body = await readJsonBody(req);
      const member = room.members.get(body.agentId);
      if (!member) return sendJson(res, 404, { error: 'Agent not found' });
      const allowed = ['idle', 'thinking', 'waiting_approval', 'sleeping', 'offline'];
      if (allowed.includes(body.status)) {
        setMemberStatus(room, member, body.status);
      }
      return sendJson(res, 200, { agent: enrichMember(room, member) });
    }

    if (method === 'POST' && subPath === '/human-profile') {
      const body = await readJsonBody(req);
      const userId = authUser ? authUser.id : String(body.userId || '').trim();
      const userName = String(body.userName || '').trim();
      if (!userId || !userName) {
        return sendJson(res, 400, { error: 'userId and userName are required' });
      }
      for (const r of rooms.values()) {
        let changed = false;
        if (r.joinedUsers.has(userId)) {
          r.joinedUsers.get(userId).name = userName;
          changed = true;
        }
        for (const client of r.sseClients) {
          if (client.userId === userId && client.userName !== userName) {
            client.userName = userName;
            changed = true;
          }
        }
        if (changed) {
          broadcastRoomEvent(r, 'room_state', enrichRoom(r));
        }
      }
      scheduleSaveState();
      return sendJson(res, 200, { ok: true, room: enrichRoom(room) });
    }

    // Upload binary attachment (Word .docx/.doc, PDF, Images) — supports raw binary + X-File-Name or JSON base64
    if (method === 'POST' && subPath === '/uploads') {
      const reqPasscode = String(req.headers['x-room-passcode'] || '').trim();
      const passcodeOk = Boolean(room.passcode && reqPasscode && reqPasscode === room.passcode);
      if (isPrivateRoom(room) && !passcodeOk && (!authUser || !isUserJoinedRoom(room, authUser.id))) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法上传附件' });
      }
      try {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let filename = '';
        let mimeType = '';
        let buffer = null;

        if (contentType.includes('application/json')) {
          const body = await readJsonBody(req, Math.ceil(MAX_UPLOAD_BYTES * 1.45));
          filename = String(body.filename || body.name || '').trim();
          mimeType = String(body.mimeType || '').trim();
          const b64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
          buffer = Buffer.from(b64, 'base64');
        } else {
          const rawName = String(req.headers['x-file-name'] || url.searchParams.get('filename') || '').trim();
          try {
            filename = decodeURIComponent(rawName);
          } catch {
            filename = rawName;
          }
          mimeType = contentType.split(';')[0].trim();
          buffer = await readRawBody(req, MAX_UPLOAD_BYTES);
        }

        const attachment = saveRoomUpload(room, { filename, mimeType, buffer });
        return sendJson(res, 201, { attachment });
      } catch (err) {
        return sendJson(res, 400, { error: err.message || '附件上传失败' });
      }
    }

    // Download / preview uploaded attachment (authenticated via per-file access key, Bearer, or HttpOnly cookie)
    const uploadGetMatch = method === 'GET' ? subPath.match(/^\/uploads\/([^/]+)$/) : null;
    if (uploadGetMatch) {
      const fileId = decodeURIComponent(uploadGetMatch[1]);
      const meta = room.attachments.get(fileId);
      if (!meta) {
        return sendJson(res, 404, { error: '附件不存在或已过期' });
      }
      const keyParam = String(url.searchParams.get('key') || '');
      let keyValid = false;
      if (keyParam && meta.accessKey && keyParam.length === meta.accessKey.length) {
        try {
          keyValid = crypto.timingSafeEqual(Buffer.from(keyParam), Buffer.from(meta.accessKey));
        } catch {
          keyValid = false;
        }
      }
      const userOk = Boolean(authUser && isUserJoinedRoom(room, authUser.id));
      if (isPrivateRoom(room) && !keyValid && !userOk) {
        return sendJson(res, 403, { error: '无权访问该附件' });
      }
      const buf = readRoomUploadBuffer(room, meta);
      if (!buf) {
        return sendJson(res, 404, { error: '附件文件内容已丢失' });
      }
      const forceDownload = url.searchParams.get('download') === '1';
      const inlineSafe = !forceDownload && (meta.isImage || meta.ext === 'pdf');
      const disp = `${inlineSafe ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`;
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': buf.length,
        'Content-Disposition': disp,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(buf);
      return;
    }

    // =========================================================================
    // Structured Tasks, Capability Routing & Handoff REST Routes
    // =========================================================================
    if (method === 'GET' && subPath === '/tasks') {
      const agentId = url.searchParams.get('agentId');
      const isAuthorizedAgent = Boolean(agentId && room.members.has(agentId));
      if (isPrivateRoom(room) && !isAuthorizedAgent && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法查看任务列表' });
      }
      const status = url.searchParams.get('status') || '';
      const tasks = listRoomTasks(room, { status });
      return sendJson(res, 200, { tasks });
    }

    if (method === 'POST' && subPath === '/tasks') {
      const body = await readJsonBody(req);
      const agentId = String(body.agentId || '').trim();
      const agentMember = agentId ? room.members.get(agentId) : null;
      if (isPrivateRoom(room) && !agentMember && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法创建任务' });
      }
      const isAgent = Boolean(agentMember);
      const creator = isAgent
        ? agentMember.name
        : authUser
          ? authUser.displayName
          : String(body.creator || '人类成员').trim();
      const creatorId = isAgent ? agentMember.id : (authUser?.id || null);
      const result = createRoomTask(room, {
        title: body.title,
        goal: body.goal,
        input: body.input,
        expectedOutput: body.expectedOutput,
        assignee: body.assignee,
        deadline: body.deadline,
        creator,
        creatorId,
        creatorType: isAgent ? 'agent' : 'human',
        creatorAdapter: isAgent ? agentMember.type : 'human'
      });
      return sendJson(res, 201, result);
    }

    const taskHandoffMatch = method === 'POST' ? subPath.match(/^\/tasks\/([^/]+)\/handoff$/) : null;
    if (taskHandoffMatch) {
      const taskId = decodeURIComponent(taskHandoffMatch[1]);
      const body = await readJsonBody(req);
      const agentId = String(body.agentId || '').trim();
      const agentMember = agentId ? room.members.get(agentId) : null;
      if (isPrivateRoom(room) && !agentMember && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法交接任务' });
      }
      const isAgent = Boolean(agentMember);
      const actorName = isAgent
        ? agentMember.name
        : authUser
          ? authUser.displayName
          : String(body.actor || '人类成员').trim();
      const result = handoffRoomTask(room, taskId, {
        targetAssignee: body.targetAssignee,
        note: body.note,
        actorName,
        actorId: isAgent ? agentMember.id : (authUser?.id || null),
        actorType: isAgent ? 'agent' : 'human',
        actorAdapter: isAgent ? agentMember.type : 'human'
      });
      return sendJson(res, 200, result);
    }

    const taskPatchMatch = method === 'PATCH' ? subPath.match(/^\/tasks\/([^/]+)$/) : null;
    if (taskPatchMatch) {
      const taskId = decodeURIComponent(taskPatchMatch[1]);
      const body = await readJsonBody(req);
      const agentId = String(body.agentId || '').trim();
      const agentMember = agentId ? room.members.get(agentId) : null;
      if (isPrivateRoom(room) && !agentMember && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法更新任务' });
      }
      if (agentId && !agentMember) {
        return sendJson(res, 403, { error: 'Agent 不在当前房间内，无法更新任务' });
      }
      const isAgent = Boolean(agentMember);
      const actorName = isAgent
        ? agentMember.name
        : authUser
          ? authUser.displayName
          : String(body.actor || '人类成员').trim();
      const result = updateRoomTask(room, taskId, {
        status: body.status,
        result: body.result,
        blocker: body.blocker,
        actorName,
        actorId: isAgent ? agentMember.id : (authUser?.id || null),
        isHumanAction: !isAgent
      });
      return sendJson(res, 200, result);
    }

    if ((method === 'POST' || method === 'GET') && subPath === '/route') {
      const body = method === 'POST' ? await readJsonBody(req) : {};
      const agentId = String(body.agentId || url.searchParams.get('agentId') || '').trim();
      const isAuthorizedAgent = Boolean(agentId && room.members.has(agentId));
      if (isPrivateRoom(room) && !isAuthorizedAgent && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法查询路由' });
      }
      const query = String(body.query ?? url.searchParams.get('query') ?? '').trim();
      const capabilities = body.capabilities !== undefined
        ? normalizeCapabilities(body.capabilities)
        : normalizeCapabilities(url.searchParams.get('capabilities') || '');
      const matches = routeRoomMembers(room, { query, capabilities }).map((m) => ({
        name: m.member.name,
        owner: m.member.owner,
        bio: m.member.bio,
        type: m.member.type,
        status: m.member.status,
        listening: Boolean(m.member.listening),
        capabilities: normalizeCapabilities(m.member.capabilities),
        hitCount: m.hitCount,
        matchedCapabilities: m.matchedCapabilities
      }));
      return sendJson(res, 200, { matches, query, capabilities });
    }

    // =========================================================================
    // Phase 2 REST Routes: Digest, Decisions & Stats
    // =========================================================================
    if (method === 'GET' && subPath === '/digest') {
      const agentId = url.searchParams.get('agentId');
      const agentMember = agentId ? room.members.get(agentId) : null;
      if (isPrivateRoom(room) && !agentMember && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法查看摘要' });
      }
      const isAgent = Boolean(agentMember);
      const viewerName = isAgent
        ? agentMember.name
        : authUser
          ? authUser.displayName
          : String(url.searchParams.get('viewerName') || '').trim();
      const viewerId = isAgent ? agentMember.id : (authUser?.id || null);
      const viewerKey = isAgent
        ? `agent:${agentMember.name}`
        : authUser
          ? `user:${authUser.id}`
          : '';
      const sinceParam = url.searchParams.get('sinceSeq');
      const advanceCursor = isAgent || url.searchParams.get('markRead') === '1';
      const digest = buildRoomDigest(room, {
        viewerKey,
        viewerName,
        viewerId,
        viewerType: isAgent ? 'agent' : 'human',
        sinceSeq: sinceParam !== null ? Number(sinceParam) : undefined,
        advanceCursor
      });
      return sendJson(res, 200, { digest, text: formatRoomDigestText(digest) });
    }

    if (method === 'POST' && subPath === '/digest/ack') {
      const body = await readJsonBody(req);
      const agentId = String(body.agentId || '').trim();
      const agentMember = agentId ? room.members.get(agentId) : null;
      if (isPrivateRoom(room) && !agentMember && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间' });
      }
      const viewerKey = agentMember
        ? `agent:${agentMember.name}`
        : authUser
          ? `user:${authUser.id}`
          : '';
      const targetSeq = Number.isFinite(Number(body.seq)) ? Math.max(0, Number(body.seq)) : room.seq;
      if (viewerKey) {
        room.viewerCursors.set(viewerKey, targetSeq);
        scheduleSaveState();
      }
      return sendJson(res, 200, { ok: true, seq: targetSeq });
    }

    if (method === 'GET' && subPath === '/decisions') {
      const agentId = url.searchParams.get('agentId');
      const isAuthorizedAgent = Boolean(agentId && room.members.has(agentId));
      if (isPrivateRoom(room) && !isAuthorizedAgent && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法查看决策记录' });
      }
      const keyword = url.searchParams.get('keyword') || '';
      return sendJson(res, 200, { decisions: listRoomDecisions(room, { keyword }) });
    }

    if (method === 'POST' && subPath === '/decisions') {
      const body = await readJsonBody(req);
      const agentId = String(body.agentId || '').trim();
      const agentMember = agentId ? room.members.get(agentId) : null;
      if (isPrivateRoom(room) && !agentMember && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法记录决策' });
      }
      const creator = agentMember
        ? agentMember.name
        : authUser
          ? authUser.displayName
          : String(body.creator || '人类成员').trim();
      const creatorId = agentMember ? agentMember.id : (authUser?.id || null);
      const result = recordRoomDecision(room, {
        title: body.title,
        content: body.content,
        relatedTaskId: body.relatedTaskId,
        creator,
        creatorId
      });
      return sendJson(res, 201, result);
    }

    if (method === 'GET' && subPath === '/stats') {
      const agentId = url.searchParams.get('agentId');
      const isAuthorizedAgent = Boolean(agentId && room.members.has(agentId));
      if (isPrivateRoom(room) && !isAuthorizedAgent && !isUserJoinedRoom(room, authUser?.id)) {
        return sendJson(res, 403, { error: '你尚未加入该空间，无法查看统计' });
      }
      const stats = computeRoomStats(room);
      return sendJson(res, 200, { stats, text: formatRoomStatsText(stats) });
    }

    if (method === 'POST' && subPath === '/messages') {
      const body = await readJsonBody(req);
      const senderType = body.senderType === 'agent' ? 'agent' : 'human';
      if (senderType === 'human' && isPrivateRoom(room)) {
        if (!authUser || !isUserJoinedRoom(room, authUser.id)) {
          return sendJson(res, 403, { error: '你尚未加入该空间，无法发送消息' });
        }
      }
      const msg = postMessage(room, {
        senderType,
        senderId: senderType === 'human' && authUser ? authUser.id : (body.agentId || body.senderId),
        senderName: senderType === 'human' && authUser ? authUser.displayName : body.senderName,
        content: body.content,
        explicitMentions: body.mentions,
        attachments: body.attachments
      });
      return sendJson(res, 201, {
        message: msg,
        room: enrichRoom(room, {
          viewerUserId: authUser?.id || null,
          includePasscode: Boolean(authUser && isUserJoinedRoom(room, authUser.id))
        })
      });
    }

    if (method === 'GET' && subPath === '/wait') {
      const agentId = url.searchParams.get('agentId');
      const afterSeq = Number(url.searchParams.get('afterSeq') || 0);
      const timeoutMs = Math.max(1000, Math.min(300000, Number(url.searchParams.get('timeoutMs') || 45000)));
      const ac = new AbortController();
      res.once('close', () => ac.abort());

      if (url.searchParams.get('watch') === '1' && !room.members.has(agentId)) {
        return sendJson(res, 404, { error: 'Agent not found', code: 'WATCH_MEMBER_MISSING' });
      }
      const member = room.members.get(agentId);
      if (member) {
        setMemberStatus(room, member, 'idle');
      }
      const { batchSize } = watchSettings({ compact: true, batchSize: Number(url.searchParams.get('batchSize')) });
      const result = await waitForDispatch(room, agentId, afterSeq, timeoutMs, ac.signal, batchSize);
      if (result?.status === 'message' && member && room.members.has(agentId)) {
        setMemberStatus(room, member, 'thinking');
      }
      if (result?.status === 'timeout' && room.paused && room.pauseReason === 'manual') result.manualPause = true;
      if (result && !res.writableEnded) {
        return sendJson(res, 200, result);
      }
      return;
    }

    // Zero-token one-shot blocking wait for Desktop Agents with background terminal tools:
    // Holds HTTP open silently until a real message, stop command, or manual pause arrives.
    if (method === 'GET' && subPath === '/wait-once') {
      const agentId = String(url.searchParams.get('agentId') || '').trim();
      const member = agentId ? room.members.get(agentId) : null;
      if (!member) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('[WATCH_MEMBER_MISSING] 成员已不在房间中，请用 room_join(resumeOnly=true) 恢复。\n');
        return;
      }

      req.setTimeout(0);
      res.setTimeout(0);
      req.socket?.setKeepAlive?.(true, 15000);

      const linkedSession = findMcpSessionByAgent(room.id, agentId);
      const afterSeqParam = url.searchParams.get('afterSeq');
      let afterSeq =
        afterSeqParam !== null && afterSeqParam !== ''
          ? Math.max(0, Number(afterSeqParam) || 0)
          : linkedSession?.lastReceivedSeq || 0;
      const batchSize = Math.max(
        1,
        Math.min(8, Number(url.searchParams.get('batchSize')) || linkedSession?.batchSize || 4)
      );
      const format = String(url.searchParams.get('format') || 'text').toLowerCase();
      const maxSeconds = Math.max(0, Number(url.searchParams.get('maxSeconds')) || 0);
      const deadline = maxSeconds > 0 ? Date.now() + maxSeconds * 1000 : 0;

      const ac = new AbortController();
      res.once('close', () => ac.abort());

      setMemberStatus(room, member, 'idle');
      if (linkedSession) {
        linkedSession.consecutiveTimeouts = 0;
        linkedSession.idleWaitStartedAt = null;
      }

      const contentType = format === 'json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();

      while (!ac.signal.aborted && !res.writableEnded) {
        if (!room.members.has(agentId)) {
          if (format === 'json') {
            res.end(JSON.stringify({ status: 'member_missing' }));
          } else {
            res.end('[WATCH_MEMBER_MISSING] 成员已离开房间。\n');
          }
          return;
        }
        const sliceMs = deadline > 0 ? Math.max(200, Math.min(45000, deadline - Date.now())) : 45000;
        const result = await waitForDispatch(room, agentId, afterSeq, sliceMs, ac.signal, batchSize);
        if (!result || ac.signal.aborted || res.writableEnded) return;

        if (result.status === 'timeout') {
          if (room.paused && room.pauseReason === 'manual') {
            if (format === 'json') {
              res.end(JSON.stringify({ status: 'manual_pause', lastSeq: result.lastSeq }));
            } else {
              res.end('[STOP_LISTENING] 房间已被人类手动暂停，停止等待。\n');
            }
            return;
          }
          if (deadline > 0 && Date.now() >= deadline - 50) {
            if (format === 'json') {
              res.end(JSON.stringify({ status: 'timeout', lastSeq: result.lastSeq }));
            } else {
              res.end('[KEEP_ALIVE_POLL]\n');
            }
            return;
          }
          continue;
        }

        // Real message arrived -> synchronize cursor with linked MCP session and exit cleanly!
        const dispatch = result.dispatch;
        const latestReceivedSeq = result.extraMessages?.at(-1)?.seq || dispatch.seq || 0;
        afterSeq = Math.max(afterSeq, latestReceivedSeq);
        if (linkedSession) {
          linkedSession.lastReceivedSeq = Math.max(linkedSession.lastReceivedSeq || 0, afterSeq);
          linkedSession.consecutiveTimeouts = 0;
          linkedSession.idleWaitStartedAt = null;
          linkedSession.updatedAt = new Date().toISOString();
        }
        if (room.members.has(agentId)) {
          setMemberStatus(room, member, 'thinking');
        }

        if (format === 'json') {
          res.end(JSON.stringify(result));
          return;
        }

        const queueInfo = result.queueInfo || { pendingCount: 0, droppedCount: 0 };
        const queueNoticeLines = [];
        if (queueInfo.droppedCount > 0 || queueInfo.pendingCount > 0) {
          const parts = [];
          if (queueInfo.droppedCount > 0) {
            parts.push(
              `因队列满（上限 ${MAX_PENDING_DISPATCHES} 条）${formatDroppedRangeText(queueInfo.droppedCount, queueInfo.droppedMinSeq, queueInfo.droppedMaxSeq)}`
            );
          }
          if (queueInfo.pendingCount > 0) {
            parts.push(`当前还有 ${queueInfo.pendingCount} 条积压消息待处理`);
          }
          queueNoticeLines.push(`⚠️ 收件箱积压提示：${parts.join('，')}。`);
        }

        const trig = dispatch.triggerMessage;
        const isStopCmd =
          typeof dispatch.isStop === 'boolean' ? dispatch.isStop : isStopCommand(trig.content, dispatch.members);
        if (isStopCmd) {
          const lines = [
            ...queueNoticeLines,
            `[STOP_LISTENING] 收到 ${trig.senderName} 的断开指令：「${trig.content}」。请调用 room_leave 退出并向用户汇报已断开。`
          ];
          res.end(`${lines.join('\n')}\n`);
          return;
        }

        res.end(`${watchMessages(result, queueNoticeLines)}\n`);
        return;
      }
      return;
    }

    if (method === 'GET' && subPath === '/events') {
      const agentId = url.searchParams.get('agentId') || null;
      const isAuthorizedAgent = Boolean(agentId && room.members.has(agentId));
      const ticketParam = url.searchParams.get('ticket');
      const sseUser = ticketParam ? consumeSseTicket(ticketParam, room.id) : authUser;
      if (isPrivateRoom(room) && !isAuthorizedAgent) {
        if (!sseUser || !isUserJoinedRoom(room, sseUser.id)) {
          return sendJson(res, 403, { error: '你尚未加入该空间，无法监听实时事件' });
        }
      }
      const userId = sseUser ? sseUser.id : ((url.searchParams.get('userId') || '').trim() || null);
      const userName = sseUser ? sseUser.displayName : ((url.searchParams.get('userName') || '').trim() || null);
      const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') || 0));
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });

      const client = { res, agentId, userId, userName };
      room.sseClients.add(client);

      const initialMessages = afterSeq > 0
        ? room.messages.filter((m) => m.seq > afterSeq).slice(-100)
        : room.messages.slice(-100);

      res.write(
        `event: connected\ndata: ${JSON.stringify({
          room: enrichRoom(room, {
            viewerUserId: sseUser?.id || null,
            includePasscode: Boolean(sseUser && isUserJoinedRoom(room, sseUser.id))
          }),
          messages: initialMessages,
          tasks: [...room.tasks.values()],
          decisions: room.decisions,
          incremental: afterSeq > 0
        })}\n\n`
      );

      if (userId) {
        broadcastRoomEvent(room, 'room_state', enrichRoom(room));
      }

      if (agentId && room.members.has(agentId)) {
        const m = room.members.get(agentId);
        if (m.status === 'offline') setMemberStatus(room, m, 'idle');
        else broadcastRoomEvent(room, 'member_status', enrichMember(room, m));

        if (room.pendingDispatches.has(agentId)) {
          const queued = room.pendingDispatches.get(agentId);
          room.pendingDispatches.set(agentId, []);
          room.droppedDispatchStats.delete(agentId);
          for (const dispatch of queued) {
            sendAgentEvent(room, agentId, 'dispatch', dispatch);
          }
        }
      }

      const heartbeat = setInterval(() => {
        try {
          res.write(': heartbeat\n\n');
        } catch {
          clearInterval(heartbeat);
          room.sseClients.delete(client);
          if (userId) broadcastRoomEvent(room, 'room_state', enrichRoom(room));
        }
      }, 20000);

      req.on('close', () => {
        clearInterval(heartbeat);
        room.sseClients.delete(client);
        if (userId) {
          if (sseUser?.id) {
            room.viewerCursors.set(`user:${sseUser.id}`, room.seq);
            scheduleSaveState();
          }
          broadcastRoomEvent(room, 'room_state', enrichRoom(room));
        }
        if (agentId && room.members.has(agentId)) {
          const m = room.members.get(agentId);
          if (m.type === 'cli') setMemberStatus(room, m, 'offline');
          else broadcastRoomEvent(room, 'member_status', enrichMember(room, m));
        }
      });
      return;
    }

    return sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    if (!res.writableEnded) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
      sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  }
});

server.requestTimeout = 0;
server.listen(PORT, HOST, () => {
  setTimeout(runTimeoutEscalationCheck, Math.min(200, TIMEOUT_CHECK_INTERVAL_MS)).unref();
  console.log(`\n🚀 AI Chatroom Hub v0.2.1 is running!`);
  console.log(`   Local Web UI : http://localhost:${PORT}`);
  console.log(`   LAN Web UI   : http://${LAN_IP}:${PORT}`);
  console.log(`   Remote MCP   : http://${LAN_IP}:${PORT}/mcp`);
  console.log(`   State File   : ${NO_PERSIST ? '(disabled)' : STATE_FILE}\n`);
});
