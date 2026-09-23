# DeepSeek provider and full-corpus rollout — 2026-09-23

The pipeline now supports a separate `deepseek-api` provider. It does not route
DeepSeek through Claude CLI or relabel a Claude receipt. Runtime configuration
may select `provider: { kind: "deepseek-api", model: "deepseek-flash" }` (also
supports `deepseek-v4-pro`). The private file `config/deepseek.json` must contain
`provider: "deepseek"`, `api_type: "standard"` and a nonempty `api_key`.
Credentials stay outside source, release artifacts, reports and backups.

Requests go only to the fixed HTTPS DeepSeek chat-completions endpoint, with no
redirects, tools or automatic retries. The durable dispatch fence precedes the
request. Timeout and ambiguous transport outcomes remain unknown and cannot be
silently retried. The adapter limits prompt bytes, response bytes, output tokens,
wall time and concurrent calls. Returned model identity must match the request.
API token counts are retained; dollar cost is **unknown**, not zero. Existing
budget accounting retains the full reservation for unknown cost. The provider's
`maxBudgetUsd` check is not an upstream billing cap. Five-article control batches
can stop at the shared reservation ceiling; use at most two articles per initial
DeepSeek batch and reconcile failed/unknown calls before retrying.

Switching providers never silently changes the model of persisted work. A job
without an explicit model belongs to the historical Claude default and is not
dispatched under DeepSeek. Resolve old jobs before changing an active runtime.

## Exact semantic evidence

Two bounded real-article attempts were rejected because a model-written scoring
quotation did not exactly match the source. Those receipts remain failures.
The current scoring prompt supplies deterministic body-only reference IDs, each
bound to an exact source slice hash. The model chooses an ID; the runtime resolves
the exact quote. Invented IDs, changed slices and non-source reference scopes
are rejected. Historical literal quotes remain readable. Raw model output is
retained; the Reader uses the validated resolved projection. Exact text matching
does not establish semantic support or external factual truth.

Reference spans duplicate some prompt text and can cause large articles to reach
the existing input-size limit sooner. Such articles are held, not truncated or
presented as fully processed.

## Observed verification

- Actual DeepSeek `/models` and a minimal chat request succeeded.
- One real IMA article passed snapshot, rule scoring, eight semantic dimensions,
  Curator, quotation validation, result commit and a separate generated export.
- Two model calls in that successful run; identical replay made zero additional
  calls. Original file hash unchanged. Reader re-opened eight dimensions and
  24 mechanically located claims; semantic support remains unchecked.
- This was an isolated **Mac validation**, not cloud Brain or PA delivery.
- Independent Claude CLI Opus 5.5 reviews identified an empty-key provider
  fallback and reference-scope validation gap; both received regression fixes.

## Production facts and remaining gates

IMA live inventory contains 1,130 distinct IDs. The prior producer checkpoint
contained 829 entries, leaving 301 unregistered; collection is running with the
existing producer lock. Network extraction failures remain explicit.

Daoplatform Brain retains its private network, CPU/memory limits and separate
ext4 loop mount. The Brain-only volume was expanded from 128 MiB to 2 GiB under
a bounded resource scope, without restarting Brain or existing Docker services.
The cloud runtime still runs the prior release and has not processed this corpus.

PA production capture-v2 remains disabled. Read-only inventory found missing
materializer/fence/bridge migrations, 1,300 canonical identities, 1,247 current
body revisions, and pre-existing queue states including 14 pending and 11 failed.
Do not turn on capture/bridge flags or treat old local grants as cloud grants to
skip reconciliation. Cloud egress, authenticated transport, current-scope result
delivery and production cutover are separate unfinished gates. Human reading,
value judgments and semantic review cannot be fabricated by a batch worker.
