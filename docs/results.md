# Portfolio measurements

The live model measurements come from the original application before portfolio packaging. The offline checks and queue benchmark are reproducible from this repository.

| Check | Result | Setup |
| --- | --- | --- |
| Lore answer evaluation | 13/15 before and 15/15 after | Same Haiku model, hybrid retrieval, fictional fixtures, and final scoring rubric. |
| Prompt context evaluation | 15/15 before and after | The required context was available in both runs. The change prioritized the current question and recent turns. |
| Lore evaluation p95 | 2.92 s before and 2.97 s after | Time from request preparation to model answer in the evaluation runner. |
| Lore evaluation estimated cost | $0.01024 before and $0.01075 after | Fifteen completed model calls per run. One failed candidate call lacked usage data and was retried separately. |
| Queue benchmark p95 | 4.23 s with one worker and 2.12 s with two | Twelve synthetic requests across four users, real PostgreSQL, fixed 300 ms model stub. Both runs delivered all answers in order within each conversation. |
| Release checks | 103 bot tests and 15 offline lore fixtures passed | Docker Compose with PostgreSQL, Redis and embeddings. The suite uses mock paid API calls. |

The lore rubric checks explicit answer constraints on a small controlled dataset. The benchmark measures the worker change under a fixed synthetic workload. It gives a reproduction target for the queue design.

Run `npm run eval:lore` for context validation. Run `npm run eval:lore -- --live` with a configured Claude key for a new answer evaluation. Read the [comparison options](lore-evaluation.md) and [queue benchmark instructions](telegram-serving.md) for reproduction.
