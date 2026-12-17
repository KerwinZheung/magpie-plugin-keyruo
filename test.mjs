import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyruoPlugin } from "./index.mjs";
import { parseReward } from "./checkin.mjs";
import { browserMethod, modelKey, isRedeem, isTelegram, runDaily, findReward } from "./browser.mjs";

function flow() {
  const calls = [];
  const record = { save(v) { this.value = v; } };
  const io = {
    messages: async () => [],
    button: async () => async () => { calls.push("click"); },
    wait: async () => ({ points: 100, days: 1, code }),
    redeem: async value => { assert.equal(value, code); calls.push("redeem"); return true; },
  };
  return { io, record, calls };
}

test("first method has no form and authorizes site then bot without claiming", async () => {
  const methods = (await KeyruoPlugin()).auth.methods;
  assert.equal(methods.length, 1);
  const first = methods[0];
  assert.equal(first.type, "oauth");
  assert.equal(first.prompts?.length ?? 0, 0);
  const calls = [];
  const method = browserMethod("https://api.keyruo.com/v1", {
    key: () => "model-only",
    open: async visible => {
      assert.equal(visible, true);
      const tab = name => ({ goto: async url => { calls.push(url); }, bringToFront: async () => calls.push(name) });
      return { pages: () => [tab("site-front")], newPage: async () => tab("tg-front"), close: async () => calls.push("close") };
    },
    account: async () => { calls.push("web"); return "a".repeat(64); },
    bot: async () => { calls.push("bot"); return "12345"; },
  });
  const auth = await method.authorize();
  assert.equal(auth.method, "auto");
  assert.equal(auth.opened, true);
  assert.deepEqual(calls, ["https://keyruo.com/redeem", "https://web.telegram.org/k/#@keyruobot", "site-front"]);
  calls.length = 0;
  const result = await auth.callback();
  assert.equal(result.type, "success");
  assert.deepEqual(Object.keys(result.metadata).sort(), ["botPeer", "webAccount", "webMode"]);
  assert.deepEqual(calls, ["web", "tg-front", "bot", "close"]);
});

test("cancel, missing model key and unverified bot fail without exposing diagnostic details", async () => {
  const abort = new AbortController();
  abort.abort();
  let opened = 0;
  const tab = { goto: async () => {}, bringToFront: async () => {} };
  let verified = 0;
  const services = { key: () => "model-only", open: async () => { opened++; return { pages: () => [tab], newPage: async () => tab, close: async () => {} }; }, account: async () => "a".repeat(64), bot: async () => { verified++; throw new Error("private details"); } };
  const cancel = await browserMethod("", services).authorize({}, { signal: abort.signal });
  assert.equal((await cancel.callback()).type, "failed");
  const missing = await browserMethod("", { ...services, key: () => "" }).authorize();
  assert.equal((await missing.callback()).type, "failed");
  assert.equal(opened, 0);
  const result = await (await browserMethod("", services).authorize()).callback();
  assert.equal(result.type, "failed");
  assert.doesNotMatch(result.error, /private details/);
  assert.equal(verified, 1);
});

test("a Telegram navigation failure reports the right site and closes the login window", async () => {
  let closed = 0;
  const tab = { goto: async () => {}, bringToFront: async () => {} };
  const login = await browserMethod("", {
    key: () => "model-only",
    open: async () => ({ pages: () => [tab], newPage: async () => ({ goto: async () => { throw new Error("network"); } }), close: async () => { closed++; } }),
  }).authorize();
  const result = await login.callback();
  assert.equal(result.type, "failed");
  assert.match(result.error, /Telegram Web/);
  assert.equal(closed, 1);
});

