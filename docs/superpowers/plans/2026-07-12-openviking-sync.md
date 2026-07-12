# OpenViking Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sync every hermes workspace's live `MEMORY.md` into OpenViking on a ~15-minute incremental timer, redacting secrets first, under a new `hermes-<slug>` tenant namespace.

**Architecture:** A standalone Python sweeper (sibling to the existing `ingest_wiki_openviking.py`) enumerates `~/.claude/projects/*/memory/MEMORY.md`, skips unchanged files via an mtime+sha256 state file, redacts secret-shaped strings, and upserts each to its own OpenViking tenant. A launchd job runs it every 15 min. This is **Option A** (polling sweep, zero broker coupling) from the design spec; the broker reply-seam enqueue (Option B) is a later upgrade and is out of scope here.

**Tech Stack:** Python 3 run via `uv run` (no venv), `httpx` for HTTP, `pyyaml` (already used by the wiki ingester), keychain for secrets, launchd for scheduling. Tests via `uv run --with pytest pytest`.

**Spec:** `docs/superpowers/specs/2026-07-09-openviking-sync.md` (hermes repo). **Implementation lives in the `mem0-zeabur` repo** (`~/Projects/mem0-zeabur`), alongside the existing OpenViking write path it reuses.

## Global Constraints

- **Repo:** all code + tests + commits are in `~/Projects/mem0-zeabur` (NOT the hermes repo). Paths below are relative to that repo.
- **Redaction is a hard gate:** every string written to OpenViking MUST pass through `redact()` first. No exceptions, no bypass.
- **Secrets from keychain only:** `OV_ROOT_KEY`→`openviking-root-key`, `OV_CF_CLIENT_ID`→`openviking-cf-svc-client-id`, `OV_CF_CLIENT_SECRET`→`openviking-cf-svc-secret`. Never hardcode; never print a key.
- **New namespace, never overwrite wiki tenants:** hermes content is written to tenant `hermes-<slug>` at uri `viking://user/memories/hermes-<slug>.md`. The wiki ingester's `wiki-<project>.md` nodes are never touched.
- **Scope = all workspaces incl. daemon catch-all** (Benjamin's decision: OpenViking is self-hosted + trusted). Exclude only ephemeral `*hermes-agent-dispatch*` temp cwds and empty/near-empty `MEMORY.md`.
- **No new runtime deps** beyond `httpx` + `pyyaml` (match the wiki ingester's `uv run --with` line).
- **Run:** tests with `uv run --with pytest --with httpx pytest scripts/<test>.py -v`.

---

### Task 1: Secret-shaped redaction patterns

Extend the existing `redact()` filter (today it only masks one NDA counterparty) with secret-shaped patterns, so credentials never leave the machine even to a self-hosted store.

**Files:**
- Modify: `scripts/redaction.py`
- Test: `scripts/test_redaction.py` (create)

**Interfaces:**
- Consumes: nothing.
- Produces: `redact(text: str) -> str` (unchanged signature) now also masks secret-shaped substrings; `redact_dict` unchanged.

- [ ] **Step 1: Write the failing test**

Create `scripts/test_redaction.py`:

```python
from redaction import redact


def test_existing_counterparty_still_redacted():
    assert "BlackRock" not in redact("deal with BlackRock today")
    assert "<REDACTED-COUNTERPARTY>" in redact("deal with BlackRock today")


def test_openai_key_redacted():
    s = "key is sk-abcDEF0123456789abcDEF0123 ok"
    out = redact(s)
    assert "sk-abcDEF0123456789abcDEF0123" not in out
    assert "<REDACTED-SECRET>" in out


def test_github_token_redacted():
    assert "ghp_" not in redact("token ghp_0123456789abcdefghijklmnopqrstuvwxyz")


def test_private_key_block_redacted():
    s = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nz\n-----END OPENSSH PRIVATE KEY-----"
    out = redact(s)
    assert "AAAAB3Nz" not in out
    assert "<REDACTED-PRIVATE-KEY>" in out


def test_key_value_secret_redacted():
    out = redact('api_key = "s3cr3tVALUE0123456"')
    assert "s3cr3tVALUE0123456" not in out


def test_benign_text_untouched():
    s = "Refactored the sync sweeper; 26 workspaces enumerated, 3 changed."
    assert redact(s) == s
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_redaction.py -v`
Expected: FAIL — `test_openai_key_redacted` etc. fail (secrets not yet masked); `test_existing_counterparty_still_redacted` and `test_benign_text_untouched` pass.

- [ ] **Step 3: Add secret-shaped patterns**

In `scripts/redaction.py`, append to the `PATTERNS` list (after the existing counterparty entries), keeping the existing `redact`/`redact_dict` functions unchanged:

```python
# Secret-shaped patterns — credentials must never leave the machine, even to a
# self-hosted OpenViking. Order matters: multiline private-key block first.
PATTERNS += [
    (re.compile(
        r"-----BEGIN[ A-Z]*PRIVATE KEY-----.*?-----END[ A-Z]*PRIVATE KEY-----",
        re.DOTALL), "<REDACTED-PRIVATE-KEY>"),
    (re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
     "<REDACTED-JWT>"),
    (re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"), "<REDACTED-SECRET>"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b"), "<REDACTED-SECRET>"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "<REDACTED-SECRET>"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "<REDACTED-SECRET>"),
    (re.compile(
        r"(?i)\b(api[_-]?key|secret|token|password|passwd|bearer)\b\s*[:=]\s*"
        r"['\"]?[A-Za-z0-9_\-\.]{8,}['\"]?"),
     r"<REDACTED-SECRET>"),
]
```

Note: `PATTERNS` is currently declared with a type annotation and `=` literal; changing it to `PATTERNS += [...]` right after the literal keeps the annotation. Verify the file still parses.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_redaction.py -v`
Expected: PASS (all 6).

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add scripts/redaction.py scripts/test_redaction.py
git commit -m "feat(redaction): add secret-shaped patterns for OpenViking export"
```

---

### Task 2: Enumerate workspace memory files (with exclude filter)

Find the `MEMORY.md` files to sync, excluding ephemeral dispatch temps and empty ones.

**Files:**
- Create: `scripts/ingest_hermes_openviking.py`
- Test: `scripts/test_ingest_hermes.py` (create)

**Interfaces:**
- Consumes: nothing.
- Produces: `iter_memory_files(projects_root: Path, min_bytes: int = 200) -> list[Path]` — sorted list of `MEMORY.md` paths under `<projects_root>/<slug>/memory/`, excluding any slug containing `hermes-agent-dispatch` and any file smaller than `min_bytes`.

- [ ] **Step 1: Write the failing test**

Create `scripts/test_ingest_hermes.py`:

```python
from pathlib import Path

from ingest_hermes_openviking import iter_memory_files


def _mk(root: Path, slug: str, body: str) -> None:
    d = root / slug / "memory"
    d.mkdir(parents=True, exist_ok=True)
    (d / "MEMORY.md").write_text(body, encoding="utf-8")


def test_enumerates_real_workspaces(tmp_path):
    _mk(tmp_path, "-Users-benjaminwong-Projects-bybit", "x" * 500)
    _mk(tmp_path, "-Users-benjaminwong-Projects-claudehermes", "y" * 500)
    found = iter_memory_files(tmp_path)
    names = {p.parent.parent.name for p in found}
    assert names == {
        "-Users-benjaminwong-Projects-bybit",
        "-Users-benjaminwong-Projects-claudehermes",
    }


def test_excludes_dispatch_temps(tmp_path):
    _mk(tmp_path, "-Users-benjaminwong-Projects-bybit", "x" * 500)
    _mk(tmp_path, "-private-var-folders-T-hermes-agent-dispatch-01ABcd", "z" * 500)
    found = iter_memory_files(tmp_path)
    assert all("hermes-agent-dispatch" not in p.parent.parent.name for p in found)
    assert len(found) == 1


def test_excludes_empty(tmp_path):
    _mk(tmp_path, "-Users-benjaminwong-Projects-bybit", "x" * 500)
    _mk(tmp_path, "-Users-benjaminwong-Projects-tiny", "short")
    found = iter_memory_files(tmp_path)
    assert len(found) == 1
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_ingest_hermes.py -v`
Expected: FAIL — `ModuleNotFoundError: ingest_hermes_openviking` / `iter_memory_files` not defined.

- [ ] **Step 3: Write minimal implementation**

Create `scripts/ingest_hermes_openviking.py`:

```python
"""
Sync each hermes workspace's live MEMORY.md into OpenViking.

Enumerates ~/.claude/projects/*/memory/MEMORY.md, redacts, and upserts each to
its own tenant `hermes-<slug>` at viking://user/memories/hermes-<slug>.md.
Incremental: skips files whose (mtime, sha256) are unchanged since last run.

Usage:
    python scripts/ingest_hermes_openviking.py [--dry-run] [--once]

Secrets resolve from env, else the macOS keychain (see ingest_wiki_openviking.py).
"""

from __future__ import annotations

from pathlib import Path

DISPATCH_MARKER = "hermes-agent-dispatch"


def iter_memory_files(projects_root: Path, min_bytes: int = 200) -> list[Path]:
    out: list[Path] = []
    for memfile in sorted(projects_root.glob("*/memory/MEMORY.md")):
        slug = memfile.parent.parent.name
        if DISPATCH_MARKER in slug:
            continue
        try:
            if memfile.stat().st_size < min_bytes:
                continue
        except OSError:
            continue
        out.append(memfile)
    return out
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_ingest_hermes.py -v`
Expected: PASS (3).

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add scripts/ingest_hermes_openviking.py scripts/test_ingest_hermes.py
git commit -m "feat(hermes-sync): enumerate workspace MEMORY.md with exclude filter"
```

---

### Task 3: Tenant + slug naming

Map a project-dir slug to its OpenViking tenant and node uri, in the new `hermes-` namespace, charset-clean.

**Files:**
- Modify: `scripts/ingest_hermes_openviking.py`
- Test: `scripts/test_ingest_hermes.py`

**Interfaces:**
- Consumes: nothing.
- Produces: `tenant_for(slug: str) -> str` returns `hermes-<basename>` where basename is the last path segment of the slug, lowercased, non-`[a-z0-9-_]`→`-`; `node_uri(tenant: str) -> str` returns `viking://user/memories/<tenant>.md`.

- [ ] **Step 1: Write the failing test**

Append to `scripts/test_ingest_hermes.py`:

```python
from ingest_hermes_openviking import tenant_for, node_uri


def test_tenant_basename():
    assert tenant_for("-Users-benjaminwong-Projects-bybit") == "hermes-bybit"
    assert tenant_for("-Users-benjaminwong-Projects-claudehermes") == "hermes-claudehermes"


def test_tenant_charset_clean():
    assert tenant_for("-Users-me-Projects-My.Weird Proj") == "hermes-my-weird-proj"


def test_node_uri():
    assert node_uri("hermes-bybit") == "viking://user/memories/hermes-bybit.md"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_ingest_hermes.py -k "tenant or node_uri" -v`
Expected: FAIL — `tenant_for` / `node_uri` not defined.

- [ ] **Step 3: Write minimal implementation**

Add to `scripts/ingest_hermes_openviking.py`:

```python
def tenant_for(slug: str) -> str:
    basename = slug.replace("\\", "/").rstrip("/").split("/")[-1]
    basename = basename.lstrip("-")
    cleaned = "".join(c if (c.isalnum() or c in "-_") else "-" for c in basename.lower())
    cleaned = "-".join(part for part in cleaned.split("-") if part)
    return f"hermes-{cleaned or 'workspace'}"


def node_uri(tenant: str) -> str:
    return f"viking://user/memories/{tenant}.md"
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_ingest_hermes.py -k "tenant or node_uri" -v`
Expected: PASS (3).

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add scripts/ingest_hermes_openviking.py scripts/test_ingest_hermes.py
git commit -m "feat(hermes-sync): tenant/uri naming in hermes- namespace"
```

---

### Task 4: Incremental state (mtime + sha256 skip)

Persist what was synced so unchanged files are skipped — required because a 15-min timer must not re-write every workspace each run (the wiki ingester's full re-write already hit a timeout).

**Files:**
- Modify: `scripts/ingest_hermes_openviking.py`
- Test: `scripts/test_ingest_hermes.py`

**Interfaces:**
- Consumes: `iter_memory_files`.
- Produces: `file_fingerprint(path: Path) -> str` (`"<mtime_ns>:<sha256>"`); `load_state(state_path: Path) -> dict[str,str]`; `save_state(state_path: Path, state: dict) -> None`; `is_changed(path: Path, state: dict) -> bool`.

- [ ] **Step 1: Write the failing test**

Append to `scripts/test_ingest_hermes.py`:

```python
from ingest_hermes_openviking import (
    file_fingerprint, load_state, save_state, is_changed,
)


def test_unchanged_then_changed(tmp_path):
    f = tmp_path / "MEMORY.md"
    f.write_text("hello world " * 30, encoding="utf-8")
    state: dict[str, str] = {}
    assert is_changed(f, state) is True          # new file
    state[str(f)] = file_fingerprint(f)
    assert is_changed(f, state) is False         # unchanged
    f.write_text("hello world " * 30 + "MORE", encoding="utf-8")
    assert is_changed(f, state) is True          # content changed


def test_state_roundtrip(tmp_path):
    sp = tmp_path / "state.json"
    save_state(sp, {"a": "1:deadbeef"})
    assert load_state(sp) == {"a": "1:deadbeef"}
    assert load_state(tmp_path / "missing.json") == {}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_ingest_hermes.py -k "changed or roundtrip" -v`
Expected: FAIL — functions not defined.

- [ ] **Step 3: Write minimal implementation**

Add to `scripts/ingest_hermes_openviking.py` (add `import hashlib, json` at top):

```python
def file_fingerprint(path: Path) -> str:
    data = path.read_bytes()
    return f"{path.stat().st_mtime_ns}:{hashlib.sha256(data).hexdigest()}"


def load_state(state_path: Path) -> dict[str, str]:
    try:
        return json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_state(state_path: Path, state: dict[str, str]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps(state, indent=0, sort_keys=True), encoding="utf-8")


def is_changed(path: Path, state: dict[str, str]) -> bool:
    return state.get(str(path)) != file_fingerprint(path)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest pytest scripts/test_ingest_hermes.py -k "changed or roundtrip" -v`
Expected: PASS (2).

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add scripts/ingest_hermes_openviking.py scripts/test_ingest_hermes.py
git commit -m "feat(hermes-sync): incremental mtime+sha256 state"
```

---

### Task 5: OpenViking write path (self-contained copy)

Provision a tenant and upsert a node. Copied self-contained from `ingest_wiki_openviking.py` (rather than importing it, so the wiki script — which Benjamin may retire — is not a dependency).

**Files:**
- Modify: `scripts/ingest_hermes_openviking.py`
- Test: `scripts/test_ingest_hermes.py`

**Interfaces:**
- Consumes: `node_uri`.
- Produces: `_kc(service)`, `_headers(bearer)`, `tenant_key(tenant)`, `write_node(key, uri, content) -> dict`. Module-level `URL`, `ACCT`, `ROOT`, `CFID`, `CFSEC` resolved as in the wiki ingester. `write_node` posts `mode:create`, falls back to `mode:replace` on an "exists" error.

- [ ] **Step 1: Write the failing test** (mock httpx, no network)

Append to `scripts/test_ingest_hermes.py`:

```python
import ingest_hermes_openviking as ih


class _Resp:
    def __init__(self, data): self._data = data
    def json(self): return self._data
    def raise_for_status(self): pass


def test_write_node_create_then_replace(monkeypatch):
    calls = []

    class _Client:
        def __init__(self, *a, **k): pass
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def post(self, url, headers=None, json=None):
            calls.append(json)
            if json.get("mode") == "create":
                return _Resp({"status": "error", "error": "node already exists"})
            return _Resp({"status": "ok"})

    monkeypatch.setattr(ih.httpx, "Client", _Client)
    out = ih.write_node("k", "viking://user/memories/hermes-bybit.md", "body")
    assert out["status"] == "ok"
    assert [c["mode"] for c in calls] == ["create", "replace"]
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest --with httpx pytest scripts/test_ingest_hermes.py -k write_node -v`
Expected: FAIL — `write_node` / `httpx` attribute not defined.

- [ ] **Step 3: Write minimal implementation**

Add to `scripts/ingest_hermes_openviking.py` (add `import os, subprocess, sys` + `import httpx` at top):

```python
URL = os.environ.get("OPENVIKING_URL", "https://openviking.huskydata.io").rstrip("/")
ACCT = os.environ.get("OV_ACCOUNT", "benjamin")


def _kc(service: str) -> str:
    try:
        return subprocess.check_output(
            ["security", "find-generic-password", "-s", service, "-w"],
            stderr=subprocess.DEVNULL,
        ).decode().strip()
    except Exception:
        return ""


ROOT = os.environ.get("OV_ROOT_KEY") or _kc("openviking-root-key")
CFID = os.environ.get("OV_CF_CLIENT_ID") or _kc("openviking-cf-svc-client-id")
CFSEC = os.environ.get("OV_CF_CLIENT_SECRET") or _kc("openviking-cf-svc-secret")


def _headers(bearer: str) -> dict[str, str]:
    h = {"Authorization": f"Bearer {bearer}", "Content-Type": "application/json"}
    if CFID and CFSEC:
        h["CF-Access-Client-Id"] = CFID
        h["CF-Access-Client-Secret"] = CFSEC
    return h


_keys: dict[str, str] = {}


def tenant_key(tenant: str) -> str:
    if tenant in _keys:
        return _keys[tenant]
    with httpx.Client(timeout=30) as c:
        c.post(f"{URL}/api/v1/admin/accounts/{ACCT}/users", headers=_headers(ROOT),
               json={"user_id": tenant})  # idempotent (409 if exists)
        r = c.post(f"{URL}/api/v1/admin/accounts/{ACCT}/users/{tenant}/key",
                   headers=_headers(ROOT), json={})
        r.raise_for_status()
        k = r.json()["result"]["user_key"]
    _keys[tenant] = k
    return k


def write_node(key: str, uri: str, content: str) -> dict:
    with httpx.Client(timeout=120) as c:
        payload = {"uri": uri, "content": content, "mode": "create", "wait": True}
        d = c.post(f"{URL}/api/v1/content/write", headers=_headers(key), json=payload).json()
        if d.get("status") != "ok" and "exist" in str(d.get("error", {})).lower():
            payload["mode"] = "replace"
            d = c.post(f"{URL}/api/v1/content/write", headers=_headers(key), json=payload).json()
        return d
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest --with httpx pytest scripts/test_ingest_hermes.py -k write_node -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add scripts/ingest_hermes_openviking.py scripts/test_ingest_hermes.py
git commit -m "feat(hermes-sync): OpenViking tenant provision + upsert write path"
```

---

### Task 6: main() — sweep, redact, incremental, write, dry-run

Wire the pieces into a runnable sweep with `--dry-run` (no HTTP, no state write) and `--once` (default is also one pass; the timer re-invokes).

**Files:**
- Modify: `scripts/ingest_hermes_openviking.py`
- Test: `scripts/test_ingest_hermes.py`

**Interfaces:**
- Consumes: all of the above + `redact` (from `redaction`).
- Produces: `default_state_path() -> Path` (`~/.local/state/openviking-hermes-sync/state.json`); `sync_once(projects_root, state_path, *, dry_run) -> tuple[int,int]` returns `(synced, skipped)`; `main()` CLI.

- [ ] **Step 1: Write the failing test**

Append to `scripts/test_ingest_hermes.py`:

```python
def test_sync_once_dry_run_writes_nothing(tmp_path, monkeypatch):
    _mk(tmp_path, "-Users-benjaminwong-Projects-bybit", "durable fact " * 40)
    state_path = tmp_path / "state.json"

    def _boom(*a, **k):
        raise AssertionError("dry-run must not call OpenViking")

    monkeypatch.setattr(ih, "tenant_key", _boom)
    monkeypatch.setattr(ih, "write_node", _boom)

    synced, skipped = ih.sync_once(tmp_path, state_path, dry_run=True)
    assert synced == 1 and skipped == 0
    assert not state_path.exists()  # dry-run persists no state


def test_sync_once_live_then_skip(tmp_path, monkeypatch):
    _mk(tmp_path, "-Users-benjaminwong-Projects-bybit", "durable fact " * 40)
    state_path = tmp_path / "state.json"
    monkeypatch.setattr(ih, "tenant_key", lambda tenant: "k")
    written = []
    monkeypatch.setattr(ih, "write_node",
                        lambda key, uri, content: written.append(uri) or {"status": "ok"})

    s1, sk1 = ih.sync_once(tmp_path, state_path, dry_run=False)
    assert (s1, sk1) == (1, 0)
    assert written == ["viking://user/memories/hermes-bybit.md"]

    s2, sk2 = ih.sync_once(tmp_path, state_path, dry_run=False)  # unchanged
    assert (s2, sk2) == (0, 1)


def test_sync_once_redacts(tmp_path, monkeypatch):
    _mk(tmp_path, "-Users-benjaminwong-Projects-bybit",
        "note ghp_0123456789abcdefghijklmnopqrstuvwxyz end " * 10)
    state_path = tmp_path / "state.json"
    monkeypatch.setattr(ih, "tenant_key", lambda tenant: "k")
    captured = {}
    monkeypatch.setattr(ih, "write_node",
                        lambda key, uri, content: captured.update(c=content) or {"status": "ok"})
    ih.sync_once(tmp_path, state_path, dry_run=False)
    assert "ghp_0123456789abcdefghijklmnopqrstuvwxyz" not in captured["c"]
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest --with httpx pytest scripts/test_ingest_hermes.py -k sync_once -v`
Expected: FAIL — `sync_once` not defined.

- [ ] **Step 3: Write minimal implementation**

Add to `scripts/ingest_hermes_openviking.py` (add `import argparse` at top; add `sys.path.insert(0, str(Path(__file__).parent))` then `from redaction import redact` near the top, mirroring the wiki ingester):

```python
def default_state_path() -> Path:
    return Path.home() / ".local" / "state" / "openviking-hermes-sync" / "state.json"


def sync_once(projects_root: Path, state_path: Path, *, dry_run: bool) -> tuple[int, int]:
    state = load_state(state_path)
    synced = skipped = 0
    for memfile in iter_memory_files(projects_root):
        if not is_changed(memfile, state):
            skipped += 1
            continue
        slug = memfile.parent.parent.name
        tenant = tenant_for(slug)
        content = redact(memfile.read_text(encoding="utf-8"))
        if dry_run:
            print(f"DRY: {slug} -> {tenant} ({len(content)} chars)")
            synced += 1
            continue
        d = write_node(tenant_key(tenant), node_uri(tenant), content)
        if d.get("status") == "ok":
            state[str(memfile)] = file_fingerprint(memfile)
            synced += 1
            print(f"-> {tenant} ok")
        else:
            print(f"-> {tenant} FAIL {d.get('error')}")
    if not dry_run:
        save_state(state_path, state)
    return synced, skipped


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--once", action="store_true", help="one pass (default)")
    args = ap.parse_args()
    projects_root = Path.home() / ".claude" / "projects"
    if not args.dry_run and not ROOT:
        sys.exit("ERROR: OpenViking root key not found (OV_ROOT_KEY / keychain openviking-root-key)")
    synced, skipped = sync_once(projects_root, default_state_path(), dry_run=args.dry_run)
    print(f"Done. Synced: {synced}, Skipped: {skipped}")


if __name__ == "__main__":
    main()
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Projects/mem0-zeabur && uv run --with pytest --with httpx pytest scripts/test_ingest_hermes.py -v`
Expected: PASS (all tasks' tests, ~13).

- [ ] **Step 5: Live dry-run smoke (real workspaces, no writes)**

Run: `cd ~/Projects/mem0-zeabur && uv run --with httpx --with pyyaml python3 scripts/ingest_hermes_openviking.py --dry-run`
Expected: prints `DRY: <slug> -> hermes-<name> (<n> chars)` for real workspaces (bybit, claudehermes, …), excludes dispatch temps, ends `Done. Synced: N, Skipped: 0`. No network calls.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add scripts/ingest_hermes_openviking.py scripts/test_ingest_hermes.py
git commit -m "feat(hermes-sync): main sweep — redact, incremental, dry-run"
```

---

### Task 7: launchd timer (15-min sweep)

Schedule the sweep every 15 min, mirroring the wiki ingester's plist but with `StartInterval` instead of a daily calendar time.

**Files:**
- Create: `deploy/com.benjamin.openviking-hermes-sync.plist` (a copy kept in-repo for record)
- Install target: `~/Library/LaunchAgents/com.benjamin.openviking-hermes-sync.plist`

**Interfaces:**
- Consumes: `scripts/ingest_hermes_openviking.py`.
- Produces: a loaded launchd job named `com.benjamin.openviking-hermes-sync`.

- [ ] **Step 1: Write the plist**

Create `deploy/com.benjamin.openviking-hermes-sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.benjamin.openviking-hermes-sync</string>
    <key>ProgramArguments</key>
    <array>
        <string>/Users/benjaminwong/.local/bin/uv</string>
        <string>run</string>
        <string>--no-project</string>
        <string>--with</string>
        <string>httpx</string>
        <string>--with</string>
        <string>pyyaml</string>
        <string>python3</string>
        <string>/Users/benjaminwong/Projects/mem0-zeabur/scripts/ingest_hermes_openviking.py</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/Users/benjaminwong/Projects/mem0-zeabur</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/Users/benjaminwong/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOME</key>
        <string>/Users/benjaminwong</string>
    </dict>
    <!-- Every 15 min. Incremental (mtime+sha256), so a no-change pass is cheap. -->
    <key>StartInterval</key>
    <integer>900</integer>
    <key>RunAtLoad</key>
    <false/>
    <key>StandardOutPath</key>
    <string>/Users/benjaminwong/Library/Logs/openviking-hermes-sync.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/benjaminwong/Library/Logs/openviking-hermes-sync.log</string>
</dict>
</plist>
```

- [ ] **Step 2: Install + load**

```bash
cp ~/Projects/mem0-zeabur/deploy/com.benjamin.openviking-hermes-sync.plist ~/Library/LaunchAgents/
launchctl unload ~/Library/LaunchAgents/com.benjamin.openviking-hermes-sync.plist 2>/dev/null
launchctl load ~/Library/LaunchAgents/com.benjamin.openviking-hermes-sync.plist
```

- [ ] **Step 3: Kick one run + verify**

```bash
launchctl start com.benjamin.openviking-hermes-sync
sleep 20
tail -30 ~/Library/Logs/openviking-hermes-sync.log
```
Expected: log shows `-> hermes-<name> ok` lines then `Done. Synced: N, Skipped: M`. On the immediate second run (`launchctl start` again) Synced should drop toward 0 (incremental working).

- [ ] **Step 4: Verify in OpenViking** (one tenant landed)

```bash
uv run --with httpx python3 - <<'PY'
# read-back smoke: list the hermes-claudehermes node via the same write path's client
# (or use mcp__openviking__search in a lane) — confirm content is present + redacted.
PY
```
Expected: the `hermes-claudehermes` tenant exists and its node content is the redacted MEMORY.md. (Simplest: in a Claude lane, `mcp__openviking__search_peer(query="hermes", peer_project="hermes-claudehermes")`.)

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/mem0-zeabur
git add deploy/com.benjamin.openviking-hermes-sync.plist
git commit -m "feat(hermes-sync): launchd 15-min timer plist"
```

---

## Self-Review

**Spec coverage** (`2026-07-09-openviking-sync.md`):
- Goal (live MEMORY.md → OpenViking, timely+incremental) → Tasks 2,4,6,7. ✓
- Reframe (per-cwd sync unit → tenant) → Tasks 2,3. ✓
- Option A polling sweep → Tasks 6,7. ✓
- Hard gate: redaction secret-shaped → Task 1 (+ enforced in `sync_once`, Task 6). ✓
- Hard gate: allow-list / exclude dispatch temps + catch-all included → Task 2 + Global Constraints. ✓
- Decision: new `hermes-<slug>` namespace → Task 3, Global Constraints. ✓
- Decision: ≤15 min → Task 7 (`StartInterval 900`). ✓
- Decision: state.db NOT in v1 → out of scope (MEMORY.md only). ✓
- Out of scope (correctly): Option B reply-seam, multi-user membership gate.

**Placeholder scan:** the Task 7 Step-4 read-back uses a heredoc comment rather than exact code — intentional, because the cleanest verification is `mcp__openviking__search_peer` from a lane, not a standalone script; the command given (search_peer) is exact. No other placeholders.

**Type consistency:** `iter_memory_files`, `tenant_for`, `node_uri`, `file_fingerprint`, `load_state`/`save_state`/`is_changed`, `tenant_key`, `write_node`, `sync_once` — names used in later tasks match their defining task. `write_node(key, uri, content)` and `tenant_key(tenant)` signatures consistent across Tasks 5–6. ✓

## Notes for the implementer
- Run tasks in order; each commit is green (tests pass) before moving on.
- The `redaction.py` change (Task 1) is the security gate — do not proceed past it if any secret test fails.
- If `uv run --with pytest` is slow first time, that's uv provisioning pytest; subsequent runs are cached.
- Do NOT `git add` the whole repo — the repo has untracked PNGs and `HANDOVER.md` (gitignored); add only the named files per step.
