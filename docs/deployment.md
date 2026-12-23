# Run the Telegram assistant in a test group

Use Docker Compose with a fresh bot token and a test group you control. The first build downloads the local embedding and speech models.

1. Create a Telegram bot through [BotFather](https://core.telegram.org/bots) and add it to your test group.
2. Copy the configuration template and fill in the values below.
3. Start the bot, then send `/help@YourBotUsername` in the allowed group.

```bash
cp .env.example .env
```

| Variable | Value |
| --- | --- |
| `POSTGRES_PASSWORD` | Choose a strong URL-safe password, such as a 48-character hex string. |
| `TELEGRAM_BOT_TOKEN` | Token issued by BotFather. |
| `TELEGRAM_ALLOWED_CHAT_IDS` | The numeric ID of your test group, including the leading minus sign. Separate multiple IDs with commas. |
| `ANTHROPIC_API_KEY` | Claude API key. Model and image requests use your API account. |
| `ANTHROPIC_MODEL` | Claude model available to your API account. |

```bash
docker compose --profile telegram up --build -d group-bot
docker compose --profile telegram logs -f group-bot
```

To collect ordinary conversation in the test group, tell participants how the bot uses their messages, then disable Privacy Mode in BotFather and re-add the bot. Telegram documents the difference between ordinary updates and addressed commands. [Telegram bot privacy mode](https://core.telegram.org/bots/features#privacy-mode)

A group administrator can attach a Telegram Desktop JSON export from the same group to seed archive search. To start on fictional data, use the [offline demo](demo.md). Replies with images, voice, or lore can send the relevant input to Claude. The published local trace service listens on loopback at `http://127.0.0.1:3011`. Trace text stays in that deployment.

Check the relationship between queueing, delivery, and model cost.

```bash
docker compose --profile telegram exec group-bot npm run report:serving
```

Use a separate bot token for each running environment. The polling process uses a database lock to keep one reader per token in the same deployment.