test("modelKey reads the current provider schema and falls back to a saved browser sign-in", () => {
  const root = mkdtempSync(join(tmpdir(), "keyruo-key-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  mkdirSync(join(root, "magpie"), { recursive: true });
  const write = (providers, auths) => {
    writeFileSync(join(root, "magpie", "providers.json"), JSON.stringify({ providers }));
    if (auths) writeFileSync(join(root, "magpie", "plugin-auth.json"), JSON.stringify(auths));
  };
  try {
    write([{ id: "keyruo", key: "  current-key  " }]);
    assert.equal(modelKey("https://api.keyruo.com/v1"), "current-key");
    write([{ id: "keyruo", key: "" }], { keyruo: { type: "oauth", access: "  saved-key  " } });
    assert.equal(modelKey("https://api.keyruo.com/v1"), "saved-key");
    assert.equal(modelKey("https://example.test/v1"), "");
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the official web origins and correct pages are accepted", () => {
  assert.ok(isRedeem("https://keyruo.com/redeem"));
  assert.ok(isTelegram("https://web.telegram.org/k/#@keyruobot"));
  assert.ok(!isTelegram("https://web.telegram.org.example.test/k/"));
  assert.ok(!isRedeem("http://keyruo.com/redeem"));
  assert.ok(!isRedeem("https://keyruo.com/login"));
});

test("daily hook clicks once and never stores the code in receipts", async () => {
  const { io, record, calls } = flow();
  assert.equal((await runDaily(io, record, () => now)).outcome, "claimed");
  assert.equal((await runDaily(io, record, () => now)).outcome, "done");
  assert.deepEqual(calls, ["click", "redeem"]);
  assert.ok(!JSON.stringify(record).includes(code));
});

test("a same-day bot response can be recovered without another click", async () => {
  const { io, record, calls } = flow();
  io.messages = async () => [{ at: now, text: message }];
  assert.equal((await runDaily(io, record, () => now)).outcome, "claimed");
  assert.deepEqual(calls, ["redeem"]);
  assert.equal(findReward([{ at: now - 86400000, text: message }], now), null);
  assert.throws(() => findReward([{ at: now, text: "签到成功！未知格式" }], now));
});

test("unknown redeem result and missing bot reply stop duplicate attempts", async () => {
  for (const stage of ["wait", "redeem"]) {
    const { io, record, calls } = flow();
    io[stage] = async () => { throw new Error("timeout"); };
    await assert.rejects(runDaily(io, record, () => now));
    await assert.rejects(runDaily(io, record, () => now));
    assert.deepEqual(calls, ["click"]);
  }
});

const now = Date.now();
const code = "TestOnly".repeat(4);
const message = `签到成功！+100 积分（连续 1 天）\n你的 100 积分兑换码：\n${code}\n登录 Keyruo 官网兑换`;

test("parse verified bot success and allow same-day redemption recovery", () => {
  assert.deepEqual(parseReward({ chat: "@keyruobot", incoming: true, receivedAt: now, text: message }, now, now), { points: 100, days: 1, code });
  assert.equal(parseReward({ chat: "@keyruobot", incoming: true, receivedAt: now, text: message.replaceAll("100", "300").replace("1 天", "3 天") }, now, now).points, 300);
  assert.equal(parseReward({ chat: "@keyruobot", incoming: true, receivedAt: now - 5 * 60 * 60_000, text: message }, now - 5 * 60 * 60_000 - 1, now).code, code, "same-day recovery should not depend on a short message age window");
  for (const bad of [
    { chat: "@notkeyruobot" }, { incoming: false }, { receivedAt: now - 1 },
    { receivedAt: now + 1 }, { receivedAt: now - 2 * 24 * 60 * 60_000 },
    { text: message.replace("成功", "失败") },
    { text: message.replace("你的 100", "你的 300") },
    { text: `${message}\n${message}` },
  ]) assert.equal(parseReward({ chat: "@keyruobot", incoming: true, receivedAt: now, text: message, ...bad }, now, now), null);
});

test("Magpie plugin preserves existing provider settings and context", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const config = { provider: { keyruo: { key: "DO_NOT_PRINT", contexts: { "*": 300000 }, models: { "gpt-6.1-sol": { id: "gpt-6.1-sol", limit: { context: 300000 } } } } } };
  await plugin.config(config);
  assert.equal(config.provider.keyruo.key, "DO_NOT_PRINT");
  assert.deepEqual(config.provider.keyruo.contexts, { "*": 300000 });
  assert.equal(config.provider.keyruo.models["gpt-6.1-sol"].limit.context, 300000);
  assert.equal(config.provider.keyruo.models["gpt-6.3-astra"].limit.context, 300000);
  assert.equal(config.provider.keyruo.api, "https://api.keyruo.com/v1");
  assert.equal(typeof plugin.auth.checkin, "function");
  assert.equal(typeof plugin.auth.usage, "function");
});

test("config hook updates stale model windows from provider-wide and per-model settings", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const config = { provider: { keyruo: {
    contexts: { "*": 300000, "gpt-6.1-sol": 1000000 },
    models: {
      "gpt-6.1-sol": { id: "gpt-6.1-sol", limit: { context: 200000, output: 64000 } },
      "gpt-6.3-astra": { id: "gpt-6.3-astra", limit: { context: 200000 } },
    },
  } } };
  await plugin.config(config);
  assert.equal(config.provider.keyruo.models["gpt-6.1-sol"].limit.context, 1000000);
  assert.equal(config.provider.keyruo.models["gpt-6.1-sol"].limit.output, 64000);
  assert.equal(config.provider.keyruo.models["gpt-6.3-astra"].limit.context, 300000);
});

test("provider.models refreshes stale windows when no key or the vendor list fails", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const oldModels = () => ({
    "gpt-6.3-astra": { id: "gpt-6.3-astra", limit: { context: 200000, output: 32000 } },
    "gpt-6.1-sol": { id: "gpt-6.1-sol", limit: { context: 200000, output: 32000 } },
  });
  const contexts = { "*": 300000, "gpt-6.1-sol": 1000000 };

  const noKeyInput = { models: oldModels(), contexts };
  const noKey = await plugin.provider.models(noKeyInput, { auth: {} });
  assert.equal(noKey, noKeyInput.models, "fallback must keep the list identity for Magpie");
  assert.equal(noKey["gpt-6.3-astra"].limit.context, 300000);
  assert.equal(noKey["gpt-6.1-sol"].limit.context, 1000000);
  assert.equal(noKey["gpt-6.3-astra"].limit.output, 32000);

  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response("upstream error", { status: 502 });
  try {
    const failedInput = { models: oldModels(), contexts };
    const failed = await plugin.provider.models(failedInput, { auth: { key: "fake-only" } });
    assert.equal(failed, failedInput.models, "failed refresh must keep the list identity for Magpie");
    assert.equal(failed["gpt-6.3-astra"].limit.context, 300000);
    assert.equal(failed["gpt-6.1-sol"].limit.context, 1000000);
  } finally { globalThis.fetch = previous; }
});

