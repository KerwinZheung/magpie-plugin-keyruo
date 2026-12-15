import test from "node:test";
import assert from "node:assert/strict";
import { KeyruoPlugin } from "./index.mjs";
import { parseReward } from "./checkin.mjs";

const now = Date.now();
const code = "AbCdEFgh1234567890";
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

test("dynamic models honor individual model window before provider-wide window", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const previous = globalThis.fetch;
  globalThis.fetch = async url => new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.3-astra" }] }), { status: 200 });
  try {
    const result = await plugin.provider.models({ models: {} }, { auth: { key: "fake-only" } });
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
    const result = await plugin.auth.usage(async () => ({ metadata: { websiteToken: "fake-test-token" } }));
    assert.equal(result.balance, "$584.65");
    assert.equal(result.windows.find(row => row.name === "并发数").display, "5");
    assert.equal(JSON.stringify(result).includes("private@example.test"), false);
  } finally { globalThis.fetch = previous; }
});

test("missing credentials fail closed; never initiate Telegram request", async () => {
  const plugin = await KeyruoPlugin({}, {});
  const out = await plugin.auth.methods[0].authorize({});
  assert.equal(out.type, "failed");
  assert.match(out.error, /api_id/);
});
