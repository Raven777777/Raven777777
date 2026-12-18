# minipi

[中文](README_zh.md)

A minimal-mode extension for pi: keep exactly one `powershell` tool and shrink the system prompt to `AGENT.md` + `TOOL.md`.

## Usage

```text
/minipi            # toggle on/off
/minipi on         # keep only the powershell tool, replace the system prompt with AGENT.md + TOOL.md
/minipi off        # restore the tool set from before it was turned on
/minipi status     # current state, shell in use, prompt size, active/saved tool counts
```

`/minipi` arguments support Tab completion. `pi --minipi` starts with minipi already on.

When enabled:

- The only tool is `powershell`; the tool set is re-locked before every run so other extensions cannot add
  theirs back.
- The system prompt contains only `AGENT.md` and `TOOL.md` from this directory, plus one line with the current
  working directory and shell. Edits to those two files take effect on the next turn, no reload needed.
- Tools registered by other extensions are all disabled; project context, skills, memory, the default
  `tools`/`rules`/`docs` sections and other extensions' prompt sections are bypassed. The transcript records
  the same small prompt, so they never leak back in as section patches either.
- State is stored per session branch; resuming a session or switching branches with `/tree` rebuilds it
  correctly. A session that ran while minipi was on is resumed with `powershell` only — that recorded lock is
  unlocked whenever the branch says minipi is off, so a session can never come back stuck in minipi mode.
- Enabling checks for `pwsh`: if it is missing it errors out and stays off; Windows PowerShell 5.1 only
  produces a warning but still works. Enabling also fails when `AGENT.md`/`TOOL.md` are missing or empty,
  or when the `powershell` tool is not available in this session (for example under `--tools read`).
- A failed enable never leaves the session on the locked loadout.
- If `AGENT.md` or `TOOL.md` becomes unreadable or empty while enabled, the last successfully loaded prompt is
  kept.

## Installation

Load temporarily:

```bash
pi -e C:/Users/21248/Documents/GitHub/minipi/index.ts
```

Install permanently:

```bash
pi install C:/Users/21248/Documents/GitHub/minipi
```

If you want a run environment that is *truly* minipi-only (no other extensions loaded):

```bash
pi -ne -e C:/Users/21248/Documents/GitHub/minipi/index.ts --minipi
```

## Tool

`powershell` reuses pi's built-in PowerShell tool implementation, so native behavior is preserved:

- `command`: the command or multi-line script to run.
- `cwd`: working directory for this call — absolute path, relative to the session directory, or `~`. If the
  directory does not exist the command is not run and an error is returned.
- `timeout`: timeout in seconds, optional, no default, capped at 2147483; on timeout the whole process tree is
  killed.
- Output is streamed as it runs; the model gets the last 2000 lines / 50KB, and when truncated the full output
  is saved to a temp file whose path is included in the result.
- Non-zero exit codes, timeouts and interrupts are error results, with the reason appended to the output.
- UTF-8 output without BOM, ANSI colors disabled, progress bars silenced — Chinese paths and logs are not
  mangled and no tokens are wasted.
- Every call is a fresh `pwsh -NoProfile -NonInteractive` process; variables do not persist across calls.
- A command that starts with `param(...)` or `using namespace` runs with nothing prepended (not even pi's
  UTF-8 prefix), so those scripts still parse.
- `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_MODEL` and other environment variables are available inside the
  command.

## Requirements

- On Windows, `pwsh` 7 is preferred; Windows PowerShell 5.1 works with a warning. On non-Windows, `pwsh` must
  be on `PATH`.
- `AGENT.md` and `TOOL.md` must exist and be non-empty; if missing or empty, enabling fails with a message and
  pi startup is unaffected.

## Limitations

Pi has no API to unload an extension at runtime. `/minipi on` can remove other extensions' tools and system
prompt, but event handlers of already-loaded extensions are still there; if some extension force-overrides the
system prompt after minipi, it can still take effect. For full isolation use the `-ne` launch shown above.