test("saved provider contexts are read when the host omits them from the hook input", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyruo-context-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  mkdirSync(join(root, "magpie"), { recursive: true });
  writeFileSync(join(root, "magpie", "providers.json"), JSON.stringify({
    providers: [{ id: "keyruo", contexts: { "*": 300000, "gpt-6.1-sol": 1000000 } }],
  }));
  try {
    const plugin = await KeyruoPlugin({}, {});
    const config = { provider: { keyruo: { models: { "gpt-6.3-astra": { id: "gpt-6.3-astra", limit: { context: 200000 } } } } } };
    await plugin.config(config);
    assert.equal(config.provider.keyruo.models["gpt-6.3-astra"].limit.context, 300000);

    const input = { models: {
      "gpt-6.3-astra": { id: "gpt-6.3-astra", limit: { context: 200000 } },
      "gpt-6.1-sol": { id: "gpt-6.1-sol", limit: { context: 200000 } },
    } };
    const result = await plugin.provider.models(input, { auth: {} });
    assert.equal(result, input.models);
    assert.equal(result["gpt-6.3-astra"].limit.context, 300000);
    assert.equal(result["gpt-6.1-sol"].limit.context, 1000000);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("dynamic models honor individual model window before provider-wide window", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const previous = globalThis.fetch;
  globalThis.fetch = async url => new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.3-astra" }] }), { status: 200 });
  try {
    const result = await plugin.provider.models({ models: {}, contexts: { "*": 300000 } }, { auth: { key: "fake-only" } });
    assert.equal(result["gpt-6.1-sol"].limit.context, 300000);
    const configured = await plugin.provider.models({ contexts: { "gpt-6.1-sol": 1000000, "*": 300000 } }, { auth: { key: "fake-only" } });
    assert.equal(configured["gpt-6.1-sol"].limit.context, 1000000);
    assert.equal(configured["gpt-6.3-astra"].limit.context, 300000);
  } finally { globalThis.fetch = previous; }
});

test("usage reads balance and concurrency without exposing account fields", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const previous = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.match(String(url), /\/auth\/me$/);
    return new Response(JSON.stringify({ user: { email: "private@example.test", balance: 584.65, concurrency: 5 } }), { status: 200 });
  };
  try {
    const result = await plugin.auth.usage(async () => ({ metadata: { websiteToken: "offline-test-only" } }));
    assert.equal(result.balance, "$584.65");
    assert.equal(result.windows.find(row => row.name === "并发数").display, "5");
    assert.equal(JSON.stringify(result).includes("private@example.test"), false);
  } finally { globalThis.fetch = previous; }
});

test("card rejects unknown actions and requires a linked web account", async () => {
  const { auth } = await KeyruoPlugin();
  await assert.rejects(auth.action(async () => null, null, { id: "other" }), /未知/);
  await assert.rejects(auth.action(async () => null, null, { id: "daily-redeem" }), /关联/);
});

test("missing credentials fail closed; never initiate Telegram request", async () => {
  const plugin = await KeyruoPlugin({}, { manualLogin: true });
  const out = await plugin.auth.methods.find(m => m.type === "api").authorize({});
  assert.equal(out.type, "failed");
  assert.match(out.error, /api_id/);
});
