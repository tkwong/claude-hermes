# MacMini fleet inventory — Phase 0 discovery output (2026-07-09)

Source of truth for the migration's `groupDirectories` map. Agent→cwd from launchd plist
`WorkingDirectory`; group chat_ids from telethon `tg-agent-dialogs` on the Air.

## Team groups (migrate — one bot joins each, `group → cwd`)

| Telegram group | chat_id | agent | cwd (WorkingDirectory) |
|---|---|---|---|
| Husky Data pipeline Ops | `-1003611136951` | husky | `~/Projects/project-agent-husky` |
| Project Gum Verification | `-5252368408` | gum-verification | `~/Projects/ProjectGumVerificationNote` |
| Project Gum — Drafting | `-1003923335050` | gum-drafting | `~/Projects/projectgum` |
| KT Fund Application 2026 | `-5244673823` | kt-fund-2026 | `~/Projects/kt-fund-2026` |
| VTC Funding Proposal | `-5174165308` | funding-proposal | `~/Projects/funding_proposal` |
| NextAds Ops | `-1003939992010` (+ legacy `-5088416631`) | work | `~/PycharmProjects` |

→ `groupDirectories` (config for Phase 2):
```json
{
  "-1003611136951": "/Users/benjaminwong/Projects/project-agent-husky",
  "-5252368408":    "/Users/benjaminwong/Projects/ProjectGumVerificationNote",
  "-1003923335050": "/Users/benjaminwong/Projects/projectgum",
  "-5244673823":    "/Users/benjaminwong/Projects/kt-fund-2026",
  "-5174165308":    "/Users/benjaminwong/Projects/funding_proposal",
  "-1003939992010": "/Users/benjaminwong/PycharmProjects"
}
```

## Solo / DM agents (no team group found — confirm with Benjamin: migrate as DM lane, or leave)

| agent | cwd | note |
|---|---|---|
| worldquant | `~/PycharmProjects/worldquant` | R&D loop (also runs a `claude -p` alpha loop); keep on opus |
| research-paper | `~/Projects/research-paper` | no group surfaced in dialogs — likely DM/solo |
| content-skills-ops | `~/Projects/content-skills-ops` | no group surfaced — likely DM/solo |
| project-agent-supervisor-runtime | `~/Projects/project-agent-supervisor-runtime` | the supervisor itself — retire (Phase 5) |

## Flags / oddities

- **husky** cwd is `project-agent-husky`, NOT `~/Projects/husky` (both dirs exist — the plist wins).
- **work / NextAds** cwd is a bare `~/PycharmProjects` (broad dir, not a focused project folder) — consider pointing its lane at a narrower NextAds subfolder.
- **worldquant** + **work** live under `~/PycharmProjects`, not `~/Projects`.
- **NextAds Ops** has two chat_ids (`-1003939992010` current + `-5088416631` legacy) — confirm which group is live before mapping.
- **10 live** `claude --channels plugin:telegram` lanes running now (9 agents + supervisor).
- **cred-broker (#4):** no CF-mint activity found (only git logs + a grammy node_modules file) → **appears unused → retire** with cross-bot RPC + /fleet.
- **`~/.hermes`** = separate live GPT-5.5 agent — untouched.
