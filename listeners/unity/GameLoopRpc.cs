// In-game listener for game-loop-mcp (https://github.com/wjrosa/game-loop-mcp), for Unity.
//
// Drop this file anywhere under Assets/. It compiles ONLY into the Editor and Development Builds,
// and even there it only listens when the process was started with GAME_RPC=1 (game-loop-mcp's
// launch tool sets it, plus GAME_RPC_PORT). A release build does not contain it.
//
// Commands arrive on a background thread and run in Update() on the main thread, so handlers may
// use any Unity API. Add your own from any script:
//
//   #if UNITY_EDITOR || DEVELOPMENT_BUILD
//   GameLoopRpc.Register("hp", args => $"{player.hp}/{player.maxHp}", "player hit points");
//   GameLoopRpc.Register("teleport", args => { player.transform.position = new Vector3(
//       float.Parse(args[0]), float.Parse(args[1]), float.Parse(args[2])); return "ok"; },
//       "teleport <x> <y> <z>", write: true);
//   #endif
//
// Built in: help, ping, arm, shot, scene, find, objects, timescale, load, quit. Wire format: PROTOCOL.md.
#if UNITY_EDITOR || DEVELOPMENT_BUILD
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using UnityEngine;
using UnityEngine.SceneManagement;

public sealed class GameLoopRpc : MonoBehaviour
{
    public delegate string Handler(string[] args);

    const float TimeoutSeconds = 15f;

