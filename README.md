# pi-priority

A pi extension that sets a per-session request priority.

A priority is a top-level integer on the request body (lower value = higher
priority, vLLM-compatible). The extension injects it into outgoing requests
and keeps it per-session. It has no coupling to any specific backend or
coordinator.

Status: repository scaffold; extension implementation pending.
