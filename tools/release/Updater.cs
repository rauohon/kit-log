// Updating the packaged app: look at the GitHub releases, and when the user asks for it download the
// zip, check it, start the new version once on a copy of the records, and only then swap the files.
// The web page shows the state; it reaches us through the server (server/launcher.js).
//
// Done here and not in Node because .NET uses the certificates and proxy of Windows. An antivirus that
// looks into HTTPS (Norton does) signs with its own certificate, which Node does not trust.
//
//   <program folder>\kitlog-update\   package.zip, new\ (unpacked), old\ (what was replaced)
//   <records folder>\update-test\     copy of the records for the trial start (server/trial.js)
//
// KITLOG_UPDATE_URL: another "latest release" address, for tools/release/update-test.mjs.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class Updater
{
    const string LatestUrl = "https://api.github.com/repos/rauohon/kit-log/releases/latest";
    static readonly string Here = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Work = Path.Combine(Here, "kitlog-update");
    static readonly string Zip = Path.Combine(Work, "package.zip");
    static readonly string New = Path.Combine(Work, "new");
    static readonly string Old = Path.Combine(Work, "old");
    static readonly int[] Waits = { 3, 10, 20, 30 }; // seconds between downloads

    static readonly object gate = new object();
    static string phase = "none", error = "", latest = "", assetUrl, sha256;
    static long size;
    static int pct;
    static bool busy;
    static volatile bool stop;
    static DateTime lastCheck = DateTime.MinValue;

    class Problem : Exception { public Problem(string text) : base(text) { } } // text for the user
    class Stopped : Exception { }

    public static Version Current
    {
        get
        {
            Version v = typeof(Updater).Assembly.GetName().Version;
            return new Version(v.Major, v.Minor, v.Build);
        }
    }

    // ---- state for the page ----

    public static void Push()
    {
        string json;
        lock (gate)
        {
            var s = new Dictionary<string, object>();
            s["current"] = Current.ToString();
            s["phase"] = phase;
            s["version"] = latest;
            s["pct"] = pct;
            s["error"] = error;
            json = new JavaScriptSerializer().Serialize(s);
        }
        Launcher.Send("UPDATE " + Convert.ToBase64String(Encoding.UTF8.GetBytes(json)));
    }

    static void Set(string newPhase, int newPct, string newError)
    {
        lock (gate) { phase = newPhase; pct = newPct; error = newError; }
        Push();
    }

    // ---- what the page asks for ----

    public static void Command(string c)
    {
        if (c == "cancel") { stop = true; return; }
        lock (gate)
        {
            if (busy || (c == "install" && assetUrl == null)) c = "";
            else busy = true;
        }
        if (c == "check") Start(delegate { Check(true); });
        else if (c == "install") Start(Install);
        else Push();
    }

    public static void CheckIfDue()
    {
        lock (gate)
        {
            if (busy || DateTime.UtcNow - lastCheck < TimeSpan.FromHours(24)) return;
            busy = true;
        }
        Start(delegate { Check(false); });
    }

    static void Start(ThreadStart job)
    {
        var t = new Thread(delegate() { try { job(); } finally { lock (gate) busy = false; } });
        t.IsBackground = true;
        t.Start();
    }

    // ---- check ----

    static void Check(bool asked)
    {
        if (asked) Set("checking", 0, "");
        string problem = "";
        try
        {
            string url = Environment.GetEnvironmentVariable("KITLOG_UPDATE_URL");
            string json;
            using (var res = Request(string.IsNullOrEmpty(url) ? LatestUrl : url).GetResponse())
            using (var r = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) json = r.ReadToEnd();
            Read((Dictionary<string, object>)new JavaScriptSerializer { MaxJsonLength = 16 << 20 }.DeserializeObject(json));
            lastCheck = DateTime.UtcNow;
        }
        catch (Exception e)
        {
            Launcher.Log("update check: " + e.Message);
            if (asked) problem = "새 버전이 있는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 해 주세요.";
        }
        Set(assetUrl != null ? "available" : "none", 0, problem);
    }

    static void Read(Dictionary<string, object> release)
    {
        string url = null, hash = null, tag = (string)release["tag_name"];
        long bytes = 0;
        Version v;
        if (Version.TryParse(tag.TrimStart('v'), out v) && v > Current)
            foreach (Dictionary<string, object> a in (object[])release["assets"])
            {
                object digest;
                a.TryGetValue("digest", out digest);
                if ((string)a["name"] != "Kitlog-" + v + "-win-x64.zip" || digest == null || !((string)digest).StartsWith("sha256:")) continue;
                url = (string)a["browser_download_url"];
                hash = ((string)digest).Substring(7);
                bytes = Convert.ToInt64(a["size"]);
            }
        lock (gate) { assetUrl = url; sha256 = hash; size = bytes; latest = url == null ? "" : v.ToString(); }
        Launcher.Log(url == null ? "update check: " + tag + " is the latest, this is " + Current : "update check: " + v + " available, this is " + Current);
    }

    static HttpWebRequest Request(string url)
    {
        ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; // TLS 1.2, not on by default here
        var r = (HttpWebRequest)WebRequest.Create(url);
        r.UserAgent = "Kitlog";
        r.Timeout = r.ReadWriteTimeout = 60000;
        return r;
    }

    // ---- install ----

    static void Install()
    {
        stop = false;
        Launcher.Log("update: " + Current + " to " + latest);
        string problem;
        try
        {
            Set("download", 0, "");
            Prepare();
            Set("test", 0, "");
            Unpack();
            Trial();
            Move(New, New + "-ready", 60); // nothing holds the files any more (an antivirus may, for a while)
            Move(New + "-ready", New, 60);
            if (stop) throw new Stopped();
            Set("swap", 0, "");
            Swap(); // does not come back when it works
            return;
        }
        catch (Stopped) { problem = ""; Launcher.Log("update: cancelled"); }
        catch (Problem e) { problem = e.Message; Launcher.Log("update failed: " + e.Message); }
        catch (Exception e)
        {
            Launcher.Log("update failed: " + e);
            problem = "업데이트하지 못했습니다. 쓰던 버전은 그대로 있습니다. 계속 안 되면 기록 폴더의 kitlog.log를 확인하세요.";
        }
        CleanUp();
        Set("available", 0, problem);
    }

    static void Prepare()
    {
        try
        {
            Remove(Work);
            Directory.CreateDirectory(Work);
            File.WriteAllText(Zip, "");
        }
        catch (Exception e)
        {
            Launcher.Log("update: " + e.Message);
            throw new Problem("프로그램 폴더에 새 파일을 쓸 수 없습니다. 쓰기가 막히지 않은 곳(예: 문서 폴더)으로 Kitlog 폴더를 옮기고 다시 해 주세요.");
        }
        // An antivirus may hold back the end of a program it has not seen, and cut the connection after
        // about 20 seconds (Norton, seen 2026-12-28). Once it has made up its mind the same download works.
        for (int i = 0; ; i++)
        {
            try { Download(); break; }
            catch (Exception e)
            {
                if (!(e is WebException || e is IOException)) throw;
                Launcher.Log("update: download cut (" + (i + 1) + "): " + e.Message);
                if (i == Waits.Length) throw new Problem("받다가 끊겼습니다. 인터넷 연결을 확인하고 잠시 뒤에 다시 해 주세요.");
                for (int t = 0; t < Waits[i] * 10; t++) { if (stop) throw new Stopped(); Thread.Sleep(100); }
            }
        }
        string hash;
        using (var f = File.OpenRead(Zip))
        using (var sha = SHA256.Create()) hash = BitConverter.ToString(sha.ComputeHash(f)).Replace("-", "").ToLowerInvariant();
        if (hash != sha256.ToLowerInvariant()) throw new Problem("받은 파일이 온전하지 않아 바꾸지 않았습니다. 다시 해 주세요.");
    }

    static void Download()
    {
        long got = 0;
        using (var res = Request(assetUrl).GetResponse())
        using (var from = res.GetResponseStream())
        using (var to = File.Create(Zip))
        {
            var buf = new byte[1 << 17];
            int n;
            while ((n = from.Read(buf, 0, buf.Length)) > 0)
            {
                if (stop) throw new Stopped();
                to.Write(buf, 0, n);
                got += n;
                if (got > size) break; // the hash check rejects it
                int p = (int)(got * 100 / size);
                if (p != pct) Set("download", p, "");
            }
        }
        if (got < size) throw new IOException("got " + got + " of " + size + " bytes");
    }

    // The zip has one top folder, "Kitlog"; its contents go to new\
    static void Unpack()
    {
        string inside = New + Path.DirectorySeparatorChar;
        using (var z = ZipFile.OpenRead(Zip))
            foreach (var e in z.Entries)
            {
                if (stop) throw new Stopped();
                string name = e.FullName.Replace('/', '\\');
                int cut = name.IndexOf('\\');
                string to = Path.GetFullPath(Path.Combine(New, name.Substring(cut + 1)));
                if (cut < 0 || !(to + "\\").StartsWith(inside, StringComparison.OrdinalIgnoreCase)) throw new IOException("unexpected entry: " + e.FullName);
                if (name.EndsWith("\\")) { Directory.CreateDirectory(to); continue; }
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                e.ExtractToFile(to);
            }
        File.Delete(Zip);
    }

    // Start the new Kitlog.exe on the copy of the records; it reports by itself (Launcher.SelfTest).
    static void Trial()
    {
        string home = Path.Combine(Launcher.Home, "update-test"), result = Path.Combine(home, "result.txt");
        string exe = Path.Combine(New, "Kitlog.exe");
        if (!File.Exists(exe)) throw new IOException("no Kitlog.exe in the package");
        Directory.CreateDirectory(home);
        var p = new ProcessStartInfo(exe, "--selftest \"" + result + "\"");
        p.UseShellExecute = false;
        p.WorkingDirectory = New;
        p.EnvironmentVariables["KITLOG_HOME"] = home;
        p.EnvironmentVariables["KITLOG_PORT"] = FreePort().ToString();
        p.EnvironmentVariables.Remove("KITLOG_DATA_DIR");
        string said = "";
        try
        {
            using (var t = Launch(p, 5))
            {
                for (int i = 0; i < 1800 && !t.WaitForExit(100); i++) // 3 minutes: the first start waits for the antivirus
                    if (stop) break;
                if (!t.HasExited) { t.Kill(); t.WaitForExit(5000); }
            }
            if (File.Exists(result)) said = File.ReadAllText(result);
        }
        catch (Win32Exception e)
        {
            if (stop) throw new Stopped();
            Launcher.Log("update: trial start: " + e.Message);
            throw new Problem("백신이 새 버전을 아직 검사하고 있거나 막아서 바꾸지 않았습니다. 지금 버전은 그대로 쓸 수 있습니다. 몇 분 뒤에 다시 해 주세요.");
        }
        if (stop) throw new Stopped();
        Launcher.Log("update: trial start: " + (said == "" ? "no answer" : said));
        if (said != "ok") throw new Problem("새 버전이 이 PC에서 켜지지 않아 바꾸지 않았습니다. 지금 버전을 그대로 쓰면 됩니다.");
    }

    // An antivirus may refuse to let a program it has not seen start, after holding the call for a minute
    // or two (Norton, seen 2026-12-28), and allow it a little later.
    static Process Launch(ProcessStartInfo p, int tries)
    {
        for (int i = 1; ; i++)
        {
            try { return Process.Start(p); }
            catch (Win32Exception e)
            {
                if (i == tries || stop) throw;
                Launcher.Log("update: start refused (" + i + "): " + e.Message);
                for (int t = 0; t < 100 && !stop; t++) Thread.Sleep(100);
            }
        }
    }

    static int FreePort()
    {
        var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        l.Start();
        int port = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return port;
    }

    // Only what is in the package moves; anything else in the program folder stays.
    static void Swap()
    {
        var done = new List<string[]>(); // { from, to }, to undo
        var names = new List<string>();
        foreach (string p in Directory.GetFileSystemEntries(New)) names.Add(Path.GetFileName(p));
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
            var p = new ProcessStartInfo(Path.Combine(Here, "Kitlog.exe"), "--after-update " + Process.GetCurrentProcess().Id);
            p.UseShellExecute = false;
            p.WorkingDirectory = Here;
            Launch(p, 3);
        }
        catch (Exception)
        {
            done.Reverse();
            foreach (var m in done) Move(m[1], m[0], 60);
            Launcher.RestartServer();
            throw;
        }
        Launcher.Log("update: swapped, the new version takes over");
        Launcher.Leave();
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

    // ---- at start ----

    // A swap cut short (power loss) leaves pieces in old\: put back whatever is missing.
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

    public static void CleanUpLater()
    {
        if (Directory.Exists(Work) || Directory.Exists(Path.Combine(Launcher.Home, "update-test"))) Start(CleanUp);
    }

    static void CleanUp()
    {
        foreach (string d in new[] { Work, Path.Combine(Launcher.Home, "update-test") })
            for (int i = 0; ; i++)
            {
                try { Remove(d); break; }
                catch (Exception e)
                {
                    if (i == 40) { Launcher.Log("update: could not delete " + d + ": " + e.Message); break; }
                    Thread.Sleep(500);
                }
            }
    }

    static void Remove(string dir) { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
}
