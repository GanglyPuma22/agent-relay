# Changing the embedding model

Two cases. A new id for the same vectors (the preview and its release, next section, or a gateway that
renames its model, [below](#on-a-gateway)) is a one-line change in `hub.yaml`. Any other model is a migration, and that part is a plan: only its measurement
step (`hub embed eval`) exists today, and nothing should switch until the steps below are built and
the eval says the candidate is at least as good.

## From the preview to its release: one line, nothing embedded again

[Google's page for the preview](https://aistudio.google.com/docs/models/gemini-embedding-2-preview) (read
2026-12-22) says it is retired: since 2026-11-06 requests for `gemini-embedding-2-preview` are answered by
`gemini-embedding-2`, in the same embedding space and at the same price, so nothing has to be embedded again.
Hub knows the two ids as one space (`sameEmbeddingSpace` in `src/config/models.ts`): whichever is
configured, the index loads the vectors stored under both. No stored row is changed, so there is nothing
to lose or to undo.

1. Check Google's word on the real index: `hub embed compare --model gemini-embedding-2` embeds 100 stored
   texts from all over the index again and compares them with their stored vectors. It only reads the
   database and costs under a cent. Stop if it doesn't say MATCH.
2. Note "embedded" on the SEMANTIC line of `hub status`, set `embed.model` (or `models.embed.pin`) to
   `gemini-embedding-2` and restart hub-server. "embedded" must not have dropped, and "in memory" must be
   what it was after the last restart: then every vector that was searchable still is. (It is lower than
   "embedded" by the copies Codex makes, `src/server/copies.ts`, which are stored but left out; and it can be
   higher before a restart, because deleted chunks leave it lazily.)

To go back, put the old id back and restart. The one thing to watch: a hub build from before this
change loads only the exact id, so going back to such a build means putting the old id back too, and
chunks embedded under the new id since then stay stored but unsearched until a newer build runs.

## On a gateway

With `embed.provider: openai-compatible` any OpenAI-compatible embeddings API works (`hub.example.yaml` has the
settings). Three things are worth knowing before the first start, because they decide what the stored vectors are:

- **Choose the model you mean to keep.** What happens when it changes is the next section.
- **`stored_as` is the name the vectors are kept under**, and `model` the id the API is asked for. They are the
  same unless you say otherwise. If the gateway renames the model or you move to another gateway with the same
  model, change `model` and `base_url` and set `stored_as` to the old name: every stored vector stays in use.
  Check it first with `hub embed compare --model <new id>`, with `base_url` pointing at the new place. If the
  name stays and the model behind it changes, nothing in the API says so: that check finds it too.
- **`dims` and `document_prefix` belong to the vectors too.** Hub remembers them with the first
  vectors it makes. If one changes under the same name, it makes no new ones, so that two kinds never mix. The
  server says so when it starts, and new messages wait. Search goes on with those stored, or by words only if it
  is `dims` that changed. Put the setting back
  and they are caught up, or give the new way a `stored_as` of its own, which is a change of model.

`min_score` has to fit the model: 0.62 is Gemini's, and another model's good matches can all lie below it.
Without one nothing is held back, so a search by meaning always returns its nearest passages, weak ones included.
Write 20 or so real questions with the sessions that answer them (step 1 below), run `hub embed eval`, and take
the value it suggests. For a quick look, `hub search --min-score 0.3 "<question>"` tries one on one search.

A wrong setting loses nothing. A bad key, a wrong address or a wrong `dims` pauses the queue, the log names it,
and once it is right every waiting message is embedded. An answer that mixes up which vector belongs to which
text is refused, and the texts are sent again one by one. To tell a wrong setting from a text the API won't take,
Hub sends the word "hello": if that fails too, it waits for you, and if not, that one text is given up after three
tries and stays findable by its words.

## Why any other model is a migration, not a config edit

Every chunk row stores the model that embedded it (`chunks.model`), and the search index loads only
the vectors of the configured model's embedding space (`VectorIndex.load`). There is
no re-embed path: the queue only chunks events past its watermark. So editing `embed.model` (or
`models.embed.pin`) today would drop semantic search to zero coverage for all history, and the
old vectors would sit unused. They are kept: the server says at every start how many there are and which
model made them, and with the old settings back they are all in use again. Until then those messages are
found by their words only. The query embedding and the stored vectors must also come from the
same model: two models' vectors are not comparable, even at the same size, unless the provider says
so.

`hub models check` reports when the provider lists a newer embedding id. That report is the
trigger to run this plan, never a reason to change the pin directly.

## Steps

1. **Measure the current model.** Review the query set at `~/.local/share/hub/embed-eval/queries.yaml` (kept out of git; format in
   `experiments/embed-eval/queries.example.yaml`) until every query is `reviewed: true`. Run
   `hub embed eval --json > baseline.json` on the server. Keep the file: it is the bar.
2. **Estimate the cost** (method below) and get the owner's go. Re-embedding is the only paid step.
3. **Dual-embed in the background.** Add a `chunk_vectors(chunk_id, model, vec, scale, embedded_at,
   PRIMARY KEY(chunk_id, model))` table, or equivalent, so one chunk can hold vectors from two
   models. A second, low-priority queue embeds existing chunks with the candidate model, oldest
   first, at a capped rate, and pauses on any provider error the same way the live queue does. New
   events are embedded with both models from the moment it starts, so coverage only grows.
   Search keeps using the current model throughout.
4. **Compare.** `hub embed eval --model <candidate>` scores the candidate's stored vectors and prints
   its coverage. Run it at full coverage (or on a fully covered subset for an early look) and compare
   with the baseline: recall@1/5/10, MRR, and the score distributions.
5. **Recalibrate `min_score`.** The threshold is per model (0.62 was set for the current one). From
   the candidate's eval, pick the value that keeps the expected sessions (the `expected` score
   distribution) above it and most of the best non-expected sessions below; write it into
   `embed.min_score` together with the switch.
6. **Switch.** When coverage is complete and the eval is at least as good: set
   `models.embed.pin: <candidate>` and the new `embed.min_score`, restart the server. The index loads
   the candidate's vectors; queries embed with the candidate.
7. **Watch a week.** The weekly review shows search results and empty queries. Keep the old vectors.
8. **Drop the old vectors** only after that week, with the owner's go.

## Rollback

Until step 8, rollback is a config change: put back the old `models.embed.pin` and `min_score` and
restart. Both models' vectors are still there, and the live queue kept embedding new events with
both. After step 8 a rollback is another full migration, which is why step 8 waits.

## Cost estimate method

Embedding is billed per input token. For the whole history:

```sql
-- on the server, read-only
SELECT COUNT(*) AS chunks, SUM(end_pos - start_pos) AS chars FROM chunks;
```

For example, 100,000 chunks with 60 million characters are about 15 million
tokens at ~4 characters per token (run the query again before deciding: it grows every day). The
cost is `tokens / 1e6 * <the candidate's current price per 1M input tokens>`, from the provider's
pricing page on the day; check whether a batch API with a discount applies. Add the queries: each
`hub embed eval` embeds only the query set (~30 short texts, one call). Time: at the queue's
batch size of 100 texts per call, about 1,000 calls; at a cap of a few calls per second that is
well under a day, so the rate cap can be low.

## Not decided

- The rate cap and priority of the background queue next to the live one.
- Whether the candidate keeps 768 dimensions.
