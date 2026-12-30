using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Windows.Forms;
using System.Reflection;
using System.Linq;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Security.Cryptography;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32;

static class SetupUi {
    public static readonly Color Bg0 = Color.FromArgb(11, 18, 24);
    public static readonly Color Bg1 = Color.FromArgb(14, 23, 30);
    public static readonly Color Bg2 = Color.FromArgb(17, 27, 35);
    public static readonly Color Bg3 = Color.FromArgb(23, 36, 48);
    public static readonly Color Bg4 = Color.FromArgb(31, 47, 60);
    public static readonly Color Line = Color.FromArgb(42, 59, 72);
    public static readonly Color LineSoft = Color.FromArgb(34, 50, 62);
    public static readonly Color Text1 = Color.FromArgb(230, 238, 243);
    public static readonly Color Text2 = Color.FromArgb(163, 180, 192);
    public static readonly Color Text3 = Color.FromArgb(127, 147, 161);
    public static readonly Color Accent = Color.FromArgb(94, 219, 192);
    public static readonly Color AccentHover = Color.FromArgb(139, 235, 214);
    public static readonly Color AccentInk = Color.FromArgb(6, 36, 30);
    public static readonly Color AccentSoft = Color.FromArgb(22, 58, 54);
    public static readonly Color Info = Color.FromArgb(108, 182, 255);

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    public static void ApplyDarkTitleBar(IntPtr handle) {
        try {
            int dark = 1;
            if (DwmSetWindowAttribute(handle, 20, ref dark, 4) != 0)
                DwmSetWindowAttribute(handle, 19, ref dark, 4);
        } catch {}
    }

    public static GraphicsPath RoundRect(RectangleF r, float radius) {
        var path = new GraphicsPath();
        float d = Math.Min(radius * 2f, Math.Min(r.Width, r.Height));
        if (d <= 0.5f) { path.AddRectangle(r); return path; }
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    public static void DrawEmblem(Graphics g, RectangleF box) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var bg = RoundRect(box, box.Width * 0.24f))
        using (var br = new SolidBrush(AccentSoft))
        using (var pen = new Pen(Color.FromArgb(72, Accent), 1.2f)) {
            g.FillPath(br, bg);
            g.DrawPath(pen, bg);
        }
        float cx = box.X + box.Width / 2f, cy = box.Y + box.Height / 2f;
        float arm = box.Width * 0.22f, rr = box.Width * 0.11f;
        using (var armPen = new Pen(Accent, Math.Max(1.6f, box.Width * 0.06f))) {
            armPen.StartCap = armPen.EndCap = LineCap.Round;
            g.DrawLine(armPen, cx - arm, cy - arm, cx + arm, cy + arm);
            g.DrawLine(armPen, cx - arm, cy + arm, cx + arm, cy - arm);
        }
        foreach (var pt in new[] { new PointF(cx - arm, cy - arm), new PointF(cx + arm, cy - arm), new PointF(cx - arm, cy + arm), new PointF(cx + arm, cy + arm) }) {
            using (var fill = new SolidBrush(Bg2))
            using (var pen = new Pen(pt.Y < cy ? Info : Accent, Math.Max(1.3f, box.Width * 0.045f))) {
                g.FillEllipse(fill, pt.X - rr, pt.Y - rr, rr * 2, rr * 2);
                g.DrawEllipse(pen, pt.X - rr, pt.Y - rr, rr * 2, rr * 2);
            }
        }
        float core = box.Width * 0.095f;
        using (var br = new SolidBrush(Accent))
            g.FillPolygon(br, new[] { new PointF(cx, cy - core), new PointF(cx + core, cy), new PointF(cx, cy + core), new PointF(cx - core, cy) });
    }
}

class DarkBtn : Control {
    public Color FillColor = SetupUi.Bg3, HoverColor = SetupUi.Bg4, BorderColor = SetupUi.Line, HoverBorder = SetupUi.Text3, TextColor = SetupUi.Text1;
    public float Radius = 8f;
    bool hovered;

