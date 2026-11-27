using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher {
    [STAThread]
    private static int Main(string[] args) {
        string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."));
        string script = Path.Combine(root, "Start-Workbench.ps1");
        if (args.Length == 1 && args[0] == "--check") return File.Exists(script) ? 0 : 1;
        if (!File.Exists(script)) {
            MessageBox.Show("没有找到工作台启动文件。请把本程序留在 Jws 的 artifacts\\desktop 目录。", "个人工作台");
            return 1;
        }
        try {
            var start = new ProcessStartInfo {
                FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe"),
                Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\"",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardError = true,
                RedirectStandardOutput = true
            };
            using (var process = Process.Start(start)) {
                string output = process.StandardOutput.ReadToEnd();
                string error = process.StandardError.ReadToEnd();
                process.WaitForExit();
                if (process.ExitCode != 0) {
                    MessageBox.Show("启动未完成：\n" + error, "个人工作台");
                    return process.ExitCode;
                }
            }
            return 0;
        } catch (Exception error) {
            MessageBox.Show(error.Message, "个人工作台启动失败");
            return 1;
        }
    }
}