    sealed class Command { public Handler Run; public string Help; public bool Write; }
    sealed class Request { public string Line; public string Reply; public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false); }

    static readonly Dictionary<string, Command> Commands = new Dictionary<string, Command>(StringComparer.OrdinalIgnoreCase);
    static readonly Queue<Request> Pending = new Queue<Request>();
    static GameLoopRpc instance;

    TcpListener listener;
    bool armed;
    float fps;

    /// <summary>Add or replace a command. write: refused until "arm write", and logged.</summary>
    public static void Register(string name, Handler run, string help = "", bool write = false)
    {
        lock (Commands) Commands[name] = new Command { Run = run, Help = help, Write = write };
    }

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    static void Boot()
    {
        if (Environment.GetEnvironmentVariable("GAME_RPC") != "1" || instance != null) return;
        int port = int.TryParse(Environment.GetEnvironmentVariable("GAME_RPC_PORT"), out int p) ? p : 47817;
        var go = new GameObject("GameLoopRpc") { hideFlags = HideFlags.HideInHierarchy };
        DontDestroyOnLoad(go);
        instance = go.AddComponent<GameLoopRpc>();
        instance.RegisterBuiltIns();
        instance.Listen(port);
    }

    void Listen(int port)
    {
        listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        new Thread(AcceptLoop) { IsBackground = true, Name = "GameLoopRpc" }.Start();
        Debug.Log($"[GameLoopRpc] listening on 127.0.0.1:{port}");
    }

    void AcceptLoop()
    {
        while (true)
        {
            TcpClient client;
            try { client = listener.AcceptTcpClient(); } catch { return; }   // listener stopped
            new Thread(() => Serve(client)) { IsBackground = true }.Start();
        }
    }

    static void Serve(TcpClient client)
    {
        using (client)
        using (var stream = client.GetStream())
        using (var reader = new StreamReader(stream, new UTF8Encoding(false)))
        using (var writer = new StreamWriter(stream, new UTF8Encoding(false)) { NewLine = "\n", AutoFlush = true })
        {
            string line;
            try
            {
                while ((line = reader.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    var request = new Request { Line = line };
                    lock (Pending) Pending.Enqueue(request);
                    string reply = request.Done.Wait(TimeSpan.FromSeconds(TimeoutSeconds))
                        ? request.Reply
                        : $"error: timeout after {TimeoutSeconds}s (the main thread is not running frames: loading, paused, or a modal dialog)";
                    if (request.Done.IsSet) request.Done.Dispose();
                    var body = new StringBuilder();
                    foreach (var l in (reply ?? "").Replace("\r", "").Split('\n'))
                        body.Append(l.StartsWith(".") ? "." + l : l).Append('\n');
                    if (reply == "") body.Clear();
                    writer.Write(body.Append(".\n").ToString());
                }
            }
            catch (IOException) { }   // the caller hung up
        }
    }

    void Update()
    {
        fps = Mathf.Lerp(fps, 1f / Mathf.Max(Time.unscaledDeltaTime, 1e-4f), 0.1f);
        for (int budget = 32; budget > 0; budget--)
        {
            Request request;
            lock (Pending) { if (Pending.Count == 0) return; request = Pending.Dequeue(); }
            Run(request);
        }
    }

    void Run(Request request)
    {
        string[] parts = Split(request.Line);
        string name = parts[0];
        string[] args = new string[parts.Length - 1];
        Array.Copy(parts, 1, args, 0, args.Length);
        Command command;
        lock (Commands) Commands.TryGetValue(name, out command);
        if (command == null) { Complete(request, $"error: unknown command '{name}' (help lists them)"); return; }
        if (command.Write && !armed) { Complete(request, $"error: '{name}' changes the game: send 'arm write' first"); return; }
        if (command.Write) Debug.Log($"[GameLoopRpc] write: {request.Line}");
        if (string.Equals(name, "shot", StringComparison.OrdinalIgnoreCase)) { StartCoroutine(Shot(request, args)); return; }
        try { Complete(request, command.Run(args) ?? ""); }
        catch (Exception e) { Complete(request, $"error: {e.GetType().Name}: {e.Message}"); }
    }

    static void Complete(Request request, string reply) { request.Reply = reply; request.Done.Set(); }

    // "a b" 'c d' e -> [a b, c d, e]
    static string[] Split(string line)
    {
        var parts = new List<string>();
        var current = new StringBuilder();
        char quote = '\0';
        foreach (char c in line)
        {
            if (quote != '\0') { if (c == quote) quote = '\0'; else current.Append(c); }
            else if (c == '"' || c == '\'') quote = c;
            else if (char.IsWhiteSpace(c)) { if (current.Length > 0) { parts.Add(current.ToString()); current.Clear(); } }
            else current.Append(c);
        }
        if (current.Length > 0) parts.Add(current.ToString());
        return parts.ToArray();
    }

    // ------------------------------------------------------------------ built-in commands
    void RegisterBuiltIns()
    {
        Register("help", _ =>
        {
            var rows = new List<string>();
            lock (Commands) foreach (var kv in Commands) rows.Add($"{kv.Key,-12} {(kv.Value.Write ? "[write] " : "")}{kv.Value.Help}");
            rows.Sort(StringComparer.OrdinalIgnoreCase);
            return string.Join("\n", rows);
        }, "list the commands");

        // Numbers are formatted culture-invariant: a German or Brazilian machine would otherwise
        // print time=1,5 and break every key=value parser and wait regex.
        Register("ping", _ => FormattableString.Invariant(
            $"pong pid={Pid()} scene={SceneManager.GetActiveScene().name} frame={Time.frameCount} fps={fps:0} time={Time.time:0.0} timeScale={Time.timeScale} write={(armed ? "armed" : "off")}"),
            "liveness and basic state (key=value)");

        Register("arm", args =>
        {
            armed = args.Length > 0 && string.Equals(args[0], "write", StringComparison.OrdinalIgnoreCase);
            return armed ? "write armed" : "write off";
        }, "arm write | arm off: allow or forbid commands that change the game");

        Register("shot", null, "shot <path.png> [maxWidth]: screenshot of the game view, UI included");

        Register("scene", _ =>
        {
            var rows = new List<string>();
            for (int i = 0; i < SceneManager.sceneCount; i++)
            {
                var s = SceneManager.GetSceneAt(i);
                rows.Add($"{s.name} (build index {s.buildIndex}){(s == SceneManager.GetActiveScene() ? " active" : "")}{(s.isLoaded ? "" : " loading")}");
            }
            return string.Join("\n", rows);
        }, "loaded scenes");

        Register("objects", args =>
        {
            string filter = args.Length > 0 ? args[0] : null;
            var rows = new List<string>();
            foreach (var root in SceneManager.GetActiveScene().GetRootGameObjects())
                foreach (var t in root.GetComponentsInChildren<Transform>(true))
                    if ((filter == null || t.name.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0) && rows.Count < 200)
                        rows.Add($"{Path(t)}{(t.gameObject.activeInHierarchy ? "" : " (inactive)")} pos={V(t.position)}");
            return rows.Count == 0 ? "(none)" : string.Join("\n", rows);
        }, "objects [filter]: GameObjects in the active scene (max 200)");

        Register("find", args =>
        {
            if (args.Length == 0) return "error: find <name or path>";
            var go = GameObject.Find(args[0]);
            if (go == null) return $"not found: {args[0]}";
            var t = go.transform;
            var comps = new List<string>();
            foreach (var c in go.GetComponents<Component>()) comps.Add(c == null ? "(missing script)" : c.GetType().Name);
            return $"{Path(t)} active={go.activeInHierarchy} pos={V(t.position)} rot={V(t.eulerAngles)} scale={V(t.localScale)}\ncomponents: {string.Join(", ", comps)}";
        }, "find <name|path>: one GameObject's transform and components");

        Register("timescale", args =>
        {
            if (args.Length > 0) Time.timeScale = float.Parse(args[0], System.Globalization.CultureInfo.InvariantCulture);
            return FormattableString.Invariant($"timeScale={Time.timeScale}");
        }, "timescale <x>: speed the game up or freeze it (0)", write: true);

        Register("load", args =>
        {
            if (args.Length == 0) return "error: load <scene name|build index>";
            if (int.TryParse(args[0], out int index)) SceneManager.LoadScene(index); else SceneManager.LoadScene(args[0]);
            return $"loading {args[0]} (wait for scene= in ping)";
        }, "load <scene>: load a scene by name or build index", write: true);

        Register("quit", _ =>
        {
            Application.Quit();
#if UNITY_EDITOR
            UnityEditor.EditorApplication.isPlaying = false;
#endif
            return "quitting";
        }, "close the game", write: true);
    }

    static string Path(Transform t) => t.parent == null ? t.name : Path(t.parent) + "/" + t.name;

    static string V(Vector3 v) => FormattableString.Invariant($"{v.x:0.###},{v.y:0.###},{v.z:0.###}");

    // The server uses pid= to find the window and to close it; not every platform exposes it.
    static string Pid()
    {
        try { return System.Diagnostics.Process.GetCurrentProcess().Id.ToString(); }
        catch { return "?"; }
    }

    IEnumerator Shot(Request request, string[] args)
    {
        if (args.Length == 0) { Complete(request, "error: shot <path.png> [maxWidth]"); yield break; }
        yield return new WaitForEndOfFrame();
        Texture2D full = null, small = null;
        try
        {
            full = ScreenCapture.CaptureScreenshotAsTexture();
            Texture2D image = full;
            int maxWidth = args.Length > 1 && int.TryParse(args[1], out int w) ? w : 0;
            if (maxWidth > 0 && full.width > maxWidth)
            {
                int height = Mathf.RoundToInt(full.height * (float)maxWidth / full.width);
                var rt = RenderTexture.GetTemporary(maxWidth, height, 0);
                Graphics.Blit(full, rt);
                var previous = RenderTexture.active;
                RenderTexture.active = rt;
                small = new Texture2D(maxWidth, height, TextureFormat.RGB24, false);
                small.ReadPixels(new Rect(0, 0, maxWidth, height), 0, 0);
                small.Apply();
                RenderTexture.active = previous;
                RenderTexture.ReleaseTemporary(rt);
                image = small;
            }
            string path = System.IO.Path.GetFullPath(args[0]);
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path));
            File.WriteAllBytes(path, image.EncodeToPNG());
            Complete(request, $"saved {path} ({image.width}x{image.height})");
        }
        catch (Exception e) { Complete(request, $"error: {e.GetType().Name}: {e.Message}"); }
        finally
        {
            if (full != null) Destroy(full);
            if (small != null) Destroy(small);
        }
    }

    void OnDestroy()
    {
        try { listener?.Stop(); } catch { }
        if (instance == this) instance = null;
    }
}
#endif
