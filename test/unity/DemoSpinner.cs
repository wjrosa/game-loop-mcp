using UnityEngine;

// The test scene's only behaviour: a cube that turns, plus one game-specific command registered
// with the listener, the way a real game adds its own.
public class DemoSpinner : MonoBehaviour
{
    public float degreesPerSecond = 45f;

    void Start()
    {
#if UNITY_EDITOR || DEVELOPMENT_BUILD
        GameLoopRpc.Register("spin", args =>
        {
            if (args.Length > 0) degreesPerSecond = float.Parse(args[0], System.Globalization.CultureInfo.InvariantCulture);
            return System.FormattableString.Invariant($"spin={degreesPerSecond} angle={transform.eulerAngles.y:0}");
        }, "spin <degrees per second>: change the cube's speed", write: true);
#endif
    }

    void Update() => transform.Rotate(0, degreesPerSecond * Time.deltaTime, 0);
}
