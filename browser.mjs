import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseReward } from './checkin.mjs';

const REDEEM = 'https://keyruo.com/redeem';
const BOT = 'https://web.telegram.org/k/#@keyruobot';
const FORM = 'form:has(input#code)';
const CHAT = '.chat.active';
const HEADER = '.topbar .chat-info';
const hash = s => createHash('sha256').update(s).digest('hex');
const root = () => join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'magpie', 'keyruo-web');
const day = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
class Notice extends Error {}
const detail = e => e instanceof Notice ? e.message : '浏览器已关闭、页面未加载或网络异常，请重新登录 Keyruo。';
const check = (ok, message) => { if (!ok) throw new Notice(message); };

// Reuse only the model key of the existing Keyruo provider on its official gateway.
export function modelKey(gateway) {
  if (gateway !== 'https://api.keyruo.com/v1') return '';
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie');
  try {
    const p = JSON.parse(readFileSync(join(dir, 'providers.json'), 'utf8')).providers?.find(p => p.id === 'keyruo');
    const key = typeof p?.key === 'string' ? p.key.trim() : '';
    if (key) return key;
  } catch { /* fall through to the key saved with an earlier browser sign-in */ }
  try {
    const auths = JSON.parse(readFileSync(join(dir, 'plugin-auth.json'), 'utf8'));
    const entry = Object.entries(auths).find(([id, value]) => id === 'keyruo' && value?.type === 'oauth' && typeof value.access === 'string' && value.access.trim());
    return entry ? entry[1].access.trim() : '';
  } catch { return ''; }
}

async function openWindow(interactive) {
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const { chromium } = await import('playwright-core');
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launchPersistentContext(join(root(), 'browser'), {
        channel, headless: !interactive, locale: 'zh-CN', viewport: { width: 1280, height: 820 },
        chromiumSandbox: true, timeout: 15000,
      });
    } catch (e) {
      if (!/not found|doesn.t exist|not installed|executable|ENOENT/i.test(e.message)) break;
    }
  }
  throw new Notice('无法打开插件专用浏览器。请确认已安装 Edge 或 Chrome，且没有其他 Keyruo 登录或签到正在运行。');
}

async function until(page, end, poll, message, signal) {
  while (Date.now() < end) {
    check(!page.isClosed() && !signal?.aborted, '已取消浏览器登录。');
    const value = await poll();
    if (value) return value;
    await delay(600, undefined, { signal });
  }
  throw new Notice(message);
}

export function isRedeem(url) {
  const u = new URL(url);
  return u.origin === 'https://keyruo.com' && /^\/redeem\/?$/.test(u.pathname);
}
export function isTelegram(url) {
  const u = new URL(url);
  return u.origin === 'https://web.telegram.org' && u.pathname === '/k/';
}

async function account(page, end, signal, preloaded = false, allowLogin = false) {
  if (!preloaded) await page.goto(REDEEM, { waitUntil: 'domcontentloaded', timeout: 30000 });
  let redirected = false;
  return until(page, end, async () => {
    const url = new URL(page.url());
    if (url.origin !== 'https://keyruo.com') return;
    if (!allowLogin && /^\/login\/?$/.test(url.pathname)) throw new Notice('Keyruo 网站登录已过期，请在 Magpie 重新登录 Keyruo 插件。');
    const menu = page.locator('button[aria-label="用户菜单"], button[aria-label="User menu" i]').first();
    if (!await menu.isVisible()) return;
    if (!isRedeem(url)) {
      if (!redirected) { redirected = true; await page.goto(REDEEM, { waitUntil: 'domcontentloaded' }); }
      return;
    }
    if (!await page.locator(`${FORM} input#code`).isVisible()) return;
    const label = (await menu.textContent({ timeout: 2500 }))?.trim();
    if (label && isRedeem(page.url())) return hash(label.replace(/\s+/g, ' '));
  }, '未检测到 Keyruo 兑换页。请重新登录并确认可以访问兑换码页面。', signal);
}

