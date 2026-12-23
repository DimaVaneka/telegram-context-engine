# Concurrent Telegram request processing

In PostgreSQL mode, a single poller reads Telegram updates. The database inserts each batch into `telegram_bot_inbox` and advances the Telegram offset in the same statement. Repeated update IDs resolve to the existing job.

Two workers handle model requests, voice input, and file uploads. A separate worker archives ordinary messages and handles quick commands and buttons. A conversation is keyed by group, topic, and author. Each request waits for the previous one in that conversation, and AI jobs wait for earlier ordinary messages in the same topic to be archived. Workers claim jobs using `FOR UPDATE SKIP LOCKED`, a lease, and a claim token. Each database transaction ends before calling Claude.

A worker can reclaim a job after the previous lease expires. The claim token prevents a stale worker from completing a reclaimed job. When a model call was interrupted, the assistant waits for the previous conversation lease to expire and reports the interruption. Successful replies are saved before delivery. A Telegram HTTP 429 or a confirmed failure before sending allows delivery from the outbox to be retried. An ambiguous delivery is recorded as a failure to avoid duplicate sends. Model-provider failures are reported to the requester.

PostgreSQL mode limits model work to two workers. One request at a time can use the analysis model in a bot process, which serializes its daily budget check. An analysis request can fall back to the base model when the slot is occupied. A quick command in a conversation may wait for an earlier request from the same author.

## Reproduce the benchmark

`npm run check:release` covers atomic offset updates, conversation order, lease recovery, and duplicate protection. It uses PostgreSQL and external API stubs.

Run `npm run eval:serving` with `CHAT_TEST_DATABASE_URL` or `DATABASE_URL`. The command creates a temporary schema and drops it when the run finishes. It compares one and two workers on the same 12 synthetic requests with a fixed 300 ms model stub. The JSON report in `data/serving-eval-*.json` records median and p95 queue and response times, peak concurrent model calls, delivered replies, and ordering violations. All Telegram and Claude calls in this benchmark are simulated.

Structured `telegram_inbox` logs include queue wait, processing time, attempt number, and outcome. They omit message text.

## Run the serving report

```bash
docker compose --profile telegram exec group-bot npm run report:serving
docker compose --profile telegram exec -T group-bot npm run --silent report:serving -- --hours 168 --json
```

Outside Compose, set `DATABASE_URL` and run `npm run report:serving`. The default window is 24 hours. `--hours` accepts integers from 1 to 720. The command aggregates PostgreSQL data across bots in that database and runs without external API calls.

- **Delivery** The report counts the outbox state `sent` separately from completion of an inbox job. Users can also receive a message about a generation failure, which the report counts separately. Historical rows with a delivery status count toward delivery totals. Rows with a delivery timestamp contribute to end-to-end timing.
- **Latency** Each stage reports its sample count. Queue latency runs until the first claim. Context, Claude, and delivery measurements sum measured attempts for a request. Delays between retries contribute to end-to-end delivery. Stages without measurements return `null` percentiles.
- **Cost** The numerator for cost per delivered model reply includes recorded attempts in the requested interval, including failed attempts. The denominator counts delivered replies with at least one recorded model call. Unknown prices produce a `null` average. The sum of priced calls is shown alongside the number of unpriced calls.
- **Scope** The report uses attributed request data. It omits background lore extraction, usage that predates request attribution, and chat text and identifiers.
