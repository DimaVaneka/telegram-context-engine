# Decision summaries in Telegram

Run `/summary` in an allowed group. Add a topic with `/summary поездка`, or address the bot explicitly with `/summary@YourBotUsername поездка`. The bot returns text and processes requests through the [Telegram queue](telegram-serving.md) in PostgreSQL mode. Requests from one author keep their order in the conversation.

For example, someone proposes meeting at noon, then corrects the time to 14:00. The summary should show one item with the correction and a supporting quote. A later cancellation changes the status to cancelled and cites the cancellation. Competing times with no clear resolution prompt a clarification.

## From command to response

1. The handler in [telegram.ts](../src/telegram.ts) checks the group and whether the bot was addressed. A delivery retry uses the stored answer.
2. [summary.ts](../src/summary.ts) selects up to 60 distinct preceding messages from the most recent 180 fragments in the group or forum topic, capped at 16,000 characters. It filters commands, recognized forwards, and the bot's own replies. A long message may contribute one fragment. Topic arguments filter within this window. Edits and deletions in Telegram may be unavailable to the archive.
3. Claude receives messages in chronological order and proposes up to five decisions with statuses, quotes, and known details. Statuses include active, cancelled, and needs clarification. An empty selection returns a local response.
4. The validator checks the output format, message IDs, and exact quotes after whitespace normalization. A named owner must appear in the evidence or match the quoted author. A deadline must appear in the quote. The response shows the author, date, and message reference. Supergroups get message links, and relative dates such as “tomorrow” retain the original wording.
5. The bot checks the cited message against later related replies in the same window. A cancellation closes the decision, an explicit reschedule updates it, and conflicting confirmed times require clarification. Relationships are inferred from discussion topics, reply chains, and nearby corrections.
6. If validation fails, the response asks for a narrower topic. Review quoted context before acting, especially where a message contains a negation, joke, or late correction.

## Feedback in the group

The requester can mark a delivered summary as correct or report a categorized error. A new vote replaces the previous vote. The handler scopes feedback to the exact delivered message, group, and requester.

`/summary_stats` shows delivered and rated summaries over 30 days in the current group or topic. It includes the acceptance rate among rated replies, error categories, median preparation time, and estimated API cost. Preparation time includes retrieval and generation. Feedback stores categories, access-control IDs, and metrics. PostgreSQL serves these feedback statistics locally.

## Quality evaluation

- Run `npm run eval:summary` to validate the fixture labels offline. [The dataset](../eval/summary.json) records authors, text, optional parent message IDs, supporting message numbers, owners, deadlines, and required quote fragments. Message numbering starts at one.
- Run `npm run eval:summary -- --live --limit=1` for one model call. Drop `--limit=1` to run all 50 examples. Set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` or run `node --env-file=.env --import tsx src/eval-summary.ts --live --limit=1`. Set `DATABASE_URL` to write the calls to the usage ledger.
- Reports are saved in `data/summary-eval-*.json`. Mount a local directory at `/app/data` to keep reports from a temporary container. A provider failure stops the run, and mismatches return exit code 1.
- The rubric matches active items by supporting message numbers, owners, deadlines, and required quote fragments. It separately records cancellations, ambiguous decisions, surplus items, and omissions. Reports include latency, usage, and cost per passing example. This strict rubric can reject a valid paraphrase. Use held-out, anonymized examples to evaluate a different audience.

## Timed evidence study

Run `npm run study:summary`. It selects the latest compatible complete report from `data/` or `data/summary-reports/`. You can pass one explicitly with `npm run study:summary -- data/summary-eval-XXX.json`. This study reuses the saved report.

Participants enter the message numbers that support a decision, for example `1 3` for a proposal and its acceptance, or `0` for no decision. In half the cases they can accept a suggestion by pressing Enter or type their own choice. The runner randomly selects two cases from each of ten categories and assigns one to each mode. It shuffles presentation order.

Reports in `data/summary-study-*.json` record evidence accuracy, participant time, and the share of suggestions accepted without editing. Assisted time includes the saved model latency plus participant time. The study measures evidence selection. Estimating time saved in a live group requires a separate pilot.
