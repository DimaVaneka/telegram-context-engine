# Evaluating answers from group history

The [dataset](../eval/group-lore.json) contains 15 fictionalized scenarios. Names, wording, dates, and some details were reconstructed. The runner loads messages and memory into an isolated in-memory store. Cases cover archive retrieval, recent discussion, quoted replies, short follow-ups, aliases, ambiguity, and group isolation.

```bash
npm run eval:lore
npm run eval:lore -- --hybrid
npm run eval:lore -- --live --hybrid --report data/lore-reports/baseline.json
npm run eval:lore -- --live --hybrid --baseline data/lore-reports/baseline.json --report data/lore-reports/candidate.json
```

Set `EMBEDDING_URL` for hybrid search. To evaluate generated answers, set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL`. The `--live` option invokes Claude and records the calls in the usage ledger when `DATABASE_URL` is set. Use `--limit 1` for a short smoke test. The full `check:release` command runs all 15 context checks with keyword search and a model stub.

- **Context** The evaluator inspects the actual JSON that `GroupChat` builds before calling the model. It checks where expected evidence appears, which previous turn was included, and whether an alias matches the right person. Every scenario checks for a control message from another group.
- **Answer** The evaluator checks annotated required and forbidden wording separately. Inspect the saved answer to review meaning and tone.
- **Comparison** A baseline must be a complete report using the same dataset, search mode, and model. The comparison flags previously passing scenarios that regress and records changes in p95 and estimated cost. A missing price produces a `null` cost delta.

These controlled examples measure explicit constraints. Archive coverage, humor, and latency in a live group need separate evaluations.
