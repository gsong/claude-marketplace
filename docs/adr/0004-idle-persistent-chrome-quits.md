# A persistent Chrome that connect opened quits when idle

Nothing used to quit a repo's persistent Chrome that `connect` opened. On 2026-12-20, one on grey had been up for 22 hours (#251). While that Chrome runs, any program on the same Mac can drive it through its debugging port, with no password, and use its sign-ins. Quitting it costs only a start-up, because the sign-ins stay in the profile. George decided on 2027-01-01 that it should close when idle on every Mac.

`connect` now starts Chrome with `browser-start --quit-when-idle`. When that opens Chrome, it starts `quit-idle` in the background for that one Chrome. `quit-idle` quits it after 30 minutes with no client on its port, the share watcher's rule.

`~/.config/agent-browser/idle/<port>` is the Chrome's mark. It holds the Chrome's PID and its `quit-idle`'s PID:

- A Chrome with no mark is never quit. The user opened it, or the share watcher did and quits it itself.
- `browser-start` without the flag removes the mark, so a user who starts Chrome by hand keeps it, even when `connect` opened it.
- Each `connect` starts a new `quit-idle`, which takes over the mark. The old one sees that and ends. So the idle time counts from 0 again, and a `quit-idle` that was killed is replaced.

## Considered options

- **A launchd job on each Mac.** Rejected: each Mac would need setup outside the plugin, and the job would still need a mark to spare the user's own Chrome.
- **The SessionEnd hook.** Rejected: several sessions in one repo share the Chrome, and a session that stays open all day would keep it up.
- **The sweep that `connect` runs.** Rejected: a Chrome would stay up until someone ran `connect` again, which may be days.

## Consequences

- A live session that pauses for long enough loses its Chrome. Its helper detaches after 15 idle minutes, and Chrome quits 30 minutes later. The agent runs `connect` again.
- A user who signs in by hand in a Chrome that `connect` opened does not count as a client. `mise run browser:start` keeps that Chrome open.
- When `quit-idle` is killed, its Chrome stays up until the next `connect` in that repo, and is watched from then on.
- A Chrome already open when the plugin is updated has no mark, so it stays up until someone quits it.
