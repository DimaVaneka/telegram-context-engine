# Reminders and Telegram agent tools

The examples use the bot's Russian command syntax.

| Request in an allowed Telegram group | Result |
| --- | --- |
| `/remind завтра в 19:00 про покер` | Draft a one-time reminder for tomorrow at 19:00. |
| `@YourBotUsername Найди время игры в покер, проверь погоду в Осло и напомни за два часа до игры` | Find the game in the archive, check the weather in Oslo, and draft a reminder with a source message. |
| `/weather Осло завтра` | Look up tomorrow's forecast for Oslo. |
| `@YourBotUsername Сравни активность Иры и Паши за полгода` | Count each participant's saved messages over the requested period. |
| `/digest воскресенье 20:00` | Draft a weekly digest with up to three quotes. |
| `/reminders` | List the requester's tasks and recent delivery failures in the current topic. |
| `/confirm CODE` and `/cancel CODE` | Confirm or cancel a task as its author. |

Scheduling uses UTC+3. Confirm a draft within 15 minutes and before its scheduled time. Each person can have up to ten active tasks per topic, and each topic can have one digest. A group without topics can have one digest. Cancellation is available until delivery starts.

`/digest` picks the next future occurrence of the specified weekday and time. For example, `/digest понедельник 17:30` picks the following Monday if Monday at 17:30 has already passed. Drafting a digest runs locally. Claude selects quotes when an edition is due.

## How it works

1. The bot gives Claude tools for reading and drafting that match the request. The workflow allows up to four steps and validates each tool call with Zod. Search is scoped to the current group and forum topic. For a reminder before a meeting, the model proposes the start time, the bot verifies it against the cited message, and the server computes the delivery time. An explicit reschedule takes precedence. A cancellation or conflicting time produces a clarification with the relevant evidence.
2. PostgreSQL stores the draft and issues a confirmation code. Confirmation checks the bot, group, topic, and requester. The preview shows the exact date, time, and message. A date that remains ambiguous can be specified explicitly in the request.
3. BullMQ schedules the task in Redis with its ID and execution time. A reconciliation loop runs every five seconds and restores upcoming jobs from PostgreSQL for the next 24 hours. Redis persists its queue in a dedicated AOF volume.
4. Before sending, the worker atomically claims the confirmed record in PostgreSQL. This prevents duplicate delivery when a job is queued more than once. A failure before sending or a Telegram HTTP 429 allows a limited retry. An ambiguous outcome is stored as unconfirmed delivery. A one-time reminder expires after it is overdue by an hour.
5. A delivered digest is rescheduled seven days later. Claude selects message IDs from a recent sample, and the server quotes the original messages. Check `/reminders` for terminal delivery failures. Forecasts require a city in the request and cover the next seven days. [Open-Meteo documentation](https://open-meteo.com/en/docs)

## Deployment and verification

```bash
docker compose --profile telegram up -d --build --wait group-bot
npm run check:release
```

The tests cover tool selection, access controls, evidence validation, and scheduling. Integration tests use PostgreSQL and BullMQ with a Telegram stub to verify recovery after restart, cancellation, and ambiguous delivery.
