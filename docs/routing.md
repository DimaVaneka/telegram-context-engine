# Telegram request routing

Rules in [group-routing.ts](../src/group-routing.ts) classify the current addressed request. Mentions, commands, and replies use the same routing path.

| Request | Route |
| --- | --- |
| `/joke про работу` or a conversation | The base model configured in `ANTHROPIC_MODEL`. |
| `/stats вчера` or “Who wrote the most yesterday?” in Russian | Counts computed in PostgreSQL. |
| `/summary` or “What did we agree on?” in Russian | The base model followed by evidence validation. [Summary guide](summary.md) |
| `/analyze как менялись планы на поездку` | The analysis model with recent conversation, retrieval, and memory. |

## Model limits

Configure `TELEGRAM_ANALYSIS_MODEL` and `TELEGRAM_ANALYSIS_DAILY_LIMIT` in `.env` and recreate the `group-bot` service. Compose supplies `claude-sonnet-5-5` when the analysis variable is unset. An empty analysis model or a limit of zero selects the base model for analysis. The default daily limit is five calls.

The limit counts recorded calls to the selected model since midnight UTC+3, including failed attempts and evaluations that write to the same ledger. The bot keeps one analysis slot per process. If the slot is occupied, the daily limit is reached, or the context exceeds 48,000 characters, the base model handles the request. Some provider failures allow one fallback to the base model. An HTTP 401 ends the request.

The `group_route` log and `retrieval.routing` metadata record the route, effective model, elapsed time, number of calls, and estimated USD. Fallback reasons include `daily_limit`, `analysis_busy`, `context_limit`, `provider_fallback`, `output_limit`, and `disabled`. Unknown prices are represented by `null`. Estimates use list prices before taxes, discounts, or credits. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)

## Activity counts

`/stats` covers today, `/stats вчера` the previous calendar day, `/stats неделя` the last seven calendar days including today, and `/stats всё` the indexed archive. Calendar boundaries use UTC+3.

The result includes the number of saved messages, distinct authors, and up to ten active participants. It counts indexed text, captions, and transcriptions in the current group or forum topic. Each message ID is counted once. Commands and the bot's replies are excluded. When a stable author ID is unavailable, the displayed name identifies the author.

## Evaluation

`npm test` exercises routing, counting, limits, and error handling with mocked provider calls. To compare routes using Claude, run `node --import tsx src/eval-routing.ts --live` in the bot container. This uses a fictional group in memory and a Telegram stub. It writes answers, durations, and costs to `data/routing-*.json`. Set `DATABASE_URL` to also record calls in the usage ledger.
