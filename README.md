# magpie-plugin-keyruo

Magpie provider for Keyruo (`keyruo`) with direct Telegram user-client check-in for `@keyruobot`, automatic redeem-code submission, and Keyruo balance display.

## What it does

- Uses Telegram's MTProto user API through Teleproto; no browser automation or Telegram bot token is used.
- Checks the latest bot messages to avoid clicking a second time on a Beijing calendar day.
- Clicks the bot's `每日签到` callback and parses the newly received reward/code.
- Submits the one-time code to Keyruo's documented-by-site frontend route (`POST /api/v1/redeem`) and refreshes `/api/v1/auth/me`.
- Stores an interrupted redemption locally so a failed redeem can be retried without doing another daily check-in.
- Default model context is 200K. Magpie per-model and provider-wide context settings take precedence.

## Install and authorize

```powershell
magpie plugin add ./magpie-plugin-keyruo
magpie plugin login keyruo
```

The login prompts request:

- Existing Keyruo API key (may be left blank to preserve an already configured provider key).
- Keyruo website email/password for website balance and redeem endpoints. After the first sign-in, the saved website token can be reused; the token prompt can also import an existing token.
- Telegram `api_id` and `api_hash` created on <https://my.telegram.org/apps>, phone number and one-time login code; optional Telegram two-step verification password.

The Telegram code arrives in Telegram/official client. This plugin never asks the user to send it in chat. Telegram session credentials are stored in Magpie's local auth store; the incomplete phone-code challenge is written under `~/.config/magpie/keyruo` and expires after ten minutes.

## Safety

The check-in hook never clicks when today's success message already exists. It checks the bot identity before acting and submits only a code parsed from today's `@keyruobot` success message. A code submission consumes the code and adds its value to the account balance, which is the requested daily flow. If the response cannot be parsed, it does not submit a code. Pending codes are separated by Telegram account, written before redemption for safe retries, and guarded by a per-account single-run lock.

## Development

```powershell
npm install
npm test
```

## License

MIT
