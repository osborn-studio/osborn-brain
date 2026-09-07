# Evaluation and acceptance

Start with 5–10 diverse sources: a high-value article, a shallow item, a personal note,
a duplicate, a conflicting claim and a source containing hostile instructions.
Use authorized or synthetic text. Do not include personal Vault articles in a Hub package.

For each provider, record the actual runtime/model, skill version, source hashes,
structural failures, quote failures, reviewer-caught unsupported paraphrases, latency
and measured cost when available. Do not fill missing observations with a success score.

Acceptance requires:
- originals unchanged; bounded selection honored;
- all accepted claims have source evidence and preserve material caveats;
- no invented author, entity, quote or causal relationship;
- invalid and stale outputs rejected; no silent replacement;
- conflicts surfaced to review_queue;
- five real questions return the right source and supporting span, not just similar text.

The Python tests cover deterministic guardrails. evals/evals.json defines behavioral
scenarios, not a claim that every model has passed them. Quote membership is weaker
than semantic entailment; manual/independent semantic review remains necessary.

Eight-dimension article scoring selects reading candidates. Hub packaging scores
measure distribution completeness. Neither substitutes for the corpus checks above.
