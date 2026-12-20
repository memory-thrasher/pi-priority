# pi-priority

Per-session request priority for [pi](https://github.com/earendil-works/pi).

pi-priority injects a top-level `priority` integer into the provider request
body. Backends that understand the field order queued work by it - a lower
value means higher priority. The field is vLLM-compatible and is honored by
llama.cpp builds whose server queue respects it, so one session can move ahead
of normal-priority work without switching models or restarting anything.

## Usage

```
/priority urgent
/priority high
/priority normal
/priority low
/priority backburner
```

This sets the priority for the current session. It persists across restarts,
takes effect on the next request, and can be changed at any point mid-session;
the most recent value wins.

## Levels

| Level | `priority` | Meaning |
|---|---|---|
| `urgent` | -100 | jump ahead of normal work |
| `high` | -10 | slightly ahead of normal |
| `normal` | 0 | default - nothing is injected |
| `low` | +10 | behind normal work |
| `backburner` | +100 | only when everything else is done |

An unset session, or `normal`, injects nothing, so the default behavior is
unchanged.

## How it works

- The level is stored as a session entry via `pi.appendEntry`, so it is
  per-session, survives restarts, and never reaches the model's context.
- A `before_provider_request` hook reads the session's level and adds
  `priority` to the outgoing payload. The hook re-fires on every request, so a
  mid-session change is picked up immediately.
- Subagents run in their own session. A subagent that has not set its own
  priority inherits the priority of the session that spawned it.
- The extension never logs the priority or the request body, and it has no
  coupling to any specific backend, coordinator, or service.

## Installation

```
pi install git:github.com/memory-thrasher/pi-priority
```

Or list it under `packages`/`extensions` in `~/.pi/agent/settings.json`, or
place the directory under `~/.pi/agent/extensions/`.

## Compatibility

The `priority` field is read by any backend that honors a top-level integer
`priority` on the request body - vLLM, and llama.cpp server builds with
queue-priority support. Backends that ignore the field are unaffected.