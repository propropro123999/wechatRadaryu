import { createHash, timingSafeEqual } from 'node:crypto';
import { redisCommand } from './redis-rest.js';

const DEFAULT_WEEKLY_LIMIT = 200;
const DAY = 86400000;
const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000;
const RESERVE = `local limit = tonumber(ARGV[1])
local count = tonumber(ARGV[2])
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local remaining = math.max(0, limit - used)
if count > remaining then return {0, remaining} end
if count > 0 then
  redis.call('INCRBY', KEYS[1], count)
  redis.call('EXPIREAT', KEYS[1], ARGV[3])
end
return {1, remaining - count}`;

const digest = value => createHash('sha256').update(value).digest();
const limitFrom = (value, fallback) => {
  const number = Number(value);
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(number) && number > 0 ? number : fallback;
};

export function authorizeAccess(code, env = process.env) {
  const configured = (env.TITLE_SEARCH_ACCESS_CODES || '').split(',').map(entry => entry.trim()).filter(Boolean);
  if (!configured.length) return { error: 'access_unconfigured' };
  if (typeof code !== 'string' || !code.trim() || code.length > 256) return { error: 'access_denied' };
  const fingerprint = digest(code.trim());
  const defaultLimit = limitFrom(env.TITLE_SEARCH_WEEKLY_LIMIT, DEFAULT_WEEKLY_LIMIT);
  let limit;
  for (const entry of configured) {
    const [, secret, override] = entry.match(/^(.*?)(?::(\d+))?$/);
    if (timingSafeEqual(digest(secret.trim()), fingerprint)) limit = limitFrom(override, defaultLimit);
  }
  return limit === undefined ? { error: 'access_denied' } : { limit, fingerprint: fingerprint.toString('hex') };
}

function weekWindow(now) {
  const local = new Date(now + SHANGHAI_OFFSET);
  const date = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const monday = date - (local.getUTCDay() + 6) % 7 * DAY;
  const thursday = monday + 3 * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY)) + 1;
  return {
    id: year + '-W' + String(week).padStart(2, '0'),
    expiresAt: (monday + 8 * DAY - SHANGHAI_OFFSET) / 1000
  };
}

export async function reserveQuota(access, count, now = Date.now(), env = process.env) {
  const week = weekWindow(now);
  const key = 'title-search:weekly:' + week.id + ':' + access.fingerprint;
  const result = await redisCommand(['EVAL', RESERVE, '1', key, String(access.limit), String(count), String(week.expiresAt)], env);
  if (!Array.isArray(result) || ![0, 1].includes(result[0]) ||
      !Number.isSafeInteger(result[1]) || result[1] < 0 || result[1] > access.limit) throw new Error('quota_unavailable');
  return { accepted: result[0] === 1, remaining: result[1], limit: access.limit };
}
