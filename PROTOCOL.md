# The listener protocol

What a game has to implement so `game-loop-mcp` can drive it. It's small on purpose, so a listener fits in
one file in any engine or language. `listeners/unity` and `listeners/python` are complete examples.

## Arming

- The listener exists only in **development builds**. A release build shouldn't contain it.
- Even there it listens only when the process environment has **`GAME_RPC=1`**. The port comes from
  **`GAME_RPC_PORT`** (default `47817`). `game-loop-mcp` sets both when it launches the game.
- Never arm it from a file or a saved setting. A flag left behind changes how the next normal run of the
  game behaves, and nobody remembers why.
- Bind to `127.0.0.1` only.

## Wire format

TCP to `127.0.0.1:<port>`. A connection can carry any number of commands, one at a time:

```
client:  <command> [args...]\n
game:    <output line>\n
         <output line>\n
         .\n
```

- A command is one line of whitespace-separated words. Quotes (`"..."` or `'...'`) group words.
- The reply is the command's output, then a line holding only `.`. An empty output is just `.\n`.
- **Dot-stuffing:** an output line that starts with `.` is sent with one more `.` in front, and the client
  strips it. This is the SMTP rule, so a line `.` inside the output can't end the reply early.
- Errors are ordinary output starting with `error:`. The connection stays usable.

## Threading

Commands arrive on a socket thread but must **run on the game's main thread**, between frames, so
handlers can touch game state and engine APIs. The listener queues each command and its game loop drains
the queue once per frame. If the frame loop is blocked (loading, a modal dialog, a breakpoint), the
listener answers `error: timeout ...` after about 15 s instead of hanging the caller.

## Commands every listener provides

| command | kind | reply |
|---|---|---|
| `help` | read | one line per command: `name  [write] description` |
| `ping` | read | `pong` plus `key=value` pairs. **Include `pid=<process id>`** (the server uses it to find the window and to close the game) and anything worth waiting on: `scene=`, `frame=`, `fps=`, `write=armed\|off` |
| `arm write` / `arm off` | read | allows or forbids **write** commands for this process |
| `shot <path> [maxWidth]` | read, optional | saves a PNG of what the player sees (UI included), downscaled to `maxWidth` if wider, and answers `saved <path> ...`. Without it, the server falls back to capturing the window (Windows only) |
| `quit` | write | closes the game normally |

## Write commands

A command that changes the game (moves the player, spends money, loads a level, sends something to a
server) is registered as **write**. Until `arm write` it answers
`error: '<name>' changes the game: send 'arm write' first`. Every write command that runs is logged with
its arguments. Reads never need arming, so an agent can look around freely and has to say out loud when
it starts changing things.

## What the server adds around it

`game-loop-mcp` does the parts that don't belong in the game:

- **launch** with the arming environment, refusing if an instance already runs;
- **wait** for a state by polling a command until its output matches a regular expression;
- **screenshot** returned to the agent as an image;
- **log** tail;
- **close** that asks politely and never force-kills.

A killed online game can leave its account logged in on the server, and the next login gets refused,
which looks exactly like the server being down.
