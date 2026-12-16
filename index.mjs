import { TelegramClient, Api } from "teleproto";
import { createHash } from "node:crypto";
import { StringSession } from "teleproto/sessions";
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_OUTPUT, applyContexts, resolveContext, withSavedWindows } from "./contexts.mjs";
import { parseReward } from "./checkin.mjs";
import { browserMethod, webOperation } from "./browser.mjs";

const browserAuth = auth => auth?.metadata?.webMode ? auth.metadata : auth?.webMode ? auth : null;

const PROVIDER = "keyruo";
const DEFAULT_GATEWAY = "https://api.keyruo.com/v1";
const SITE_API = "https://keyruo.com/api/v1";
const now = () => Date.now();
const storeDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "keyruo");
const challengePath = () => join(storeDir(), "telegram-challenge.json");
const pendingCodePath = auth => join(storeDir(), `pending-code-${authTag(auth)}.json`);
const checkinLockPath = auth => join(storeDir(), `checkin-${authTag(auth)}.lock`);
function authTag(auth) {
  const meta = auth?.metadata || {};
  const identity = String(meta.phone || meta.websiteUser || meta.telegramUser || "account");
  return createHash("sha256").update(identity.toLowerCase()).digest("hex").slice(0, 20);
}

function writePrivate(file, value) {
  mkdirSync(storeDir(), { recursive: true });
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
function readPrivate(file) { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } }
function clearPrivate(file) { try { unlinkSync(file); } catch {} }
function senderIs(message, id) { return String(message?.senderId ?? "") === String(id); }
function timeMs(message) { return message?.date instanceof Date ? message.date.getTime() : Number(message?.date || 0) * 1000; }
function beijingDay(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const item = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${item.year}-${item.month}-${item.day}`;
}

async function request(url, { token, method = "GET", body, signal } = {}) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal, redirect: "manual" });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { response, data, text };
}
function errorMessage(result) { return result.data?.detail || result.data?.message || result.data?.error?.message || result.data?.error || `HTTP ${result.response.status}`; }
function extractModels(data, url, provider, limits) {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return Object.fromEntries(list.filter(m => typeof m?.id === "string" && m.id).map(m => [m.id, {
    id: m.id, name: m.name || m.id,
    api: { id: m.id, url, npm: "@ai-sdk/openai-compatible" },
    limit: { context: resolveContext(provider, m.id, m.id, limits), output: Number(m.output) > 0 ? Number(m.output) : (limits.outputWindow || DEFAULT_OUTPUT) },
    reasoning: Boolean(m.reasoning), tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  }]));
}
function fail(message) { return { type: "failed", error: message }; }

async function websiteLogin(email, password, existingToken) {
  if (existingToken && !email && !password) {
    const result = await request(`${SITE_API}/auth/me`, { token: existingToken });
    if (result.response.ok) return { token: existingToken, user: result.data?.user || result.data?.data || result.data };
  }
  if (!email || !password) return { error: "请填写 Keyruo 网站邮箱和密码，用于签到兑换与余额查询；API Key 仅用于模型调用。" };
  const result = await request(`${SITE_API}/auth/login`, { method: "POST", body: { email, password } });
  if (!result.response.ok) return { error: `Keyruo 网站登录失败：${errorMessage(result)}` };
  const payload = result.data?.data || result.data || {};
  if (typeof payload.access_token !== "string" || !payload.access_token) return { error: "Keyruo 登录未返回 access_token；请检查账号是否需要额外验证。" };
  return { token: payload.access_token, user: payload.user || null };
}

async function authorize(values) {
  const apiId = Number(values.apiId);
  const apiHash = String(values.apiHash || "").trim();
  const phone = String(values.phone || "").trim();
  const code = String(values.phoneCode || "").trim();
  const email = String(values.email || "").trim();
  const websitePassword = String(values.websitePassword || "");
  const telegramPassword = String(values.telegramPassword || "");
  const apiKey = String(values.apiKey || "").trim();
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !phone) return fail("请填写 Telegram api_id、api_hash 和手机号；在 my.telegram.org/apps 创建自己的 API 凭据。");

  let challenge = readPrivate(challengePath());
  if (!challenge || now() - challenge.createdAt > 10 * 60_000 || challenge.apiId !== apiId || challenge.phone !== phone) challenge = null;
  if (challenge && challenge.apiHash !== apiHash) return fail("本次 Telegram 验证使用了不同的 api_hash，请重新发起登录。");
  const web = await websiteLogin(email, websitePassword, challenge?.websiteToken || values.websiteToken);
  if (web.error) return fail(web.error);
  const client = new TelegramClient(new StringSession(challenge?.session || ""), apiId, apiHash, { connectionRetries: 1, requestRetries: 1, floodSleepThreshold: 0, autoReconnect: false });
  try {
    await client.connect();
    if (!challenge) {
      const sent = await client.sendCode({ apiId, apiHash }, phone);
      writePrivate(challengePath(), { apiId, apiHash, phone, phoneCodeHash: sent.phoneCodeHash, session: client.session.save(), websiteToken: web.token, websiteUser: web.user?.email || email, apiKey, createdAt: now() });
      return fail("已向 Telegram 发送登录验证码。重新登录 Keyruo，保持其他字段相同，填入验证码后提交。");
    }
    if (!code) return fail("请输入 Telegram 登录验证码后再次提交。");
    try {
      const signed = await client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash: challenge.phoneCodeHash, phoneCode: code }));
      if (signed?.className === "auth.AuthorizationSignUpRequired") return fail("此 Telegram 号码尚未完成账号注册，暂不能用来自动签到。请先在官方 Telegram 客户端完成注册。");
    } catch (error) {
      if (error?.errorMessage === "SESSION_PASSWORD_NEEDED") {
        if (!telegramPassword) return fail("Telegram 已启用两步验证，请填写 Telegram 两步验证密码后再次提交。");
        await client.signInWithPassword({ apiId, apiHash }, { password: async () => telegramPassword });
      } else if (/PHONE_CODE_INVALID|PHONE_CODE_EXPIRED/.test(String(error?.errorMessage || error?.message))) {
        return fail("Telegram 验证码无效或过期，请重新发起登录。");
      } else throw error;
    }
    const me = await client.getMe();
    const metadata = {
      apiId, apiHash, phone, telegramSession: client.session.save(), websiteToken: web.token,
      websiteUser: challenge.websiteUser || web.user?.email || email,
      telegramUser: me?.username || me?.firstName || "Telegram user",
    };
    clearPrivate(challengePath());
    return {
      type: "success", key: apiKey || challenge.apiKey || "", metadata,
      // Magpie combines authorize() inputs with returned metadata. Explicitly erase
      // short-lived secrets from that merge; retain only the Telegram auth session.
      apiId: undefined, apiHash: undefined, phone: undefined, phoneCode: undefined,
      telegramPassword: undefined, websitePassword: undefined, websiteToken: undefined, email: undefined,
    };
  } catch (error) {
    return fail(`Keyruo 登录失败：${String(error?.errorMessage || error?.message || error).slice(0, 180)}`);
  } finally { await client.disconnect().catch(() => {}); }
}

async function getProfile(token) {
  const result = await request(`${SITE_API}/auth/me`, { token });
  if (!result.response.ok) throw new Error(`Keyruo 登录过期或账户资料查询失败：${errorMessage(result)}`);
  const value = result.data?.data || result.data || {};
  return value.user || value;
}
async function redeemCode(token, code) {
  const result = await request(`${SITE_API}/redeem`, { method: "POST", token, body: { code } });
  if (!result.response.ok) throw new Error(`兑换码提交失败：${errorMessage(result)}`);
  return result.data?.data || result.data || {};
}
async function newestMessage(client, bot, botId, after, test) {
  const messages = await client.getMessages(bot, { limit: 20 });
  return messages.find(m => !m.out && senderIs(m, botId) && timeMs(m) >= after && test(m)) || null;
}
async function waitFor(client, bot, botId, after, test, timeout = 20_000) {
  const end = now() + timeout;
  while (now() < end) {
    const message = await newestMessage(client, bot, botId, after, test);
    if (message) return message;
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  return null;
}

async function doCheckin(auth) {
  const meta = auth?.metadata || {};
  if (!meta.telegramSession || !meta.apiId || !meta.apiHash) return { outcome: "failed", message: `请先运行 magpie plugin login ${PROVIDER}，授权 Telegram 和 Keyruo 网站账号。` };
  if (!meta.websiteToken) return { outcome: "failed", message: "没有 Keyruo 网站登录态；请重新登录插件以启用兑换及余额查询。" };
  const client = new TelegramClient(new StringSession(meta.telegramSession), meta.apiId, meta.apiHash, { connectionRetries: 1, requestRetries: 1, floodSleepThreshold: 0, autoReconnect: false });
  const codePath = pendingCodePath(auth);
  const lockPath = checkinLockPath(auth);
  try {
    writeFileSync(lockPath, String(now()), { flag: "wx", mode: 0o600 });
  } catch {
    let started = NaN;
    try { started = Number(readFileSync(lockPath, "utf8")); } catch {}
    if (Number.isFinite(started) && now() - started > 15 * 60_000) {
      clearPrivate(lockPath);
      try { writeFileSync(lockPath, String(now()), { flag: "wx", mode: 0o600 }); }
      catch { return { outcome: "failed", message: "Keyruo 此账户的签到/兑换正在执行，未启动第二个任务。" }; }
    } else return { outcome: "failed", message: "Keyruo 此账户的签到/兑换正在执行，未启动第二个任务。" };
  }
  const pending = readPrivate(codePath);
  try {
    await client.connect();
    if (!await client.checkAuthorization()) return { outcome: "failed", message: "Telegram 登录已失效，请重新授权 Keyruo 插件。" };
    const bot = await client.getEntity("@keyruobot");
    if (!bot?.bot || String(bot.username || "").toLowerCase() !== "keyruobot") return { outcome: "failed", message: "机器人身份校验失败，已停止。" };
    const startedAt = now();
    const previous = await client.getMessages(bot, { limit: 20 });
    const today = beijingDay();
    const completed = previous.find(m => !m.out && senderIs(m, bot.id) && /签到成功/.test(m.message || "") && beijingDay(new Date(timeMs(m))) === today);
    let reward;
    let newlyClaimed = false;
    if (pending?.code && pending.date === today) reward = pending;
    else if (completed) {
      reward = parseReward({ chat: "@keyruobot", incoming: true, receivedAt: timeMs(completed), text: completed.message }, timeMs(completed) - 1, now());
      if (!reward) return { outcome: "done", message: "今天已签到；现有消息无法安全提取兑换码，未重复签到或提交兑换。" };
      reward.date = today;
      writePrivate(codePath, reward);
    } else {
      let buttonMessage = previous.find(m => !m.out && senderIs(m, bot.id) && (m.buttons || []).some(row => row.some(b => /每日签到/.test(String(b.text || "")))));
      if (!buttonMessage) {
        await client.sendMessage(bot, { message: "/start" });
        buttonMessage = await waitFor(client, bot, bot.id, startedAt, m => (m.buttons || []).some(row => row.some(b => /每日签到/.test(String(b.text || "")))), 15_000);
      }
      if (!buttonMessage) return { outcome: "failed", message: "未找到 @keyruobot 的“每日签到”按钮；没有执行签到。" };
      const row = buttonMessage.buttons.findIndex(items => items.some(b => /每日签到/.test(String(b.text || ""))));
      const col = buttonMessage.buttons[row].findIndex(b => /每日签到/.test(String(b.text || "")));
      await buttonMessage.click({ i: row, j: col });
      newlyClaimed = true;
      const reply = await waitFor(client, bot, bot.id, startedAt, m => /签到成功/.test(m.message || ""), 25_000);
      if (!reply) return { outcome: "failed", message: "已触发签到按钮，但没有收到签到成功消息；请检查 Telegram 后再试。" };
      reward = parseReward({ chat: "@keyruobot", incoming: true, receivedAt: timeMs(reply), text: reply.message }, startedAt, now());
      if (!reward) return { outcome: "failed", message: "收到签到响应但格式不匹配；没有提交兑换码。" };
      reward.date = today;
      writePrivate(codePath, reward);
    }
    let redemption;
    try { redemption = await redeemCode(meta.websiteToken, reward.code); }
    catch (error) { return { outcome: "failed", message: `已取得今日 ${reward.points} 积分兑换码，但自动兑换未成功；兑换码保留在本机待重试。${String(error.message).slice(0, 120)}` }; }
    clearPrivate(codePath);
    const profile = await getProfile(meta.websiteToken).catch(() => null);
    const balance = Number(redemption.new_balance ?? redemption.balance ?? profile?.balance);
    const balanceText = Number.isFinite(balance) ? `，当前余额 $${balance.toFixed(2)}` : "，请在 Keyruo 页面确认最新余额";
    return { outcome: newlyClaimed ? "claimed" : "done", message: `Keyruo 连续签到 ${reward.days} 天，获得 ${reward.points} 积分并已兑换${balanceText}。` };
  } catch (error) {
    const detail = String(error?.errorMessage || error?.message || error);
    return { outcome: "failed", message: /FLOOD_WAIT/.test(detail) ? "Telegram 请求受限，请稍后重试。" : `Keyruo 签到失败：${detail.slice(0, 160)}` };
  } finally {
    await client.disconnect().catch(() => {});
    clearPrivate(lockPath);
  }
}

const DAILY_ACTION = { id: "daily-redeem", label: "签到并兑换今日积分", confirm: "将获取今日签到码并提交到当前 Keyruo 账户，兑换后该码即失效。" };

async function dailyCheckin(getAuth) {
  const auth = await getAuth();
  const web = browserAuth(auth);
  return web ? webOperation(web, true) : doCheckin(auth);
}

async function usage(getAuth) {
  const auth = await getAuth();
  const web = browserAuth(auth);
  if (!web && !auth?.metadata?.websiteToken) return { error: "未登录 Keyruo 网站账号", windows: [] };
  try {
    const user = web ? await webOperation(web, false) : await getProfile(auth.metadata.websiteToken);
    if (user.error) return user;
    const balance = Number(user.balance), concurrency = Number(user.concurrency);
    return { plan: "Keyruo", ...(web ? { actions: [DAILY_ACTION] } : {}), ...(Number.isFinite(balance) ? { balance: `$${balance.toFixed(2)}` } : {}), windows: [
      ...(Number.isFinite(balance) ? [{ name: "账户余额", balance, unit: "USD" }] : []),
      ...(Number.isFinite(concurrency) ? [{ name: "并发数", display: String(concurrency), aside: true }] : []),
      { name: "每日签到", display: "Telegram @keyruobot 自动签到并兑换", aside: true },
    ] };
  } catch (error) { return { error: error.message, windows: [] }; }
}

export const KeyruoPlugin = async (_input = {}, options = {}) => {
  const gateway = new URL(options.baseUrl || DEFAULT_GATEWAY).href.replace(/\/+$/, "");
  const siteApi = new URL(options.siteApi || SITE_API).href.replace(/\/+$/, "");
  const limits = { contextWindow: options.contextWindow, outputWindow: options.outputWindow, contexts: options.contexts };
  return {
    async config(config) {
      config.provider ??= {};
      const provider = withSavedWindows(config.provider[PROVIDER] || {}, PROVIDER);
      const id = "gpt-6.3-astra";
      const fallback = { [id]: { id, name: "GPT-6.3 Astra", api: { id, url: gateway, npm: "@ai-sdk/openai-compatible" }, limit: { context: resolveContext(provider, id, id, limits), output: DEFAULT_OUTPUT }, reasoning: true, tool_call: true, modalities: { input: ["text", "image"], output: ["text"] } } };
      const models = applyContexts(provider, { ...fallback, ...(provider.models || {}) }, limits);
      config.provider[PROVIDER] = { ...provider, name: "Keyruo", npm: "@ai-sdk/openai-compatible", api: gateway, models };
    },
    auth: {
      provider: PROVIDER,
      icon: "🎁",
      methods: options.manualLogin !== true ? [browserMethod(gateway)] : [browserMethod(gateway), { type: "api", label: "高级：Telegram 协议直连（手动配置）", prompts: [
        { type: "password", key: "apiKey", message: "Keyruo API Key（模型调用，已有 key 可留空）" },
        { type: "text", key: "email", message: "Keyruo 网站邮箱" },
        { type: "password", key: "websitePassword", message: "Keyruo 网站密码（首次登录后可留空复用保存会话）" },
        { type: "password", key: "websiteToken", message: "Keyruo 网站现有登录 token（可选）" },
        { type: "text", key: "apiId", message: "Telegram api_id（my.telegram.org/apps）" },
        { type: "password", key: "apiHash", message: "Telegram api_hash" },
        { type: "text", key: "phone", message: "Telegram 手机号（含国家区号）" },
        { type: "password", key: "phoneCode", message: "Telegram 登录验证码（首轮留空）" },
        { type: "password", key: "telegramPassword", message: "Telegram 两步验证密码（如已启用）" },
      ], async authorize(values) { return authorize(values || {}); } }],
      checkin: dailyCheckin,
      async action(getAuth, _provider, { id } = {}) {
        if (id !== DAILY_ACTION.id) throw new Error("未知 Keyruo 操作");
        const auth = await getAuth();
        if (!browserAuth(auth)) throw new Error("请先关联 Keyruo 和 Telegram Web。");
        const result = await dailyCheckin(async () => auth);
        if (!["claimed", "done"].includes(result.outcome)) throw new Error(result.message);
        return { message: result.message };
      },
      async usage(getAuth) { return usage(getAuth); },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        provider = withSavedWindows(provider, PROVIDER);
        const key = auth?.key || auth?.apiKey || (browserAuth(auth) && gateway === DEFAULT_GATEWAY ? auth?.access : undefined);
        const fallback = () => applyContexts(provider, provider.models, limits);
        if (!key) return fallback();
        try {
          const result = await request(`${gateway}/models`, { token: key, signal });
          if (!result.response.ok) return fallback();
          const models = extractModels(result.data, gateway, provider, limits);
          return Object.keys(models).length ? models : fallback();
        } catch { return fallback(); }
      },
    },
  };
};