    public DarkBtn() {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        Cursor = Cursors.Hand;
        BackColor = SetupUi.Bg0;
        Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
    }

    protected override void OnMouseEnter(EventArgs e) { hovered = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { hovered = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnEnabledChanged(EventArgs e) { Cursor = Enabled ? Cursors.Hand : Cursors.Default; Invalidate(); base.OnEnabledChanged(e); }

    protected override void OnPaint(PaintEventArgs e) {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        var rect = new RectangleF(0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
        var fill = !Enabled ? SetupUi.Bg2 : (hovered ? HoverColor : FillColor);
        var border = !Enabled ? SetupUi.LineSoft : (hovered ? HoverBorder : BorderColor);
        var fg = !Enabled ? Color.FromArgb(95, 114, 128) : TextColor;
        using (var path = SetupUi.RoundRect(rect, Radius))
        using (var br = new SolidBrush(fill))
        using (var pen = new Pen(border, 1f)) {
            g.FillPath(br, path);
            g.DrawPath(pen, path);
        }
        TextRenderer.DrawText(g, Text, Font, new Rectangle(0, 0, Width, Height), fg, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
    }
}

class DarkProgress : Control {
    int val;
    public int Value {
        get { return val; }
        set { val = Math.Max(0, Math.Min(100, value)); Invalidate(); }
    }
    public DarkProgress() {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        BackColor = SetupUi.Bg0;
    }
    protected override void OnPaint(PaintEventArgs e) {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var rect = new RectangleF(0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
        float r = rect.Height / 2f;
        using (var track = SetupUi.RoundRect(rect, r))
        using (var br = new SolidBrush(SetupUi.Bg3))
        using (var pen = new Pen(SetupUi.LineSoft, 1f)) {
            g.FillPath(br, track);
            if (val > 0) {
                float w = Math.Max(rect.Height, rect.Width * val / 100f);
                using (var fillPath = SetupUi.RoundRect(new RectangleF(rect.X, rect.Y, Math.Min(w, rect.Width), rect.Height), r))
                using (var fillBr = new LinearGradientBrush(rect, SetupUi.Accent, SetupUi.Info, 0f))
                    g.FillPath(fillBr, fillPath);
            }
            g.DrawPath(pen, track);
        }
    }
}

class Setup : Form {
    const string Key = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\UAVPlannerDesktop01";
    const string Title = "UAV Planner";
    static readonly string home = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string self = Assembly.GetExecutingAssembly().Location;
    static readonly string[] parts = Resource("payloads");
    static readonly string[] files = Resource("files");
    static readonly long total = parts.Sum(s => long.Parse(s.Split(' ')[2]));
    static readonly string desktop = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Title + ".lnk");
    static readonly string menu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Title + ".lnk");

    static string[] Resource(string name) {
        using (var r = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream(name), Encoding.UTF8))
            return r.ReadToEnd().Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
    }

    static string PathIn(string dir, string name) {
        var full = Path.GetFullPath(Path.Combine(dir, name.Replace('/', '\\')));
        if (!full.StartsWith(dir + "\\", StringComparison.OrdinalIgnoreCase)) throw new IOException("非法路径");
        return full;
    }

    static string InstalledDir() {
        using (var key = Registry.CurrentUser.OpenSubKey(Key)) {
            var prev = key == null ? null : key.GetValue("InstallLocation") as string;
            if (!string.IsNullOrEmpty(prev) && File.Exists(Path.Combine(prev, "UAV_Planner.exe")))
                return Path.GetFullPath(prev).TrimEnd('\\');
        }
        return null;
    }

    static bool IsInstallation(string dir) {
        if (!Directory.Exists(dir)) return false;
        return new[] { "UAV_Planner.exe", "Uninstall.exe", "node.exe", @"app\service.cjs" }
            .All(name => File.Exists(Path.Combine(dir, name)));
    }

    static string DefaultInstallDir() {
        var prev = InstalledDir();
        if (prev != null) return prev;
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "UAV_Planner");
    }

    // Only descend through the known parent directories. Never traverse user history.
    static void CheckHistoryOnly(string root, string relative) {
        string dir = Path.Combine(root, relative);
        if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("安装目录不能包含重定向链接。");
        if (relative == @"app\City\output" || relative == @"app\Forest\output") return;
        foreach (string entry in Directory.EnumerateFileSystemEntries(dir)) {
            string child = Path.Combine(relative, Path.GetFileName(entry));
            if (!Directory.Exists(entry) || !(child == "app" || child == @"app\City" ||
                child == @"app\Forest" || child == @"app\City\output" || child == @"app\Forest\output"))
                throw new IOException("请选择已有的 UAV Planner 安装目录或空目录。");
            CheckHistoryOnly(root, child);
        }
    }

    static void CheckFolder(string dir, string root, HashSet<string> checkedDirs) {
        if (!checkedDirs.Add(dir)) return;
        if (!dir.Equals(root, StringComparison.OrdinalIgnoreCase))
            CheckFolder(Path.GetDirectoryName(dir), root, checkedDirs);
        Directory.CreateDirectory(dir);
        if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("安装目录不能包含重定向链接。");
    }

    static void Publish(string tmp, string dest, bool upgrade) {
        if (!Directory.Exists(dest)) { Directory.Move(tmp, dest); return; }
        if (!upgrade) CheckHistoryOnly(dest, "");
        // Only touch package paths. Keep the originals until every move succeeds.
        string backup = tmp + ".old";
        var checkedDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var moved = new Stack<string>();
        var saved = new Stack<string>();
        if (upgrade) Directory.CreateDirectory(backup);
        try {
            foreach (string file in Directory.EnumerateFiles(tmp, "*", SearchOption.AllDirectories)) {
                string relative = file.Substring(tmp.Length + 1);
                string target = PathIn(dest, relative);
                CheckFolder(Path.GetDirectoryName(target), dest, checkedDirs);
                if (upgrade && File.Exists(target)) {
                    if ((File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0)
                        throw new IOException("安装文件不能是重定向链接。");
                    string old = PathIn(backup, relative);
                    Directory.CreateDirectory(Path.GetDirectoryName(old));
                    File.Move(target, old);
                    saved.Push(relative);
                }
                File.Move(file, target);
                moved.Push(target);
            }
        } catch (Exception error) {
            bool failed = false;
            foreach (string target in moved) {
                try { File.Delete(target); } catch { failed = true; }
            }
            foreach (string relative in saved) {
                try { File.Move(PathIn(backup, relative), PathIn(dest, relative)); } catch { failed = true; }
            }
            if (failed) throw new IOException("回滚未完成，请检查 " + backup, error);
            ClearEmpty(backup);
            throw;
        }
        ClearEmpty(tmp);
        if (upgrade) {
            foreach (string relative in saved) {
                string old = PathIn(backup, relative);
                File.SetAttributes(old, FileAttributes.Normal);
                File.Delete(old);
            }
            ClearEmpty(backup);
        }
    }

    static void Install(string dest, Action<int, string> report) {
        bool first;
        using (var guard = new Mutex(false, @"Local\UAVPlannerDesktop01", out first)) {
            if (!first) throw new IOException("请先退出 UAV Planner 和其他安装程序，再重试。");
            InstallFiles(dest, report);
        }
    }

    static void InstallFiles(string dest, Action<int, string> report) {
        dest = Path.GetFullPath(dest).TrimEnd('\\');
        if (dest.Length > 117 || dest.Length < 4) throw new Exception("请选择较短的安装路径。");
        if (File.Exists(dest)) throw new Exception("目标路径已存在同名文件，请选择其他目录。");
        bool upgrade = IsInstallation(dest);
        if (Directory.Exists(dest) && !upgrade) CheckHistoryOnly(dest, "");
        if (new DriveInfo(Path.GetPathRoot(dest)).AvailableFreeSpace < total + 1073741824L) throw new Exception("请至少预留 11 GiB 可用空间。");
        string tmp = dest + ".tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        var wanted = new HashSet<string>(files, StringComparer.OrdinalIgnoreCase);
        var written = new List<string>();
        long done = 0;
        int last = -1;
        Directory.CreateDirectory(tmp);
        try {
            foreach (var part in parts) {
                var a = part.Split(' ');
                string input = Path.Combine(home, a[0] + ".zip");
                if (!File.Exists(input)) throw new FileNotFoundException("缺少安装包数据文件 " + a[0] + ".zip，请将安装程序和 4 个 ZIP 文件保存在同一目录。");
                report((int)(done * 100 / total), "校验 " + a[0] + ".zip");
                using (var stream = File.OpenRead(input)) {
                    using (var hash = SHA256.Create()) {
                        var actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                        if (actual != a[1]) throw new IOException(a[0] + ".zip 校验失败，请重新复制安装包。");
                    }
                    stream.Position = 0;
                    using (var zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
                        byte[] buffer = new byte[524288];
                        foreach (var entry in zip.Entries) {
                            if (!wanted.Remove(entry.FullName)) throw new IOException("文件清单不匹配 " + entry.FullName);
                            string path = PathIn(tmp, entry.FullName);
                            Directory.CreateDirectory(Path.GetDirectoryName(path));
                            using (var output = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None))
                            using (var source = entry.Open()) {
                                written.Add(path);
                                int n;
                                while ((n = source.Read(buffer, 0, buffer.Length)) > 0) {
                                    output.Write(buffer, 0, n); done += n;
                                    int value = (int)(done * 100 / total);
                                    if (value != last) { last = value; report(value, "正在安装 " + a[0]); }
                                }
                                if (output.Length != entry.Length) throw new IOException(entry.FullName);
                            }
                        }
                    }
                }
            }
            if (wanted.Count != 0 || done != total) throw new IOException("安装包内容不完整");
            File.Copy(self, Path.Combine(tmp, "Uninstall.exe"));
            if (upgrade) report(100, "正在覆盖旧版，请勿关闭安装程序");
            Publish(tmp, dest, upgrade);
        } catch {
            foreach (var file in written) try { File.Delete(file); } catch {}
            try { File.Delete(Path.Combine(tmp, "Uninstall.exe")); } catch {}
            ClearEmpty(tmp);
            throw;
        }
    }

    static void ClearEmpty(string path) {
        try {
            if (!Directory.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return;
            foreach (var d in Directory.EnumerateDirectories(path)) ClearEmpty(d);
            if (!Directory.EnumerateFileSystemEntries(path).Any()) Directory.Delete(path);
        } catch {}
    }

    static void Link(string path, string dir) {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic link = shell.CreateShortcut(path);
        link.TargetPath = Path.Combine(dir, "UAV_Planner.exe"); link.WorkingDirectory = dir;
        link.IconLocation = Path.Combine(dir, "UAV_Planner.exe") + ",0";
        link.Description = "无人机任务规划平台"; link.Save();
    }

    static void Register(string dir) {
        using (var k = Registry.CurrentUser.CreateSubKey(Key)) {
            k.SetValue("DisplayName", Title + " 城市与森林仿真平台");
            k.SetValue("DisplayVersion", "0.1.0");
            k.SetValue("DisplayIcon", Path.Combine(dir, "UAV_Planner.exe"));
            k.SetValue("InstallLocation", dir);
            k.SetValue("EstimatedSize", (int)(total / 1024), RegistryValueKind.DWord);
            k.SetValue("UninstallString", "\"" + Path.Combine(dir, "Uninstall.exe") + "\"");
        }
        Link(menu, dir); Link(desktop, dir);
    }

    static void RemoveDirSafe(string root, string rel) {
        string target = PathIn(root, rel);
        if (!Directory.Exists(target)) return;
        for (string p = target; p.Length >= root.Length; p = Path.GetDirectoryName(p))
            if (Directory.Exists(p) && (File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) return;
        var stack = new Stack<string>();
        stack.Push(target);
        while (stack.Count > 0) {
            string cur = stack.Pop();
            if ((File.GetAttributes(cur) & FileAttributes.ReparsePoint) != 0) continue;
            foreach (var f in Directory.EnumerateFiles(cur)) try { File.Delete(f); } catch {}
            foreach (var d in Directory.EnumerateDirectories(cur)) stack.Push(d);
        }
        ClearEmpty(target);
    }

    static void Remove(string dir) {
        dir = Path.GetFullPath(dir).TrimEnd('\\');
        if (!File.Exists(Path.Combine(dir, "UAV_Planner.exe"))) throw new IOException("未找到已安装的程序。");
        foreach (string item in files) {
            string path = PathIn(dir, item);
            for (string parent = Path.GetDirectoryName(path); parent.Length >= dir.Length; parent = Path.GetDirectoryName(parent))
                if (Directory.Exists(parent) && (File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0) throw new IOException("安装目录中有重定向链接，已停止。");
            if (File.Exists(path)) File.Delete(path);
        }
        RemoveDirSafe(dir, @"sim\City\projectt7_UE427\Saved");
        RemoveDirSafe(dir, @"sim\Forest\PLEProceduralLandsc\Saved");
        File.Delete(Path.Combine(dir, "Uninstall.exe"));
        using (var k = Registry.CurrentUser.OpenSubKey(Key)) {
            if (k != null && string.Equals(dir, (k.GetValue("InstallLocation") as string ?? "").TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) {
                foreach (var path in new[] { desktop, menu }) if (File.Exists(path)) File.Delete(path);
                Registry.CurrentUser.DeleteSubKeyTree(Key, false);
            }
        }
        ClearEmpty(dir);
    }

    float scale;
    TextBox folder;
    DarkBtn start, browse;
    Label status;
    DarkProgress progress;
    bool running, done;

    int S(int px) { return (int)Math.Round(px * scale); }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        SetupUi.ApplyDarkTitleBar(Handle);
    }

    Setup() {
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        using (var g = CreateGraphics()) scale = g.DpiX / 96f;
        Text = "安装 UAV Planner";
        Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
        ClientSize = new Size(S(640), S(348));
        MaximizeBox = false;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = SetupUi.Bg0;
        ForeColor = SetupUi.Text1;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch {}

        // Rounded folder box
        var folderWrap = new Panel { Bounds = new Rectangle(S(28), S(124), S(470), S(38)), BackColor = SetupUi.Bg0 };
        folder = new TextBox {
            Text = DefaultInstallDir(), BorderStyle = BorderStyle.None,
            BackColor = SetupUi.Bg3, ForeColor = SetupUi.Text1, Font = Font,
            Location = new Point(S(11), S(9)), Width = S(448)
        };
        folderWrap.Controls.Add(folder);
        folderWrap.Paint += delegate(object s, PaintEventArgs pe) {
            pe.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var p = SetupUi.RoundRect(new RectangleF(0.5f, 0.5f, folderWrap.Width - 1.5f, folderWrap.Height - 1.5f), S(8)))
            using (var br = new SolidBrush(SetupUi.Bg3))
            using (var pen = new Pen(folder.Focused ? SetupUi.Accent : SetupUi.Line, 1f)) {
                pe.Graphics.FillPath(br, p);
                pe.Graphics.DrawPath(pen, p);
            }
        };
        folder.GotFocus += delegate { folderWrap.Invalidate(); };
        folder.LostFocus += delegate { folderWrap.Invalidate(); };

        browse = new DarkBtn { Text = "浏览…", Bounds = new Rectangle(S(508), S(124), S(104), S(38)), Radius = S(8) };
        browse.Click += delegate {
            using (var dlg = new FolderBrowserDialog()) {
                dlg.Description = "选择安装目录（若不是 UAV_Planner 目录将自动创建子目录）";
                if (dlg.ShowDialog() == DialogResult.OK) {
                    var picked = dlg.SelectedPath.TrimEnd('\\');
                    var leaf = Path.GetFileName(picked);
                    folder.Text = string.Equals(leaf, "UAV_Planner", StringComparison.OrdinalIgnoreCase) ? picked : Path.Combine(picked, "UAV_Planner");
                }
            }
        };

        progress = new DarkProgress { Bounds = new Rectangle(S(28), S(186), S(584), S(12)) };

        status = new Label {
            Text = "请将安装程序和 4 个 ZIP 数据文件保存在同一目录。",
            Bounds = new Rectangle(S(28), S(212), S(584), S(52)),
            BackColor = SetupUi.Bg0, ForeColor = SetupUi.Text2
        };

        start = new DarkBtn {
            Text = "开始安装", Bounds = new Rectangle(S(448), S(278), S(164), S(44)), Radius = S(8),
            FillColor = SetupUi.Accent, HoverColor = SetupUi.AccentHover,
            BorderColor = SetupUi.Accent, HoverBorder = SetupUi.AccentHover,
            TextColor = SetupUi.AccentInk, Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold, GraphicsUnit.Point)
        };
        start.Click += Begin;

        Controls.AddRange(new Control[] { folderWrap, browse, progress, status, start });
        start.Text = IsInstallation(folder.Text) ? "覆盖安装" : "开始安装";
        folder.TextChanged += delegate {
            if (!running && !done) start.Text = IsInstallation(folder.Text) ? "覆盖安装" : "开始安装";
        };
        FormClosing += delegate(object s, FormClosingEventArgs e) { e.Cancel = running; };
    }

    protected override void OnPaint(PaintEventArgs e) {
        base.OnPaint(e);
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        int hh = S(78);
        using (var br = new SolidBrush(SetupUi.Bg1)) g.FillRectangle(br, 0, 0, ClientSize.Width, hh);
        using (var pen = new Pen(SetupUi.LineSoft, 1f)) g.DrawLine(pen, 0, hh, ClientSize.Width, hh);
        SetupUi.DrawEmblem(g, new RectangleF(S(28), S(20), S(38), S(38)));
        using (var tf = new Font("Microsoft YaHei UI", 13.5f, FontStyle.Bold, GraphicsUnit.Point))
        using (var sf = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point))
        using (var lf = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold, GraphicsUnit.Point)) {
            TextRenderer.DrawText(g, "UAV PLANNER  安装向导", tf, new Rectangle(S(78), S(16), S(420), S(26)), SetupUi.Text1, TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
            TextRenderer.DrawText(g, "城市巡检与森林灭火仿真平台  ·  Windows x64  ·  安装后约 9.02 GiB", sf, new Rectangle(S(78), S(43), S(520), S(20)), SetupUi.Text3, TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
            TextRenderer.DrawText(g, "安装目标目录", lf, new Rectangle(S(28), S(96), S(200), S(22)), SetupUi.Text2, TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
        }
    }

    void UpdateStatus(int value, string text) {
        BeginInvoke((Action)delegate { progress.Value = value; status.Text = text + "   " + value + "%"; });
    }

    void Begin(object sender, EventArgs args) {
        string raw = folder.Text.Trim();
        string dir;
        try {
            if (!Path.IsPathRooted(raw) || raw.StartsWith(@"\\")) { MessageBox.Show("请选择本地磁盘上的绝对路径。"); return; }
            dir = Path.GetFullPath(raw).TrimEnd('\\');
        } catch { MessageBox.Show("安装路径格式无效，请重新选择。"); return; }
        folder.Text = dir;
        if (done) { Process.Start(Path.Combine(dir, "UAV_Planner.exe")); Close(); return; }
        bool extra = !IsInstallation(dir);
        running = true; folder.ReadOnly = true; browse.Enabled = start.Enabled = false;
        ThreadPool.QueueUserWorkItem(delegate {
            bool installed = false;
            string result = "安装完成。双击桌面快捷方式即可启动。";
            try {
                var prev = InstalledDir();
                if (prev != null && !dir.Equals(prev, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("请选用原目录覆盖安装：" + prev);
                Install(dir, UpdateStatus); installed = true;
                Register(dir);
                if (extra) {
                    UpdateStatus(100, "正在检查 UE4 运行库");
                    var redist = Path.Combine(dir, @"sim\Forest\Engine\Extras\Redist\en-us\UE4PrereqSetup_x64.exe");
                    if (File.Exists(redist)) {
                        try {
                            using (var p = Process.Start(new ProcessStartInfo(redist, "/passive /norestart") { UseShellExecute = true })) {
                                p.WaitForExit();
                                if (p.ExitCode == 3010) result = "安装完成。请重新启动 Windows。";
                                else if (p.ExitCode != 0 && p.ExitCode != 1638) result = "主程序已安装，请手动检查 UE4 运行库。返回码 " + p.ExitCode;
                            }
                        } catch {
                            result = "主程序已安装，已跳过 UE4 运行库。如启动失败请手动运行 sim\\Forest\\Engine\\Extras\\Redist\\en-us\\UE4PrereqSetup_x64.exe。";
                        }
                    }
                }
            } catch (Exception e) { result = (installed ? "文件已安装，系统集成未全部完成。" : "安装失败。") + e.Message; }
            BeginInvoke((Action)delegate {
                running = false; done = installed; status.Text = result; start.Enabled = true; start.Text = done ? "启动软件" : "重新安装";
                if (!done) { folder.ReadOnly = false; browse.Enabled = true; }
            });
        });
    }

    [STAThread] static int Main(string[] args) {
        try { SetupUi.SetProcessDPIAware(); } catch {}
        Application.EnableVisualStyles();
        bool test = args.Length == 2 && (args[0] == "--extract" || args[0] == "--install-quiet");
        try {
            if (test) {
                string targetDir = Path.GetFullPath(args[1]).TrimEnd('\\');
                Install(targetDir, delegate(int n, string s) { if (n % 10 == 0) File.AppendAllText(targetDir + ".log", n + " " + s + "\n"); });
                if (args[0] == "--install-quiet") Register(targetDir);
                return 0;
            }
            if (Path.GetFileName(self).Equals("Uninstall.exe", StringComparison.OrdinalIgnoreCase)) {
                Mutex m;
                if (Mutex.TryOpenExisting(@"Local\UAVPlannerDesktop01", out m)) { m.Dispose(); MessageBox.Show("请先退出 UAV Planner。"); return 1; }
                if (MessageBox.Show("卸载 UAV Planner？实验输出和个人配置将保留。", Title, MessageBoxButtons.YesNo) != DialogResult.Yes) return 0;
                string temp = Path.Combine(Path.GetTempPath(), "UAV-remove-" + Guid.NewGuid().ToString("N") + ".exe");
                File.Copy(self, temp);
                Process.Start(temp, "--remove " + Process.GetCurrentProcess().Id + " \"" + home.TrimEnd('\\') + "\""); return 0;
            }
            if ((args.Length == 3 || args.Length == 4 && args[3] == "--quiet") && args[0] == "--remove") {
                int pid;
                if (int.TryParse(args[1], out pid) && pid > 0) { try { Process.GetProcessById(pid).WaitForExit(4000); } catch (ArgumentException) {} }
                Remove(Path.GetFullPath(args[2]).TrimEnd('\\'));
                if (args.Length == 3) MessageBox.Show("已卸载 UAV Planner。");
                return 0;
            }
            Application.Run(new Setup()); return 0;
        } catch (Exception e) { if (test) File.AppendAllText(args[1] + ".log", e.ToString()); else MessageBox.Show(e.Message); return 1; }
    }
}
