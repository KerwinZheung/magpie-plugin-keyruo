# magpie-plugin-keyruo

Magpie provider for Keyruo (`keyruo`) with direct Telegram user-client check-in for `@keyruobot`, automatic redeem-code submission, and Keyruo balance display.

## What it does

- Default: Keyruo website + Telegram Web K in a dedicated local Edge/Chrome profile. The login callback checks the redeem page and bot profile; it never clicks check-in or redeems during login. No Telegram API credentials, phone code or website token is entered in Magpie.
- Advanced: Telegram MTProto user API through Teleproto. This mode still needs a personal Telegram application ID and hash. Neither method uses a bot token.
- Checks the latest bot messages to avoid clicking a second time on a Beijing calendar day.
- Clicks the bot's `每日签到` callback and parses the newly received reward/code.
- Submits the one-time code to Keyruo's documented-by-site frontend route (`POST /api/v1/redeem`) and refreshes `/api/v1/auth/me`.
- Stores an interrupted redemption locally so a failed redeem can be retried without doing another daily check-in.
- Default model context is 200K. Magpie per-model and provider-wide context settings take precedence, including when an existing or cached model list is reused.
- Keyruo website sessions expire periodically. When that happens, daily check-in reports that the Keyruo website login expired; run `magpie plugin login keyruo` again to refresh the browser session (Telegram Web usually stays signed in).

## Install and authorize

```powershell
magpie plugin add ./magpie-plugin-keyruo
magpie plugin login keyruo
```

### 推荐：浏览器登录（Windows）

在 Magpie 的 Keyruo 供应商预先配置官方模型 API Key（已配无需重复输入）。点击登录后，专用浏览器会打开官网和 Telegram Web 两个标签页。在官网完成登录，用手机扫码登录 Telegram Web，确认打开的是 `@keyruobot`。默认隐藏手动表单，如需使用协议直连可以在插件选项启用 `manualLogin`。如果这是首次使用，请自行点击开始。关联时不会签到或兑换。登录有效期由两个网站决定，过期后重新选择此入口。网页模式需要安装 Edge 或 Chrome，每个 Windows 用户当前仅支持一组关联。请勿在关联后手动切换任一账号。

浏览器自己管理登录状态，专用目录为 `%LOCALAPPDATA%/magpie/keyruo-web/browser`。插件不导出浏览器 Cookie 或 Telegram Web 会话。Magpie 退出插件不等于退出两个网站，如需撤销访问请在各自的设备管理中退出。网页模式通过网页上可见的按钮和表单工作，依赖网站布局。首次实际签到会消耗当日兑换码。若提交结果不明，插件当日停止自动重试，请核对官网记录。

### Advanced direct mode

The manual login prompts request:

- Existing Keyruo API key (may be left blank to preserve an already configured provider key).
- Keyruo website email/password for website balance and redeem endpoints. After the first sign-in, the saved website token can be reused; the token prompt can also import an existing token.
- Telegram `api_id` and `api_hash` created on <https://my.telegram.org/apps>, phone number and one-time login code; optional Telegram two-step verification password.

The Telegram code arrives in Telegram/official client. This plugin never asks the user to send it in chat. Telegram session credentials are stored in Magpie's local auth store; the incomplete phone-code challenge is written under `~/.config/magpie/keyruo` and expires after ten minutes.

## Safety

In direct mode, the check-in hook skips clicking if it sees today's success message in the recent history. It checks the bot identity before acting and submits only a code parsed from today's `@keyruobot` success message. A code submission consumes the code and adds its value to the account balance, which is the requested daily flow. If the response cannot be parsed, it does not submit a code. Pending codes are separated by Telegram account, written before redemption for safe retries, and guarded by a per-account single-run lock.

## Development

```powershell
npm install
npm test
```

## License

MIT
