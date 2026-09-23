# Fixed DeepSeek egress for private-network Brain

This source increment keeps Brain's `PrivateNetwork=yes`. A separate, unprivileged
socket-activated Python process can POST only to the TLS-verified
`api.deepseek.com/chat/completions` endpoint. It receives no caller-selected URL,
redirect, proxy setting or tool definition. It handles one connection and exits.
The socket is root-owned, mode 0660, group `osborn-brain`; Linux peer credentials
must match the provisioned Brain UID. No TCP listener is created.

The Brain runtime selects `provider.transport: "unix-egress"`. The fixed socket
path is `/run/osborn-brain-egress/deepseek.sock`; the runtime refuses a writable
parent, unexpected owner/group/mode or non-socket. It sends no API key to the relay.
The real credential is root-owned mode 0600 at `/etc/osborn-brain/deepseek.json`
and delivered only to the relay with systemd `LoadCredential`. It must never enter
a release, Git, console command argument or article/result artifact.

## Limits and failure semantics

The relay accepts the same bounded JSON profile as the provider: one user message,
no tools or streaming, approved model IDs, JSON output, at most 8192 output tokens
and 2 MiB prompt text. UTF-8 and duplicate-key validation precede dispatch. A short
not-after window rejects stale queued requests. Responses are capped at 2 MiB;
truncated or unframed upstream responses become unknown outcomes. No retry occurs.
The worker's durable fence and reservation precede its Unix request, including
local rejection; uncertainty is conservative and is never reported as zero cost.

A per-request process has a 235-second transport deadline and systemd 250-second
lifetime ceiling. It receives at most 10% CPU, 128 MiB RAM, zero swap, 16 tasks and
64 descriptors. Brain retains its separate 25% CPU / 512 MiB limits. Its private
2 GiB filesystem is unchanged by this relay. Units use systemd 255+ poll limits;
service and trigger failure limits are disabled to avoid permanently disabling the
socket after short, rejected requests. Poll throttling and resource limits remain.

The OS trust boundary is the Brain UID, including the pinned Curator code. It is
not a cryptographic proof that every request originated from the provider fence.
The deployed Curator is fixed reviewed code, accepts data and does not execute
model-supplied tools or scripts. Arbitrary code execution under that UID would
break this assumption. Such code must not be added without a new boundary review.

## Deployment checks

- Verify systemd >=255 and substitute the actual Brain UID for `@BRAIN_UID@`.
  Reject a unit still containing that placeholder. Verify rendered units before use.
- Install only under `/opt/osborn-brain`, `/etc/osborn-brain`, the two new egress
  units and Brain's own drop-in. Preserve the old Brain release/config and database.
- Start the socket before checking the new runtime; verify credential ownership in
  the actual service. A runtime `check` does not call the model or prove credentials.
- Keep Brain private networking and all prior resource/filesystem controls. Never
  restart Docker, a host proxy, another service or the host to deploy this increment.
- Verify wrong-UID rejection, rapid local rejection without a failed socket, real
  bounded provider traffic and a real article before scheduling the corpus.
- Verify existing service PIDs/start times after deployment. This is evidence of
  continuity, not proof of zero resource contention or a full load test.

Local tests cover actual Bun provider framing across a temporary Unix socket,
credential-free worker requests, peer checks, request restrictions and truncated
responses. The final full suite passed 706 tests, including the actual Bun-to-Python
framing test. A later focused Python suite also covers systemd credential ACLs,
expired requests and startup-failure drainage. Opus 5.5 found activation-rate,
truncated-response and systemd credential-ownership issues; all received fixes. Linux installation and PA return-path acceptance remain
separate checks; the source alone does not prove them.
