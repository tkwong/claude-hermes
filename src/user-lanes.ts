/**
 * Per-user lane ACL (spec: SPEC-per-user-lane-acl.md).
 *
 * WHY THIS EXISTS
 * ---------------
 * Until now, "which lane may this person reach" was expressed by *which bot
 * they talk to*: `telegram.legacyBots[]` binds one token to one cwd. That does
 * not scale to "let this one outsider reach this one project" — BotFather caps
 * an account at 20 bots and the account is at 20/20 (verified 2026-08-20). The
 * only other lever, adding them to `telegram.allowedUserIds`, opens EVERY
 * mapped chat: on the mini that is 7 `groupDirectories` entries including
 * `huskydata-investor-dataroom`, `worldquant` and `rth-talent-fund`.
 *
 * So identity was per-GATEWAY and cwd was per-CHAT, and nothing said
 * "user U may reach lanes A and B, and nothing else". This module is that
 * sentence, as one pure predicate shared by both surfaces.
 *
 * SEMANTICS (chosen so nothing currently working breaks)
 * ------------------------------------------------------
 *   - No entry for a user  -> ALLOWED. Fail-OPEN by absence, deliberately:
 *     Benjamin and the four existing legacy-bot users keep working with no
 *     config change at all. The existing `allowedUserIds` gate still runs
 *     first and is still fail-closed, so absence here is not "no auth" — it is
 *     "no *extra* narrowing".
 *   - Entry present -> fail-CLOSED to exactly that list, on any gateway, DM or
 *     group. An empty array is therefore a deliberate total lockout, not a
 *     misconfiguration to be second-guessed.
 *
 * The gate runs on the RESOLVED cwd, never on the chat id. That is what closes
 * the standing hole where a legacy gateway inherits the main gateway's
 * `groupDirectories` (src/commands/telegram.ts, buildLegacyGatewayConfigs):
 * a scoped user who gets themselves into a mapped group still fails the check,
 * because the group resolves to a cwd that is not on their list.
 *
 * WHAT THIS IS NOT
 * ----------------
 * This governs WHICH LANE A PERSON REACHES, not WHAT THAT LANE CAN DO. Lanes
 * still spawn with `--dangerously-skip-permissions` and `security.allowedTools`
 * is global, so scoping an outsider to one lane still hands that lane full Bash
 * on the host. Tightening that is separate work — do not read this file as if
 * it were a sandbox.
 */

/** userId (as a string — Telegram numeric ids AND Discord snowflakes) -> allowed cwds. */
export type UserLanes = Record<string, string[]>;

/**
 * Normalize a path for comparison: trim, then drop trailing slashes (keeping a
 * bare "/" intact).
 *
 * Deliberately NOT `realpath`/`resolve`: the configured cwd may not exist on
 * this machine (the same settings.json is read on three), and resolving would
 * turn a missing directory into a silent mismatch. Deliberately NOT `~`
 * expansion either — `groupDirectories` does not expand `~` today, so doing it
 * here would make the two disagree about the same string. Case-sensitive, which
 * is stricter than macOS's default filesystem: a case-varied config entry fails
 * closed rather than opening a lane by accident.
 */
function normalizeCwd(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "/") return trimmed;
  return trimmed.replace(/\/+$/, "");
}

/**
 * May `userId` reach the lane rooted at `cwd`?
 *
 * Pure — takes the map as a parameter, reads no settings. Callers pass the
 * ALREADY-RESOLVED cwd (resolveInboundCwd on Telegram, resolveChannelCwd on
 * Discord) so intake, egress and this gate all agree by construction.
 */
export function isLaneAllowedForUser(
  userId: string,
  cwd: string,
  userLanes: UserLanes | undefined,
): boolean {
  if (!userLanes) return true;
  const allowed = userLanes[String(userId)];
  // Absence is the unscoped case. `undefined` only — an empty array is a real
  // entry meaning "nothing", and must NOT collapse back to "everything".
  if (allowed === undefined) return true;
  const target = normalizeCwd(cwd);
  return allowed.some((entry) => normalizeCwd(entry) === target);
}

/**
 * One-line reason for the ops log when a scoped user is turned away. Kept here
 * so both surfaces phrase the rejection identically — a fail-closed drop is
 * otherwise invisible, which is exactly what makes onboarding blind.
 */
export function laneDenialReason(userId: string, cwd: string): string {
  return `user ${userId} is lane-scoped and ${cwd} is not on their list`;
}
