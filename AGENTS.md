# NIFTY Terminal: canonical workspace

The only active project directory is `D:\Python\Git\Terminal`.

- Perform all future source edits, tests, scripts, generated project files and coding work in this directory.
- Do not switch to, create, or edit an alternate Terminal worktree unless the user explicitly asks.
- The former `C:\Users\Sravan\.codex\worktrees\f0fd\Terminal` checkout is retained only as a recovery/reference snapshot. Its code and `.local` database are no longer the active project.
- Preserve existing uncommitted work. Do not reset, replace or discard changes without explicit authorization.
- Run the collector from the canonical directory: `python server/service.py`. Its runtime files belong in this project's ignored `.local` directory.
- Keep imports, local links and run commands relative to the project. Keep FYERS credentials, login tokens, databases and logs out of tracked files.
- Migration backups are in `.local/migration-backups/`; treat them as archives, not development sources.
