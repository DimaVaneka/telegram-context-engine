# Telegram Context Engine

A TypeScript service for retrieval-augmented conversations in Telegram. It combines hybrid RAG, persistent conversation state, image and voice input, and reliable LLM serving.

[Run the demo](docs/demo.md) · [Inspect the architecture](#architecture) · [Reproduce the measurements](docs/results.md) · [Deploy with Docker](docs/deployment.md)

## Engineering results

| Experiment | Baseline | Updated |
| --- | ---: | ---: |
| Answer checks with Haiku on 15 fictional lore scenarios | 13/15 | 15/15 |
| p95 response time in a 12-request simulated workload | 4.23 s with one worker | 2.12 s with two workers |

Both answer runs passed all 15 context checks. Inspection of the actual model payload showed that the relevant evidence was available. Prioritizing reply context and recent turns improved answer checks with the same model. The queue benchmark used real PostgreSQL and a fixed 300 ms model stub. Both worker configurations delivered all 12 replies in conversation order. [Setup, latency, and cost details](docs/results.md)

## Design decisions

- **Context assembly.** Blend keyword and pgvector search with recent messages, reply chains, persistent memory cards, and dialogue history. Score evidence in the assembled prompt separately from the answer. [Retrieval and generation](src/group-chat.ts) · [Evaluation](src/lore-evaluation.ts)
- **Multimodal retrieval.** Extract visible text and details from an image with Claude, use those observations in retrieval, then answer with the resulting context. faster-whisper and Piper handle transcription and speech synthesis. [Vision pipeline](src/vision.ts) · [Speech service](services/speech)
- **Durable serving.** Persist each Telegram update with its offset, preserve order per conversation, and run independent conversations in parallel. Save the generated reply before delivery so a Telegram rate-limit retry can reuse it. [Inbox and worker](src/telegram-inbox.ts) · [Delivery and recovery](docs/telegram-serving.md)
- **Bounded tool execution.** Validate Claude tool inputs, restrict tools to the active chat scope, and require user confirmation before scheduling a reminder. [Agent workflow](docs/group-agent.md)
- **Observability.** Track queue time, retrieval, model calls, delivery, tokens, and estimated USD per request. Inspect a single request in Langfuse or read the aggregate serving report from PostgreSQL. [Serving report](src/serving-report.ts)

## Architecture

```mermaid
flowchart LR
    TG[Telegram group] --> Poller[Single poller]
    Poller --> Inbox[(PostgreSQL inbox and offset)]
    Inbox --> Workers[Two model workers and one archive worker]
    Workers --> Media[Vision and speech]
    Media --> Context[Conversation and retrieval]
    Workers --> Context
    Context <--> Archive[(PostgreSQL and pgvector)]
    Context --> Model[Claude]
    Model --> Outbox[(PostgreSQL outbox)]
    Outbox --> TG
    Workers --> Usage[Usage ledger and traces]
```

## Run the evaluation

```bash
npm ci
npm run eval:lore
```

Use Node.js 24. This runs 15 fictional scenarios through the bot's context assembly with a model stub and writes a report to `data/`. It requires no API key. The [full Docker check](docs/release-checks.md) covers TypeScript, PostgreSQL, Redis, retrieval, and Telegram delivery.

To try the bot with your own test group, configure a bot token, Claude key, and allowed group in `.env`. [Docker deployment](docs/deployment.md)

**Stack** TypeScript · Node.js · PostgreSQL · pgvector · Claude Messages API · Redis · BullMQ · OpenTelemetry · Langfuse · Docker Compose
