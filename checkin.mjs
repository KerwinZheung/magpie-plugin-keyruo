// Parse a reward only from the verified bot chat. The caller is responsible for
// ensuring the message is today's successful reply and was not sent by the user.
export function parseReward({ chat, incoming, receivedAt, text }, startedAt = 0, now = Date.now()) {
  if (chat !== '@keyruobot' || incoming !== true || typeof text !== 'string' ||
      ![receivedAt, startedAt, now].every(Number.isSafeInteger) || receivedAt < startedAt || receivedAt > now) return null;
  const body = text.trim().replaceAll('\r\n', '\n');
  const m = /^签到成功[！!]\s*\+(100|300)\s*积分\s*[（(]连续\s*([1-9]\d*)\s*天[）)]\s*你的\s*\1\s*积分兑换码[：:]\s*([a-zA-Z0-9_-]{16,64})(?=\s|$)/u.exec(body);
  if (!m || body.split('积分兑换码').length !== 2) return null;
  return { points: Number(m[1]), days: Number(m[2]), code: m[3] };
}
