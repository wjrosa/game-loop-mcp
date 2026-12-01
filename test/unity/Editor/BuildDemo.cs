// Builds the Unity end-to-end test player: one scene with a camera, a light and a spinning cube,
// as a Windows Development Build (the only kind that contains GameLoopRpc).
// Run by test/unity-e2e.ps1 through -executeMethod BuildDemo.Build.
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class BuildDemo
{
    public static void Build()
    {
        var scene = EditorSceneManager.NewScene(NewSceneSetup.DefaultGameObjects, NewSceneMode.Single);
        var cube = GameObject.CreatePrimitive(PrimitiveType.Cube);
        cube.name = "Spinner";
        cube.AddComponent<DemoSpinner>();
        Camera.main.transform.position = new Vector3(0, 1, -4);
        Camera.main.transform.LookAt(Vector3.zero);
        EditorSceneManager.SaveScene(scene, "Assets/Demo.unity");

        PlayerSettings.companyName = "GameLoopMcp";
        PlayerSettings.productName = "GameLoopDemo";
        PlayerSettings.fullScreenMode = FullScreenMode.Windowed;
        PlayerSettings.defaultScreenWidth = 800;
        PlayerSettings.defaultScreenHeight = 450;
        PlayerSettings.resizableWindow = true;
        PlayerSettings.runInBackground = true;

        var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
        {
            scenes = new[] { "Assets/Demo.unity" },
            locationPathName = "Build/GameLoopDemo.exe",
            target = BuildTarget.StandaloneWindows64,
            options = BuildOptions.Development,
        });
        Debug.Log($"BuildDemo: {report.summary.result}, {report.summary.totalErrors} errors");
        EditorApplication.Exit(report.summary.result == UnityEditor.Build.Reporting.BuildResult.Succeeded ? 0 : 1);
    }
}
