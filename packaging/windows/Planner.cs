using System;
using System.IO;
using System.Text;
using System.Security.Cryptography;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Planner {
    static readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "UAVPlannerData");
    static string ConfigPath { get { return Path.Combine(data, "online.dat"); } }
    static readonly string[] keys = { "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "OPENAI_VISION_MODEL" };
    static readonly string[] defaults = { "", "https://maas.qianwenaiapi.com/compatible-mode/v1", "qwen3.8-flash", "qwen3-vl-plus" };

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr sa, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr j, int type, IntPtr info, int len);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr h);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    static void Log(string s) {
        try { File.AppendAllText(Path.Combine(data, "launcher.log"), DateTime.Now.ToString("s") + " " + s + "\r\n"); } catch {}
    }

    static string InferVisionApi(string baseUrl) {
        Uri u;
        if (Uri.TryCreate(baseUrl, UriKind.Absolute, out u) && string.Equals(u.Host, "api.openai.com", StringComparison.OrdinalIgnoreCase))
            return "responses";
        return "qwen_chat";
    }

    static string[] ReadEnvDefaults() {
        var result = (string[])defaults.Clone();
        foreach (var candidate in new[] { Path.Combine(root, ".env"), Path.Combine(root, "app", ".env") }) {
            if (!File.Exists(candidate)) continue;
            foreach (var raw in File.ReadAllLines(candidate, Encoding.UTF8)) {
                var line = raw.Trim();
                if (line == "" || line.StartsWith("#")) continue;
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                var k = line.Substring(0, eq).Trim();
                var v = line.Substring(eq + 1).Trim();
                if (v.Length >= 2 && ((v[0] == '\'' && v[v.Length - 1] == '\'') || (v[0] == '"' && v[v.Length - 1] == '"')))
                    v = v.Substring(1, v.Length - 2);
                int idx = Array.IndexOf(keys, k);
                if (idx >= 0) result[idx] = v;
            }
            break;
        }
        return result;
    }

    static string[] ReadConfig() {
        var result = ReadEnvDefaults();
        if (!File.Exists(ConfigPath)) return result;
        try {
            var saved = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(ConfigPath), null, DataProtectionScope.CurrentUser)).Split('\n');
            for (int i = 0; i < result.Length && i < saved.Length; i++) result[i] = saved[i];
        } catch (Exception ex) {
            Log("ReadConfig error: " + ex.Message);
        }
        return result;
    }

    static void WriteConfigFromStdin() {
        Directory.CreateDirectory(data);
        using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {
            string text = reader.ReadToEnd();
            byte[] encrypted = ProtectedData.Protect(Encoding.UTF8.GetBytes(text), null, DataProtectionScope.CurrentUser);
            string tmp = ConfigPath + ".tmp";
            File.WriteAllBytes(tmp, encrypted);
            if (File.Exists(ConfigPath)) File.Delete(ConfigPath);
            File.Move(tmp, ConfigPath);
        }
    }

    static string FindEdge() {
        foreach (var candidate in new[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe")
        }) {
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    static Process OpenBrowser(string url) {
        string edge = FindEdge();
        if (edge != null) {
            string profile = Path.Combine(data, "Browser");
            Directory.CreateDirectory(profile);
            var args = "--app=" + url + " --no-first-run --no-default-browser-check --disable-background-mode --window-size=1480,920 --user-data-dir=\"" + profile + "\"";
            return Process.Start(new ProcessStartInfo(edge, args) { UseShellExecute = false });
        }
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        return null;
    }

    static void StopService(Process service, ref IntPtr job) {
        if (service != null) {
            try {
                if (!service.HasExited) {
                    service.StandardInput.WriteLine("quit");
                    service.WaitForExit(5000);
                }
            } catch {}
            try { if (!service.HasExited) service.Kill(); } catch {}
            service.Dispose();
        }
        if (job != IntPtr.Zero) {
            CloseHandle(job);
            job = IntPtr.Zero;
        }
    }

    [STAThread] static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--write-config") {
            try { WriteConfigFromStdin(); return 0; }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 1; }
        }

        Directory.CreateDirectory(data);
        Directory.CreateDirectory(Path.Combine(data, "YOLO"));
        foreach (string scene in new[] { "City", "Forest" })
            Directory.CreateDirectory(Path.Combine(root, "app", scene, "output"));

        bool first;
        using (var single = new Mutex(true, @"Local\UAVPlannerDesktop01", out first)) {
            if (!first) {
                try { OpenBrowser("http://127.0.0.1:8765/web/index.html"); } catch {}
                return 0;
            }

            Process service = null;
            IntPtr job = IntPtr.Zero;
            try {
                var psi = new ProcessStartInfo(Path.Combine(root, "node.exe"), "app/service.cjs --serve") {
                    WorkingDirectory = root,
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                psi.EnvironmentVariables.Remove("NODE_OPTIONS");
                psi.EnvironmentVariables.Remove("NODE_PATH");
                var vals = ReadConfig();
                for (int i = 0; i < keys.Length; i++) psi.EnvironmentVariables[keys[i]] = vals[i];
                psi.EnvironmentVariables["OPENAI_VISION_API"] = InferVisionApi(vals[1]);
                psi.EnvironmentVariables["YOLO_CONFIG_DIR"] = Path.Combine(data, "YOLO");

                service = Process.Start(psi);
                job = CreateJobObject(IntPtr.Zero, null);
                IntPtr block = Marshal.AllocHGlobal(144);
                try {
                    Marshal.Copy(new byte[144], 0, block, 144);
                    Marshal.WriteInt32(block, 16, 0x2000); // KILL_ON_JOB_CLOSE
                    if (!SetInformationJobObject(job, 9, block, 144) || !AssignProcessToJobObject(job, service.Handle))
                        throw new Exception("无法创建独立进程组。");
                } finally {
                    Marshal.FreeHGlobal(block);
                }

                string webUrl = null;
                string startError = null;
                var ready = new ManualResetEventSlim(false);
                service.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) {
                    if (e.Data == null) { ready.Set(); return; }
                    if (e.Data.StartsWith("@WEB_READY ")) { webUrl = e.Data.Substring(11).Trim(); ready.Set(); }
                    else if (e.Data.StartsWith("@ERROR ")) { startError = e.Data.Substring(7).Trim(); Log(e.Data); ready.Set(); }
                };
                service.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) {
                    if (!string.IsNullOrEmpty(e.Data)) Log("stderr: " + e.Data);
                };
                service.BeginOutputReadLine();
                service.BeginErrorReadLine();

                if (!ready.Wait(15000) || string.IsNullOrEmpty(webUrl)) {
                    throw new Exception(startError ?? "操作页面服务启动超时，请检查 8765 和 8775 端口是否被占用。");
                }

                var browser = OpenBrowser(webUrl);
                if (browser != null) {
                    // Wait until either the dedicated Edge app window closes or the backend exits.
                    while (!service.HasExited && !browser.HasExited) {
                        browser.WaitForExit(400);
                    }
                    browser.Dispose();
                } else {
                    using (var window = new Form { Text = "UAV Planner", Width = 410, Height = 155,
                        StartPosition = FormStartPosition.CenterScreen }) {
                        window.Controls.Add(new Label { Text = "操作平台已在默认浏览器打开。关闭此窗口将退出仿真和后台服务。",
                            Dock = DockStyle.Fill, Padding = new Padding(12) });
                        var stop = new Button { Text = "退出 UAV Planner", Dock = DockStyle.Bottom, Height = 36 };
                        stop.Click += delegate { window.Close(); };
                        window.Controls.Add(stop);
                        using (var timer = new System.Windows.Forms.Timer { Interval = 500 }) {
                            timer.Tick += delegate { if (service.HasExited) window.Close(); };
                            timer.Start();
                            Application.Run(window);
                        }
                    }
                }
                return 0;
            } catch (Exception ex) {
                Log("Fatal: " + ex.Message);
                MessageBox.Show(ex.Message, "UAV Planner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            } finally {
                StopService(service, ref job);
            }
        }
    }
}
