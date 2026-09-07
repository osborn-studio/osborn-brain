# Runtime portability

Use an agent that reads files and returns JSON. The bundled scripts use Python 3.9+
standard library and make no model calls or credential lookups.

- Codex / Claude Code: install in the host's supported skills directory; interactive
  or headless execution supplies reasoning and actual model identity.
- Kimi Code: use `.agents/skills` or an explicit skills directory. Check installed
  CLI help: legacy kimi-cli and kimi-code flags differ.
- Claudian is an optional Obsidian UI. Provider tools and permission controls differ.

The host's authentication, quota and network policy still apply. A configured model
name is not a successful-call or quality benchmark. Never change sign-in, provider
or schedules implicitly.

Automation must route every writer through the same output lock and own its queue.
Use staging for model comparisons. IDs derive from resolved local paths: moves and
other devices change them. Cross-device deduplication needs canonical IDs and one
writer above this package; its lock is not distributed.

Sources can change after validation. Re-check content_hash before indexing or using
an artifact as the current representation of a note.
