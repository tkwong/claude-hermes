# Memory location

Hermes memory lives in Claude Code's **native auto-memory location** — the
same directory the Claude Code system prompt already points you at:

    ~/.claude/projects/<encoded-cwd>/memory/

(`MEMORY.md`, `USER.md`, `SOUL.md`, `IDENTITY.md`, `channels/<id>.md`, plus
the user/feedback/project/reference files the auto-memory scanner emits.)
Follow the harness guidance; hermes does not override it. One tree per
working directory — the daemon composes prompts from it, and external
consumers (e.g. the OpenViking memory sync) read the same tree.

## Legacy locations — read-only history, do NOT adopt

Older layouts may still exist on disk:

- `<project-root>/memory/` — the pre-2026-06-06 layout (commit `deda51d`
  moved hermes memory to the auto-memory location; nothing reads this tree
  anymore)
- `<project-root>/.claude/hermes/memory/` — an even older layout; the
  daemon's `migrateLegacyMemory` consolidates it into the auto-memory dir
  at boot

If you find memory files at those paths, treat them as stale archives: don't
write there, don't hand-edit them in place, and never relocate a live
`~/.claude/projects/...` tree onto them.

## Split-brain rule

Never keep two live copies of the same memory in different trees — the next
session silently reads whichever copy the tooling finds first. If you notice
fresh writes landing in a legacy path, surface it to the user and consolidate
into the auto-memory directory.
