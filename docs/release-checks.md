# Release checks

`npm run check:release` builds an isolated Docker Compose project, runs TypeScript checks and tests, then validates the evaluation datasets. It requires Docker Compose. The first run downloads images, packages, and local embedding weights.

The test network contains PostgreSQL with pgvector, Redis, and the embedding service. The suite uses test databases and stubs for Telegram and Claude. Integration tests cover confirmation and cancellation, delivery after restart, duplicate protection, and weekly digest scheduling near its cutoff. The script removes its temporary containers and volumes after the run. [Compose configuration](../compose.quality.yaml)

Use `QUALITY_POSTGRES_IMAGE` and `QUALITY_EMBEDDINGS_IMAGE` to reuse local images built from the matching Dockerfiles. The script still starts separate containers with isolated test data. GitHub Actions builds these images from the checked-out source.

The workflow runs on pull requests, pushes to `main` or `master`, and manual dispatch. [Workflow configuration](../.github/workflows/quality.yml)

## Live model evaluation

The synthetic fixtures include 12 summary dialogues in `eval/release-summary.json` and eight agent scenarios in `eval/release-agent.json`. They cover rescheduling, cancellation, topic selection, and drafting from cited evidence. The agent scenarios fix the request clock at May 10, 2032 for reproducibility.

The default `npm run eval:release` validates the fixtures offline. Use the live flag to evaluate them with Claude. The runner uses fictional messages and stores drafts in memory.

```bash
node --env-file=.env --import tsx src/eval-release.ts \
  --live --report=data/release-baseline.json
```

Review discrepancies before adopting the report as a baseline. Each report shows expected and observed decisions, errors, model calls, tokens, p50, p95, estimated cost, and case outcomes. If `DATABASE_URL` is set, the runner also writes model usage to that ledger.

After changing the model or code, run the same fixtures with the baseline file.

```bash
node --env-file=.env --import tsx src/eval-release.ts \
  --live --baseline=data/release-baseline.json --report=data/release-candidate.json
```

The comparison flags previously passing cases that fail and reports changes in p50, p95, model calls, and estimated cost. Unknown costs produce a `null` delta. An incomplete run, a provider failure, a regression, or a critical error returns exit code 1. Critical errors include multiple drafts, a draft without an agreed action, and a control phrase leaking from another topic. Without a baseline, a mismatch with the expected result returns exit code 1.

The sample is small and synthetic. Timings cover response preparation through generation. Queueing and Telegram delivery are measured in the [serving benchmark](telegram-serving.md).
