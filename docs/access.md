# pitimer access levels

Contract: piecosystem `docs/access-levels.md`. Levels: admin > setup > operate > content-creation > view.

## Env

| Var | Meaning |
|---|---|
| `PITIMER_ACCESS_ENFORCE` | `off` (default, as before), `log` (check and log refusals, serve anyway), `on` (401/403, and commands run from the list). Any other value stops the service at start. |
| `PITIMER_KEY_<LEVEL>` | Inbound key for one level, e.g. `PITIMER_KEY_OPERATE`. The legacy `PITIMER_API_KEY` counts as admin. |
| `<APP>_KEY_<LEVEL>` | Key pitimer gives an app when a step runs at that level, e.g. `PITUBE_KEY_OPERATE`. |
| `PITIMER_COMMANDS_FILE` | JSON command list. Replaces the built-in list when set. |

## Command list

```json
{ "commands": [
  { "name": "pitube", "argv": ["node", "/home/pi/apps/pitube/dist/cli.js"], "app": "PITUBE", "level": "operate" },
  { "name": "pisound", "argv": ["pisound"], "app": "PISOUND", "level": "operate", "sound": true },
  { "name": "pipoe", "argv": ["pipoe"], "app": "PIPOE", "level": "setup" }
] }
```

- `argv` defaults to `[name]`. Steps run with execFile, not a shell, when enforcement is `on`.
- A step matches by short name (`pitube status`) or by the argv prefix (`node /home/pi/apps/pitube/dist/cli.js status`).
- `tokenEnv` (default `<APP>_API_KEY`) is the env var the child receives its key in.
- `sound: true` marks pisound commands. A timer holding one needs a sound approval.

## Timers

- A timer stores `owner` (the `x-pi-actor` header, or `key:<level>`) and `level`. A timer's level is at most its creator's.
- Operate may create, edit, run and delete timers at or below its level, and only its own. Setup or admin may change any timer.
- Timers without an owner or level run at operate.
- Sound approval: `soundApproval: { fingerprint, confirmedBy: [first, second] }` in the save body. The fingerprint is the sha256 of the sound step lines, so any edit to them needs a new approval.
