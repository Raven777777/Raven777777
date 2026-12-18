# powershell

Runs a PowerShell command and returns stdout/stderr. Uses PowerShell 7 (`pwsh`) when available; on Windows falls back to Windows PowerShell 5.1 with a warning.

Arguments:
- `command` (string, required): PowerShell command or multiline script.
- `cwd` (string, optional): directory for this call: absolute, relative to the session directory, or `~`. A missing directory stops the call before the command runs.
- `timeout` (number, optional): seconds before the process tree is killed; no default, maximum 2147483.

Behaviour:
- Fresh `pwsh -NoProfile -NonInteractive` process per call; no state carries over.
- Output streams while the command runs. The model gets the last 2000 lines / 50KB; when that cuts text off, the full output is saved to a temp file and its path is shown.
- Non-zero exit code, timeout, and abort are error results, with the reason at the end of the output.
- Output is UTF-8 without BOM, with ANSI colour and progress bars off, so Chinese paths and logs survive the pipe.
- `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_MODEL`, `PI_PROVIDER`, and `PI_REASONING_LEVEL` are set.
- On Windows PowerShell 5.1, avoid PowerShell 7-only syntax (`?:`, `??`, `&&`, `||`, `-Encoding utf8NoBOM`); for BOM-free writes use `[IO.File]::WriteAllText`.
- A command that starts with `param(...)` or `using namespace` runs with nothing prepended, so those scripts parse as written.

Recipes:
- list: `Get-ChildItem -Force`
- read: `Get-Content -Raw .\README.md`
- number lines: `$i=0; Get-Content .\file.ts | ForEach-Object { $i++; "{0,5}  {1}" -f $i, $_ }`
- search: `rg -n --no-heading "minipi" .` or `Select-String -Path *.ts -Pattern "minipi"`
- write: `[IO.File]::WriteAllText((Join-Path $PWD 'out.txt'), "hello")`
- edit exactly: `$p='.\a.ts'; $f=[IO.File]::ReadAllText($p); [IO.File]::WriteAllText($p, $f.Replace('old text','new text'))`
- json: `Get-Content -Raw .\package.json | ConvertFrom-Json | Select-Object name, version`
