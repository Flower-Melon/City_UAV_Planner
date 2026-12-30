using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Reflection;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Windows.Forms;

static class Hotfix {
    static string Hash(string file) {
        using (var sha = SHA256.Create())
        using (var stream = File.OpenRead(file))
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    static string Apply(string root, string backup) {
        var assembly = Assembly.GetExecutingAssembly();
        var pending = new List<string[]>();
        using (var reader = new StreamReader(assembly.GetManifestResourceStream("changes"))) {
            while (!reader.EndOfStream) {
                string[] entry = reader.ReadLine().Split('|');
                string name = entry[0];
                if (entry.Length != 3 || Path.IsPathRooted(name) || name.Contains("..") ||
                    !(name.StartsWith("app/") || name == "UAV_Planner.exe"))
                    throw new IOException("无效补丁清单");
                string dest = Path.GetFullPath(Path.Combine(root, name));
                for (string p = dest; p.Length >= root.Length; p = Path.GetDirectoryName(p))
                    if ((File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0)
                        throw new IOException("不支持链接目录或文件 " + p);
                string current = Hash(dest);
                if (current == entry[2]) continue;
                if (current != entry[1]) throw new IOException("文件版本不匹配，未更新 " + name);
                pending.Add(entry);
            }
        }
        if (pending.Count == 0) return "已是修复版本，无需更新。";
        foreach (var entry in pending) {
            string old = Path.Combine(backup, entry[0]);
            Directory.CreateDirectory(Path.GetDirectoryName(old));
            File.Copy(Path.Combine(root, entry[0]), old);
            if (Hash(old) != entry[1]) throw new IOException("备份校验失败 " + entry[0]);
        }
        var updated = new Stack<string[]>();
        try {
            foreach (var entry in pending) {
                string file = Path.Combine(root, entry[0]);
                string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try {
                    using (var input = assembly.GetManifestResourceStream(entry[0]))
                    using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write))
                        input.CopyTo(output);
                    if (Hash(temp) != entry[2] || Hash(file) != entry[1])
                        throw new IOException("更新前校验失败 " + file);
                    File.Replace(temp, file, null);
                    updated.Push(entry);
                    if (Hash(file) != entry[2]) throw new IOException("写入校验失败 " + file);
                } finally { if (File.Exists(temp)) File.Delete(temp); }
            }
        } catch (Exception error) {
            var failed = new List<string>();
            foreach (var entry in updated) {
                string file = Path.Combine(root, entry[0]);
                try {
                    File.Copy(Path.Combine(backup, entry[0]), file, true);
                    if (Hash(file) != entry[1]) failed.Add(file);
                } catch { failed.Add(file); }
            }
            throw new IOException(error.Message + "\n" + (failed.Any()
                ? "需要手动恢复 " + string.Join(", ", failed) : "已恢复原版本。") + "\n备份目录 " + backup);
        }
        return "已修复 " + updated.Count + " 个文件，可重新启动 UAV Planner。\n备份目录 " + backup;
    }

    [STAThread]
    static int Main() {
        const string title = "UAV Planner · 增量修复";
        try {
            bool first;
            using (var mutex = new Mutex(true, @"Local\UAVPlannerDesktop01", out first)) {
                if (!first) throw new IOException("请先退出 UAV Planner，再运行修复程序。");
                var backup = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "UAVPlannerData", "Backups", DateTime.Now.ToString("yyyyMMdd-HHmmss-fff"));
                MessageBox.Show(Apply(@"D:\UAV_planner", backup), title, MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            return 0;
        } catch (Exception error) {
            MessageBox.Show(error.Message, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
