"""In-game listener for game-loop-mcp, for games written in Python. Standard library only.

    from gameloop_rpc import GameLoopRpc
    rpc = GameLoopRpc.from_environment()          # None unless the process has GAME_RPC=1
    if rpc:
        rpc.register("pos", lambda args: f"{player.x} {player.y}", "player position")
        rpc.register("teleport", teleport, "teleport <x> <y>", write=True)
        rpc.start()
    ...
    while running:                                # your game loop
        if rpc: rpc.pump()                        # runs queued commands on THIS thread
        update(); draw()

Commands arrive on a background thread but run inside pump(), i.e. on the game's own thread,
between frames: handlers may touch game state freely. A command waits at most 15 s for a pump();
if the loop is blocked (loading, a modal dialog) the caller gets a timeout instead of a hang.
Wire format and the built-in commands: PROTOCOL.md.
"""
import os
import queue
import shlex
import socket
import threading
import time

TIMEOUT_SECONDS = 15


class GameLoopRpc:
    def __init__(self, port=47817, host="127.0.0.1", log=None):
        self.host, self.port = host, int(port)
        self.armed = False
        self.frame = 0
        self.log = log or (lambda message: None)
        self._commands = {}
        self._queue = queue.Queue()
        self._started = time.time()
        self.register("help", self._help, "list the commands")
        self.register("ping", self._ping, "liveness and basic state (key=value)")
        self.register("arm", self._arm, "arm write | arm off: allow or forbid commands that change the game")

    @classmethod
    def from_environment(cls, **kwargs):
        """The listener only exists when the launcher set GAME_RPC=1 (game-loop-mcp does)."""
        if os.environ.get("GAME_RPC") != "1":
            return None
        return cls(port=int(os.environ.get("GAME_RPC_PORT", "47817")), **kwargs)

    def register(self, name, handler, help_text="", write=False):
        """handler(args: list[str]) -> str. write=True: refused until 'arm write', and logged."""
        self._commands[name.lower()] = (handler, help_text, write)

    def start(self):
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((self.host, self.port))
        server.listen(4)
        threading.Thread(target=self._accept, args=(server,), daemon=True).start()
        self.log(f"game-loop rpc listening on {self.host}:{self.port}")
        return self

    def pump(self, budget=32):
        """Call once per frame from the game loop: runs queued commands on this thread."""
        self.frame += 1
        for _ in range(budget):
            try:
                request = self._queue.get_nowait()
            except queue.Empty:
                return
            request["reply"] = self._run(request["line"])
            request["done"].set()

    # ------------------------------------------------------------------ internals
    def _accept(self, server):
        while True:
            conn, _ = server.accept()
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn):
        with conn, conn.makefile("r", encoding="utf-8", newline="\n") as reader:
            for line in reader:
                line = line.strip()
                if not line:
                    continue
                request = {"line": line, "reply": None, "done": threading.Event()}
                self._queue.put(request)
                if request["done"].wait(TIMEOUT_SECONDS):
                    reply = request["reply"]
                else:
                    reply = f"error: timeout after {TIMEOUT_SECONDS}s (the game loop is not calling pump)"
                body = "".join(("." + l if l.startswith(".") else l) + "\n" for l in str(reply).splitlines())
                try:
                    conn.sendall((body + ".\n").encode("utf-8"))
                except OSError:
                    return

    def _run(self, line):
        try:
            parts = shlex.split(line)
        except ValueError:
            parts = line.split()
        name, args = parts[0].lower(), parts[1:]
        entry = self._commands.get(name)
        if entry is None:
            return f"error: unknown command '{name}' (help lists them)"
        handler, _, write = entry
        if write and not self.armed:
            return f"error: '{name}' changes the game: send 'arm write' first"
        if write:
            self.log(f"write: {line}")
        try:
            result = handler(args)
            return "" if result is None else str(result)
        except Exception as e:  # a bad command must never take the game down
            return f"error: {type(e).__name__}: {e}"

    def _help(self, args):
        rows = []
        for name in sorted(self._commands):
            _, text, write = self._commands[name]
            rows.append(f"{name:<12} {'[write] ' if write else ''}{text}")
        return "\n".join(rows)

    def _ping(self, args):
        return f"pong pid={os.getpid()} frame={self.frame} uptime={time.time() - self._started:.0f}s write={'armed' if self.armed else 'off'}"

    def _arm(self, args):
        if args and args[0].lower() == "write":
            self.armed = True
            self.log("write armed")
            return "write armed"
        self.armed = False
        return "write off"
