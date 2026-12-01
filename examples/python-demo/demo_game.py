"""A tiny tkinter "game" wired to game-loop-mcp: a square you can move with the arrow keys, or
through the listener. Used by test/selftest.js, and the shortest example of the listener.

    python demo_game.py                  plain game, no listener
    GAME_RPC=1 python demo_game.py       listener on 127.0.0.1:$GAME_RPC_PORT (default 47817)
"""
import os
import sys
import time
import tkinter as tk

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "listeners", "python"))
from gameloop_rpc import GameLoopRpc  # noqa: E402

LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "demo_game.log")


def log(message):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{time.strftime('%H:%M:%S')} {message}\n")


root = tk.Tk()
root.title("game-loop-mcp demo")
canvas = tk.Canvas(root, width=640, height=360, background="#1b1f2a", highlightthickness=0)
canvas.pack()
state = {"x": 300, "y": 160, "color": "#f2b134"}
square = canvas.create_rectangle(0, 0, 40, 40, fill=state["color"], outline="")


def move(dx, dy):
    state["x"] = max(0, min(600, state["x"] + dx))
    state["y"] = max(0, min(320, state["y"] + dy))


root.bind("<Left>", lambda e: move(-10, 0))
root.bind("<Right>", lambda e: move(10, 0))
root.bind("<Up>", lambda e: move(0, -10))
root.bind("<Down>", lambda e: move(0, 10))

rpc = GameLoopRpc.from_environment(log=log)
if rpc:
    base_ping = rpc._ping
    rpc.register("ping", lambda a: f"{base_ping(a)} scene=demo pos={state['x']},{state['y']}", "liveness, scene and square position")
    rpc.register("pos", lambda a: f"{state['x']} {state['y']}", "square position")
    rpc.register("move", lambda a: (move(int(a[0]), int(a[1])), f"{state['x']} {state['y']}")[1], "move <dx> <dy>", write=True)
    rpc.register("color", lambda a: (state.update(color=a[0]), canvas.itemconfigure(square, fill=a[0]), a[0])[2], "color <name|#rrggbb>", write=True)
    rpc.register("quit", lambda a: (root.after(50, root.destroy), "quitting")[1], "close the game", write=True)
    rpc.start()


def tick():
    if rpc:
        rpc.pump()
    canvas.coords(square, state["x"], state["y"], state["x"] + 40, state["y"] + 40)
    root.after(16, tick)


log("demo started" + (" with listener" if rpc else ""))
tick()
root.mainloop()
log("demo closed")
