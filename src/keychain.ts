import { spawnSync } from "node:child_process";

/**
 * Read a secret out of the macOS keychain.
 *
 * The cliproxy token (2026-07-20 flip) lives ONLY here — never in
 * settings.json, never in the repo — and is read fresh at every spawn, so
 * rotating it needs no daemon restart. Null on any failure (no such service,
 * locked keychain, non-macOS host); every caller must treat null as "fall
 * back to whatever auth the host already has" rather than as fatal.
 *
 * Shared by both spawn paths: broker lanes (broker/sessions.ts) and the
 * heartbeat/scheduled/compact runs (runner.ts). Keeping one implementation is
 * the point — the two paths drifting apart is exactly what caused the
 * 2026-08-20 alert flood, where lanes stayed up on cliproxy while every
 * heartbeat died on the host's expired OAuth.
 */
export function readKeychainSecret(service: string): string | null {
  try {
    const r = spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-a", process.env.USER ?? "", "-s", service, "-w"],
      { encoding: "utf8" },
    );
    const v = r.status === 0 ? r.stdout.trim() : "";
    return v || null;
  } catch {
    return null;
  }
}
