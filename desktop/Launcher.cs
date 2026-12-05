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
        string errFile = Path.Combine(Path.GetTempPath(), "jws-launcher-" + Guid.NewGuid().ToString("N") + ".log");
        try {
            var switches = new System.Collections.Generic.List<string>();
            foreach (string raw in args) {
                string arg = raw.Trim();
                if (string.Equals(arg, "--dev", StringComparison.OrdinalIgnoreCase) || string.Equals(arg, "-Dev", StringComparison.OrdinalIgnoreCase)) switches.Add("-Dev");
                else if (string.Equals(arg, "--panel", StringComparison.OrdinalIgnoreCase) || string.Equals(arg, "-Panel", StringComparison.OrdinalIgnoreCase)) switches.Add("-Panel");
                else if (string.Equals(arg, "--devtools", StringComparison.OrdinalIgnoreCase) || string.Equals(arg, "-DevTools", StringComparison.OrdinalIgnoreCase)) switches.Add("-DevTools");
            }
            string extra = switches.Count > 0 ? " " + string.Join(" ", switches) : "";
            var start = new ProcessStartInfo {
                FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe"),
                Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\"" + extra,
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = false,
                RedirectStandardError = false
            };
            start.EnvironmentVariables["WORKBENCH_LAUNCHER_ERR"] = errFile;
            using (var process = Process.Start(start)) {
                if (process == null) {
                    MessageBox.Show("无法拉起 PowerShell 启动脚本。", "个人工作台启动失败");
                    return 1;
                }
                if (!process.WaitForExit(15000)) {
                    MessageBox.Show("启动器等待超时（15 秒），请检查 PowerShell 或运行 Start-Workbench.ps1 查看详细输出。", "个人工作台");
                    return 1;
                }
                if (process.ExitCode != 0) {
                    string detail = File.Exists(errFile) ? File.ReadAllText(errFile).Trim() : ("退出码 " + process.ExitCode);
                    MessageBox.Show("启动未完成：\n" + detail, "个人工作台");
                    return process.ExitCode;
                }
            }
            return 0;
        } catch (Exception error) {
            MessageBox.Show(error.Message, "个人工作台启动失败");
            return 1;
        } finally {
            try { if (File.Exists(errFile)) File.Delete(errFile); } catch { }
        }
    }
}
