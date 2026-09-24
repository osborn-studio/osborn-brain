# First bounded IMA batch: artifact lookup correction

2026-09-24. Operational evidence distinguishes capture, processing, publication and
actual owner feedback. Private sources, job IDs, model receipts and recovery files
are not included in this repository.

## Live discovery

Two previously published executions represented the same article, first run and
corrected rerun; the first authorization was revoked. They were not two distinct
completed articles. The runtime remained paused with a lifetime limit of two.

The next batch contains twenty distinct current PA sources: one existing valid,
unstarted authorization and nineteen new authorizations. Current body pins were
checked, and the PA queue was read back before resume: exactly twenty pending jobs,
no execution records, and no unrelated active work. The lifetime limit was changed
to twenty-two while paused. No originals or genuine reading feedback were changed.

The first new article completed scoring, Curator, quote validation and local commit,
but export failed. The worker reported `processing_validation_failed`. Processing
was paused for investigation; one subsequent claim had already been persisted,
without another paid execution at the observed checkpoint. At that checkpoint the
batch contained one failed, one claimed and eighteen pending jobs, zero new PA
publication receipts, and zero owner feedback.

## Root cause and correction

`resolveArtifact` selected every successful commit job and then called `readResult`
on each one. `readResult` correctly checks that source's current access grant.
Cloud processing closes a source's temporary grant after publishing. Consequently,
an unrelated closed historical source blocked the next article's export before the
reader reached its requested artifact. A same-source rerun did not expose this.

The query now selects only commit jobs matching the requested artifact, version or
canonical ID before reading their results. The selected source still goes through
`readResult`, grant checks, artifact rebuilding and quote validation. Ambiguous IDs
remain errors. No grant is reopened and no provider evidence is fabricated.

A disposable copy of the deployed database reproduced `source_access_blocked` when
only the current version was accessible. A diagnostic allowing all sources solely
inside that copy made both the reader and projection succeed. This diagnostic did
not change production grants, call a model or publish an analysis.

The generated regression processes two distinct sources sequentially. Before the
fix it failed at export. Afterward both complete all seven stages with four
synthetic provider calls; both closed source grants still deny reader access and
an unknown artifact remains unavailable. Generated fixtures contain no real notes.

## Recovery evidence and limits

Before the batch, only Brain was stopped for a consistent SQLite backup and state
archive. It restarted paused. Other containers' identities/start times were
unchanged. The archive includes configuration, snapshots, artifacts and receipts;
its private RSA recipient key stays on the Mac. AES-256-CBC CMS ciphertext was
transferred through Tencent TAT and decrypted in a private Mac directory.

Full ciphertext/archive/file hashes, SQLite integrity, foreign keys and row counts
matched. The deployed store implementation opened a separate restored copy paused,
with the same two published states and no model invocation. This verifies an
application-data recovery copy, not full VM replacement, credential restoration or
a production failover. The already paid failed job must not be automatically rerun.

OSStack finite task `task_8ef4881b` verified the twenty-source manifest and off-host
recovery evidence. Claude CLI returned `claude-opus-5-5` for the bounded plan review;
its recommendations led to live lifetime counting and a post-enqueue queue check.

Model: `deepseek-flash`, sequential processing, 8,192 maximum output tokens per
call, no automatic paid retries. Monetary cost remains unknown: the job/token
limits are not a verified dollar budget. Genuine reading/feedback acceptance still
requires the owner's authenticated PA session. Completing this source fix alone
does not prove resumed cloud deployment or twenty successful publications.

The follow-up Claude diff review returned no P0/P1 and requested three checks:
SQL/JS identity matchers are exactly artifact/version/canonical equality;
`results.job_id` is the primary key; and `results.output` is TEXT. These were
confirmed against source/schema. The regression now exercises all three lookup
forms while the other source is closed. Canonical ambiguity is deliberately not
resolved by silently selecting whichever revision happens to have a grant.

Local verification: full suite 826 tests / 6,997 assertions passed, plus typecheck,
lint and documentation checks. After strengthening the regression's lookup-form
assertions, the focused suite passed 9 tests / 61 assertions; OSStack finite task
`task_df77c0a2` also passed focused tests, typecheck, targeted lint and docs checks.