async function balance(page) {
  check(isRedeem(page.url()), '请重新登录 Keyruo。');
  const rows = await page.locator('p').allTextContents();
  for (let i = 0; i < rows.length - 1; i++) {
    const amount = /^\s*\$\s*(-?\d+(?:\.\d+)?)\s*$/.exec(rows[i].replaceAll(',', ''));
    const count = /(?:并发|Concurrency)[^\d]*(\d+)/i.exec(rows[i+1]);
    if (amount && count) return { balance: Number(amount[1]), concurrency: Number(count[1]) };
  }
  throw new Notice('已登录 Keyruo，但页面没有显示余额和并发数。');
}

async function activePeer(page) {
  if (!isTelegram(page.url())) return null;
  const chat = page.locator(CHAT);
  if (await chat.count() !== 1) return null;
  const header = chat.locator(HEADER).first();
  if (!await header.isVisible()) return null;
  const id = await header.locator('.user-title [data-peer-id], .avatar[data-peer-id], [data-peer-id]').first().getAttribute('data-peer-id', { timeout: 900 }).catch(() => null);
  return /^\d+$/.test(id || '') ? id : null;
}

async function botChat(page, end, signal, expected, preloaded = false) {
  if (!preloaded) await page.goto(BOT, { waitUntil: 'domcontentloaded', timeout: 30000 });
  let redirected = false;
  const peer = await until(page, end, async () => {
    if (!isTelegram(page.url())) return;
    const id = await activePeer(page);
    if (id && (!expected || expected === id)) return id;
    if (!redirected && await page.locator('#column-left .chatlist').first().isVisible()) {
      redirected = true;
      await page.goto(BOT, { waitUntil: 'domcontentloaded' });
    }
  }, '请在 Telegram Web 扫码后打开 @keyruobot 对话，再重新登录插件。', signal);
  // Pin the numeric peer only after checking the actual profile, never a display name or a message.
  if (!expected) {
    await page.locator(CHAT).locator(HEADER).first().click({ timeout: 3500 });
    await until(page, Math.min(end, Date.now()+12000), async () => {
      if (!isTelegram(page.url())) return false;
      const profile = page.locator('#column-right .profile-content .row:visible').filter({ hasText: /用户名|用戶名|username/i });
      return profile.locator('.row-title').filter({ hasText: /^\s*@?keyruobot\s*$/i }).first().isVisible();
    }, '未能在 Telegram 资料页核对 @keyruobot，已停止关联。请确认打开的是该机器人。', signal);
  }
  check(await activePeer(page) === peer, '当前对话已更改，已停止。');
  return peer;
}

function incoming(peer) {
  check(/^\d+$/.test(peer), '无效的 Telegram 对话。');
  return `${CHAT} .bubble.is-in:not(.forwarded):not(.is-out)[data-peer-id="${peer}"][data-mid][data-timestamp]`;
}
async function messages(page, peer) {
  check(await activePeer(page) === peer, '机器人对话不匹配，未执行签到。');
  return page.locator(incoming(peer)).evaluateAll(nodes => nodes.slice(-40).map(node => {
    const msg = node.querySelector('.message')?.cloneNode(true);
    msg?.querySelectorAll('.time,.reactions,.reply,.reply-markup').forEach(n => n.remove());
    msg?.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
    return { id: node.dataset.mid, at: Number(node.dataset.timestamp)*1000, text: msg?.textContent?.trim() || '' };
  }).filter(m => /签到成功|今日已签到|今天已签到/.test(m.text)));
}
export function findReward(items, now = Date.now()) {
  for (const item of [...items].reverse()) {
    if (!Number.isSafeInteger(item.at) || item.at > now || day(item.at) !== day(now)) continue;
    if (/今日已签到|今天已签到/.test(item.text) && !/签到成功/.test(item.text)) return { done: true };
    if (!/签到成功/.test(item.text)) continue;
    const parsed = parseReward({ chat: '@keyruobot', incoming: true, receivedAt: item.at, text: item.text }, 0, now);
    check(parsed, '今天已有签到消息，但无法安全识别兑换码，未重复签到或兑换。');
    return parsed;
  }
  return null;
}

