// The last step of an update, the only one Kitlog.exe does itself: the server has put a checked new version
// in kitlog-update\new (server/update.js); stop it, move the files, start the new server. Anything that
// goes wrong is undone and the old version starts again. Kitlog.exe itself is the same file in most
// releases (pack.mjs) and then stays; only a different one is swapped too and takes over.
//
// Do not add downloading or unpacking here: with that in Kitlog.exe, even unused, Norton's behavior
// protection suspends the whole program seconds after the start (0.1.2 and 0.1.3).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Threading;

static class Swap
{
    static readonly string Here = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string New = Path.Combine(Here, "kitlog-update", "new");
    static readonly string Old = Path.Combine(Here, "kitlog-update", "old");

    public static void Start()
    {
        var t = new Thread(delegate()
        {
            try { Run(); }
            catch (Exception e) { Launcher.Log("update failed: " + e); }
        });
        t.IsBackground = true;
        t.Start();
    }

    // Only what is in the package moves; anything else in the program folder stays.
    static void Run()
    {
        var done = new List<string[]>(); // { from, to }, to undo
        var names = new List<string>();
        foreach (string p in Directory.GetFileSystemEntries(New)) names.Add(Path.GetFileName(p));
        bool sameExe = Same(Path.Combine(New, "Kitlog.exe"), Path.Combine(Here, "Kitlog.exe"));
        if (sameExe) names.Remove("Kitlog.exe");
        names.Sort(delegate(string a, string b) { return (a == "Kitlog.exe").CompareTo(b == "Kitlog.exe"); }); // us last
        Launcher.StopServer();
        try
        {
            Directory.CreateDirectory(Old);
            foreach (string name in names)
            {
                string now = Path.Combine(Here, name), old = Path.Combine(Old, name), next = Path.Combine(New, name);
                if (File.Exists(now) || Directory.Exists(now)) { Move(now, old, 15); done.Add(new[] { now, old }); }
                Move(next, now, 15);
                done.Add(new[] { next, now });
            }
            if (sameExe)
            {
                Launcher.Log("update: swapped");
                Launcher.RestartServer(false);
                return;
            }
            var p = new ProcessStartInfo(Path.Combine(Here, "Kitlog.exe"), "--after-update " + Process.GetCurrentProcess().Id);
            p.UseShellExecute = false;
            p.WorkingDirectory = Here;
            Launch(p);
        }
        catch (Exception)
        {
            done.Reverse();
            foreach (var m in done) Move(m[1], m[0], 60);
            Launcher.RestartServer(true);
            throw;
        }
        Launcher.Log("update: swapped, the new version takes over");
        Launcher.Leave();
    }

    static bool Same(string a, string b)
    {
        byte[] x = File.ReadAllBytes(a), y = File.ReadAllBytes(b);
        if (x.Length != y.Length) return false;
        for (int i = 0; i < x.Length; i++) if (x[i] != y[i]) return false;
        return true;
    }

    // An antivirus may refuse to start a program it has not seen, and allow it a little later.
    static void Launch(ProcessStartInfo p)
    {
        for (int i = 1; ; i++)
        {
            try { Process.Start(p); return; }
            catch (Win32Exception e)
            {
                if (i == 3) throw;
                Launcher.Log("update: start refused (" + i + "): " + e.Message);
                Thread.Sleep(10000);
            }
        }
    }

    // Files just written or run may be held for a moment by an antivirus.
    static void Move(string from, string to, int seconds)
    {
        for (int i = 0; ; i++)
        {
            try
            {
                if (Directory.Exists(from)) Directory.Move(from, to); else File.Move(from, to);
                return;
            }
            catch (Exception e)
            {
                if (!(e is IOException || e is UnauthorizedAccessException) || i >= seconds * 2) throw;
                if (i == 0) Launcher.Log("update: waiting for " + Path.GetFileName(from) + ": " + e.Message);
                Thread.Sleep(500);
            }
        }
    }

    // At every start: a swap cut short (power loss) leaves pieces in old\; put back whatever is missing.
    public static void Recover()
    {
        if (!Directory.Exists(Old)) return;
        foreach (string p in Directory.GetFileSystemEntries(Old))
        {
            string to = Path.Combine(Here, Path.GetFileName(p));
            if (File.Exists(to) || Directory.Exists(to)) continue;
            Launcher.Log("update: putting back " + Path.GetFileName(p));
            Move(p, to, 15);
        }
    }
}
