---
name: honcho-memory
description: Persistent cross-session memory via Honcho — recall what you know about the user before working, and save durable insights after.
license: MIT
---

# Honcho memory

You have a persistent memory of this user that survives across sessions, backed by Honcho. The opencode-honcho plugin saves every user and assistant message, and loads the user's profile (their peer card) once at the start of each session. Nothing else is injected, so anything beyond the profile is recalled on demand with the tools below.

## When to pull memory

Call `honcho_chat` at the start of nearly every task, alongside any other skill that applies:

- Before you write, change, plan, recommend or set up anything the user will review. How they like it done, what they decided before, or what they asked you never to do may change it.
- When the request is open-ended ("however you think is best", "set this up", "should we...").
- When the user refers to earlier work ("where were we", "what did we decide").

Ask one specific question per call ("What are the user's preferences for PR descriptions?", not "Tell me about the user"), including decisions with their reasons and things they asked you not to do. If memory conflicts with the request, say so before acting.

Use the Honcho tools:

- `honcho_chat`: ask a natural-language question about the user. Pass `scope` (the repository or machine name) to answer only from sessions in that scope, or `workspace: true` to ask about everyone in the workspace. `reasoning_level` defaults to `medium`.
- `honcho_search`: look up saved messages in this session, or across the workspace with `workspace: true`.

## When to save memory

After you learn something durable, persist it with `honcho_create_conclusion`:

- A decision with rationale ("chose SQLite over Postgres — embedded, zero-setup")
- A stable preference ("prefers small, focused PRs")
- A non-obvious gotcha or root cause worth remembering
- A convention specific to this codebase

Keep each conclusion to one concise statement with the *why*.

## When not to bother

Skip memory only for lookups whose answer can't depend on the user, such as explaining a command, arithmetic or reading a value from a file. Don't narrate that you checked memory; just use it.