// No passwords, cookies, Telegram messages or redemption codes in the receipt.
function receipt(accountId, peer) {
  const path = join(root(), `receipt-${hash(accountId + ':' + peer)}.json`);
  let value;
  try { value = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { check(e.code === 'ENOENT', '签到记录不可用，请先在官网核对。'); }
  return { value, save(next) {
    writeFileSync(path + '.tmp', JSON.stringify(next), { mode: 0o600 });
    renameSync(path + '.tmp', path);
    this.value = next;
  } };
}

export async function runDaily(io, record, now = Date.now) {
  const date = day(now());
  const done = { outcome: 'done', message: '今天已经签到并兑换，无需重复操作。' };
  if (record.value?.date === date && record.value.state === 'done') return done;
  check(record.value?.date !== date || record.value?.state !== 'submitting', '上次兑换结果未确认。请先在官网核对兑换记录，已停止重复提交。');
  let reward = findReward(await io.messages(), now());
  if (!reward) {
    check(record.value?.date !== date, '今天已尝试签到，未找到成功回复。请在 Telegram 核对，不重复点击。');
    const click = await io.button();
    reward = findReward(await io.messages(), now());
    if (!reward) {
      record.save({ date, state: 'clicked' });
      await click();
      reward = await io.wait();
    }
  }
  check(reward && day(now()) === date, '未收到当日回复，已停止操作。');
  if (reward.done) return { outcome: 'done', message: '机器人提示当天已签到，未执行兑换。' };
  const codeHash = hash(reward.code);
  record.save({ date, state: 'submitting', codeHash });
  const success = await io.redeem(reward.code);
  if (success === false) record.save({ date, state: 'rejected', codeHash });
  check(success === true, '未能确认兑换成功，请在官网核对。未再次点击签到。');
  record.save({ date, state: 'done', codeHash });
  return { outcome: 'claimed', message: `已签到并兑换 ${reward.points} 积分，连续签到 ${reward.days} 天。` };
}

function actions(site, tg, peer, id) {
  const read = () => messages(tg, peer);
  return {
    messages: read,
    async button() {
      const btn = tg.locator(`${incoming(peer)} .reply-markup-button:not(a), ${CHAT} .reply-keyboard.is-shown .reply-markup-button:not(a)`).filter({ hasText: /^\s*(?:✅\s*)?每日签到\s*$/u }).last();
      const toggle = tg.locator(`${CHAT} .toggle-reply-markup:not(.active):not(.hide)`).first();
      if (!await btn.isVisible() && await toggle.isVisible() && await activePeer(tg) === peer) {
        await toggle.click({ timeout: 2500 });
      }
      await btn.waitFor({ state: 'visible', timeout: 9000 }).catch(() => {});
      check(await btn.isVisible(), '未找到每日签到按钮。请在 Telegram 打开 @keyruobot，点开始并展开菜单。');
      return async () => {
        check(await activePeer(tg) === peer, '机器人对话已切换，停止签到。');
        await btn.click({ timeout: 4000 });
      };
    },
    wait: () => until(tg, Date.now()+20000, async () => findReward(await read()), '未收到机器人回复，请在 Telegram 核对，今天不会再次点击。'),
    async redeem(code) {
      const menu = site.locator('button[aria-label="用户菜单"], button[aria-label="User menu" i]').first();
      check(isRedeem(site.url()) && hash((await menu.textContent()).trim().replace(/\s+/g, ' ')) === id, 'Keyruo 账号已改变，停止兑换。');
      const form = site.locator(FORM);
      await form.locator('input#code').fill(code, { timeout: 3500 });
      check(isRedeem(site.url()), '兑换页面已切换，已停止。');
      const result = site.waitForResponse(r => r.url() === 'https://keyruo.com/api/v1/redeem' && r.request().method() === 'POST', { timeout: 15000 }).catch(() => null);
      await form.locator('button[type=submit]').click({ timeout: 3500 });
      const reply = await result;
      if (!reply) return null;
      if (!reply.ok()) return [400,401,403,422].includes(reply.status()) ? false : null;
      const ok = site.locator('h3').filter({ hasText: /兑换成功|redeem(?:ed)? successfully|redemption successful/i }).first();
      return await ok.waitFor({ state: 'visible', timeout: 6500 }).then(() => true, () => null);
    },
  };
}

export function browserMethod(gateway, services = {}) {
  return { type: 'oauth', label: '打开浏览器，关联 Keyruo 和 Telegram',
    async authorize(_values, { signal } = {}) {
      const key = (services.key || modelKey)(gateway);
      const instructions = '已打开 Keyruo 和 Telegram Web 两个标签页。请登录官网并扫码，关联时不会签到或兑换。';
      let ctx, page, tg, error, closing, loaded;
      const close = () => closing ??= ctx?.close().catch(() => {});
      try {
        check(key, '请先在 Magpie 的 Keyruo 供应商中配置官网模型 API Key，再使用浏览器关联。');
        signal?.throwIfAborted();
        ctx = await (services.open || openWindow)(true);
        signal?.addEventListener('abort', close, { once: true });
        signal?.throwIfAborted();
        page = ctx.pages()[0] || await ctx.newPage();
        tg = await ctx.newPage();
        const navigate = async (tab, url, name) => {
          try {
            const response = await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
            if (response && response.status() >= 400) throw new Error();
          } catch { throw new Notice(`${name} 页面打开失败，请检查网络后重试。`); }
        };
        loaded = Promise.all([navigate(page, REDEEM, 'Keyruo'), navigate(tg, BOT, 'Telegram Web')])
          .then(() => null, e => detail(e));
        await page.bringToFront();
      } catch (e) { error = detail(e); await close(); }
      const end = Date.now() + 300000;
      const timer = setTimeout(close, 305000);
      timer.unref?.();
      return { url: '', opened: !error, method: 'auto', instructions: error || instructions,
        async callback(_code, { signal: next } = {}) {
          next?.addEventListener('abort', close, { once: true });
          try {
            if (error) return { type: 'failed', error };
            next?.throwIfAborted();
            const failure = await loaded;
            if (failure) return { type: 'failed', error: failure };
            const id = await (services.account || account)(page, end, next || signal, true, true);
            await tg.bringToFront();
            const peer = await (services.bot || botChat)(tg, end, next || signal, undefined, true);
            check(!signal?.aborted && !next?.aborted, '授权已取消。');
            return { type: 'success', access: key, refresh: '', expires: 0, accountId: 'keyruo-web-' + id.slice(0, 12), metadata: { webMode: true, webAccount: id, botPeer: peer } };
          } catch (e) { return { type: 'failed', error: detail(e) }; }
          finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', close);
            next?.removeEventListener('abort', close);
            await close();
          }
        },
      };
    },
  };
}

export async function webOperation(meta, daily) {
  let ctx;
  try {
    check(/^[0-9a-f]{64}$/.test(meta.webAccount) && /^\d+$/.test(meta.botPeer), '请重新关联 Keyruo 与 Telegram。');
    ctx = await openWindow(false);
    const site = ctx.pages()[0] || await ctx.newPage();
    const id = await account(site, Date.now()+20000);
    check(id === meta.webAccount, 'Keyruo 登录账号已切换，请重新关联。');
    if (!daily) return await balance(site);
    const tg = await ctx.newPage();
    const peer = await botChat(tg, Date.now()+25000, undefined, meta.botPeer);
    await tg.locator(incoming(peer)).first().waitFor({ state: 'attached', timeout: 10000 });
    return await runDaily(actions(site, tg, peer, id), receipt(id, peer));
  } catch (e) {
    return daily ? { outcome: 'action_required', message: detail(e) } : { error: detail(e), windows: [] };
  } finally { await ctx?.close().catch(() => {}); }
}
