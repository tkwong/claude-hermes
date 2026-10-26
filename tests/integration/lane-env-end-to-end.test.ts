import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSessionSupervisor, type SessionSupervisor } from "../../src/broker/sessions";

const tmuxBin = Bun.which("tmux");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test.skipIf(!tmuxBin)(
  "real isolated tmux preserves PTY, rotates lane keys and never inherits another lane's secrets",
  async () => {
    const dir = mkdtempSync("/tmp/hermes-env93-");
    const socket = join(dir, "tmux.sock");
    const root = join(dir, "lane-env");
    const cli = join(dir, "fake cli");
    const launchArgs: string[][] = [];
    let apiKey: string | null = "fake-first-key";
    let route = "kimi:k3.1-pro";
    const keychainReads: string[] = [];
    let sup: SessionSupervisor | undefined;
    function tmux(args: string[], env = process.env) {
      const result = Bun.spawnSync([tmuxBin!, "-S", socket, "-f", "/dev/null", ...args], { cwd: dir, env });
      return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    }
    async function report(key: string) {
      const path = join(dir, `${hash(key).slice(0, 8)}.json`);
      const deadline = Date.now() + 5000;
      while (!existsSync(path) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(path)).toBe(true);
      return JSON.parse(readFileSync(path, "utf8"));
    }
    try {
      writeFileSync(
        cli,
        `#!/usr/bin/env bun
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const hash=v=>createHash('sha256').update(v).digest('hex');
const key=process.env.HERMES_SESSION_KEY;
const names=['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','HERMES_TOKEN'];
const hashes=Object.fromEntries(names.map(n=>[n,process.env[n]===undefined?null:hash(process.env[n])]));
writeFileSync(${JSON.stringify(dir)}+'/'+hash(key).slice(0,8)+'.json',JSON.stringify({pid:process.pid,tty:!!process.stdin.isTTY,hashes}));
setInterval(()=>{},1000);
`,
        { mode: 0o755 }
      );
      expect(tmux(["new-session", "-d", "-s", "control", "/bin/cat"]).status).toBe(0);
      for (const name of [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "HERMES_TOKEN",
      ]) {
        expect(tmux(["set-environment", "-g", name, "fake-stale-server-value"]).status).toBe(0);
      }
      sup = createSessionSupervisor({
        sockPath: join(dir, "broker.sock"),
        registryPath: join(dir, "registry.json"),
        claudeBin: cli,
        sweepIntervalMs: 0,
        connectTimeoutMs: 60_000,
        listProcesses: () => [],
        readProcessMemory: () => new Map(),
        killPid: () => {},
        laneApi: { baseUrl: "https://proxy.test", keychainService: "fake-service" },
        laneProviders: {
          kimi: {
            baseUrl: "https://kimi.test",
            keychainService: "svc-kimi",
            models: { "k3.1-pro": "kimi-k3.1-pro" },
          },
          openai: {
            baseUrl: "https://openai.test",
            keychainService: "svc-openai",
            models: { gpt: "gpt-custom" },
          },
        },
        laneOverrides: () => ({ model: route }),
        readKeychainSecret: (service) => {
          keychainReads.push(service);
          return apiKey;
        },
        spawn: (_bin, args, opts) => {
          if (args[0] === "new-session") launchArgs.push(args);
          return tmux(args, opts.env);
        },
      });
      await sup.ensureSession("workspace:first", dir);
      const first = await report("workspace:first");
      expect(first.tty).toBe(true);
      expect(first.hashes.ANTHROPIC_API_KEY).toBe(hash("fake-first-key"));
      expect(first.hashes.ANTHROPIC_BASE_URL).toBe(hash("https://kimi.test"));
      expect(first.hashes.HERMES_TOKEN).toBe(hash(sup.get("workspace:first")!.token));
      expect(sup.get("workspace:first")?.launchProvider).toBe("kimi");
      expect(
        Number(
          tmux([
            "display-message",
            "-p",
            "-t",
            sup.get("workspace:first")!.tmuxName,
            "#{pane_pid}",
          ]).stdout.trim()
        )
      ).toBe(first.pid);

      apiKey = "fake-rotated-key";
      route = "openai:gpt";
      await sup.ensureSession("workspace:second", dir);
      const second = await report("workspace:second");
      expect(second.hashes.ANTHROPIC_API_KEY).toBe(hash("fake-rotated-key"));
      expect(second.hashes.ANTHROPIC_AUTH_TOKEN).toBe(hash("fake-rotated-key"));
      expect(second.hashes.ANTHROPIC_BASE_URL).toBe(hash("https://openai.test"));
      expect(second.hashes.HERMES_TOKEN).toBe(hash(sup.get("workspace:second")!.token));
      expect(sup.get("workspace:second")?.launchProvider).toBe("openai");
      expect(second.hashes.HERMES_TOKEN).not.toBe(first.hashes.HERMES_TOKEN);
      expect(second.tty).toBe(true);

      apiKey = null;
      route = "opus";
      for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
        expect(Object.hasOwn(process.env, name)).toBe(false);
        process.env[name] = "fake-inherited-parent-value";
      }
      await sup.ensureSession("workspace:oauth", dir);
      const oauth = await report("workspace:oauth");
      expect(oauth.hashes.ANTHROPIC_API_KEY).toBeNull();
      expect(oauth.hashes.ANTHROPIC_AUTH_TOKEN).toBeNull();
      expect(oauth.hashes.ANTHROPIC_BASE_URL).toBeNull();
      expect(oauth.hashes.HERMES_TOKEN).toBe(hash(sup.get("workspace:oauth")!.token));
      expect(sup.get("workspace:oauth")?.launchProvider).toBe("laneApi");
      expect(keychainReads).toEqual(["svc-kimi", "svc-openai", "fake-service"]);
      expect(readdirSync(root)).toHaveLength(0);
      for (const args of launchArgs) {
        expect(args.join(" ").includes("fake-first-key")).toBe(false);
        expect(args.join(" ").includes("fake-rotated-key")).toBe(false);
        expect(args.some((value) => value.startsWith("HERMES_TOKEN="))).toBe(false);
      }
      expect(tmux(["show-environment", "-g", "ANTHROPIC_API_KEY"]).stdout.trim()).toBe(
        "ANTHROPIC_API_KEY=fake-stale-server-value"
      );
      expect(tmux(["has-session", "-t", "control"]).status).toBe(0);
    } finally {
      await sup?.shutdown();
      tmux(["kill-server"]);
      rmSync(dir, { recursive: true, force: true });
      for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"])
        delete process.env[name];
    }
  },
  15_000
);
