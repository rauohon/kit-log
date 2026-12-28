// Kitlog.exe: starts the bundled Node server without a console window, opens the browser when the
// server is ready, and sits in the tray until the user quits. Built by build.mjs with the C# compiler
// that ships with Windows (.NET Framework 4, C# 5 syntax only).
//
// Records live in %LOCALAPPDATA%\Kitlog, not next to the program. KITLOG_HOME and KITLOG_PORT change
// the records folder and the port. Only one Kitlog runs per user, wherever it is started from, except
// for trial runs: KITLOG_TRIAL=1 (one per records folder, marked in the tray), KITLOG_NO_BROWSER=1.
//
// Used by Updater.cs, so every later version has to know them too:
//   --selftest <file>      start, answer a few requests, write "ok" to the file, quit; shows nothing
//   --after-update <pid>   wait for the old version to quit, then start without opening the browser
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Launcher
{
    const int PortInUse = 98; // server/index.js
    static readonly object logLock = new object();
    static readonly bool trial = Environment.GetEnvironmentVariable("KITLOG_TRIAL") == "1";
    static string home, logPath, url;
    static Process server;
    static NotifyIcon tray;
    static SynchronizationContext ui;
    static bool quitting, picking, restarted;
    static volatile bool swapping;
    static string selfTest;

    public static string Home { get { return home; } }

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        home = Environment.GetEnvironmentVariable("KITLOG_HOME");
        if (string.IsNullOrEmpty(home))
            home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Kitlog");
        home = Path.GetFullPath(home);
        if (args.Length == 2 && args[0] == "--selftest")
        {
            selfTest = args[1];
            Run(null);
            return;
        }
        if (args.Length == 2 && args[0] == "--after-update")
        {
            restarted = true;
            try { Process.GetProcessById(int.Parse(args[1])).WaitForExit(30000); }
            catch (Exception) { } // already gone
        }

        // starting it again just opens the browser
        string one = trial ? home : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Kitlog");
        string id = "Kitlog-" + Convert.ToBase64String(Encoding.UTF8.GetBytes(one.ToLowerInvariant())).Replace('/', '_');
        if (id.Length > 200) id = id.Substring(id.Length - 200);
        bool first;
        using (var again = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\" + id, out first))
        {
            if (!first) { again.Set(); return; }
            Run(again);
        }
    }

    static void Run(EventWaitHandle again)
    {
        string app = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app");
        string node = Path.Combine(app, "node.exe");
        try
        {
            Directory.CreateDirectory(home);
            logPath = Path.Combine(home, "kitlog.log");
            if (!restarted) File.WriteAllText(logPath, "", new UTF8Encoding(false)); // after an update keep how it went
        }
        catch (Exception e)
        {
            Error("기록 폴더를 만들 수 없습니다.\n" + home + "\n\n" + e.Message);
            return;
        }
        try { Updater.Recover(); }
        catch (Exception e) { Log("update: " + e); }
        if (!File.Exists(node))
        {
            Error("프로그램 파일(app 폴더)을 찾을 수 없습니다.\n\n받은 zip 파일의 압축을 모두 푼 다음, 풀린 폴더에서 Kitlog.exe를 실행하세요.");
            return;
        }

        SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
        ui = SynchronizationContext.Current;
        if (selfTest != null)
        {
            StartServer(app, node);
            Application.Run();
            return;
        }

        var menu = new ContextMenuStrip();
        var open = menu.Items.Add("Kitlog 열기", null, delegate { OpenBrowser(); });
        open.Font = new Font(open.Font, FontStyle.Bold);
        menu.Items.Add("기록 폴더 열기", null, delegate { Process.Start("explorer.exe", "\"" + home + "\""); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("끝내기", null, delegate { Quit(); });
        tray = new NotifyIcon();
        tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        tray.Text = Name + " 시작하는 중";
        tray.ContextMenuStrip = menu;
        tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenBrowser(); };
        tray.Visible = true;

        try { StartServer(app, node); }
        catch (Exception e)
        {
            tray.Dispose();
            Error("Kitlog를 시작하지 못했습니다.\n\n" + e.Message);
            return;
        }
        ThreadPool.RegisterWaitForSingleObject(again, delegate { ui.Post(delegate { OpenBrowser(); }, null); }, null, -1, false);
        Updater.CleanUpLater();
        var hourly = new System.Windows.Forms.Timer();
        hourly.Interval = 5000; // the first look, then every hour whether a day has passed
        hourly.Tick += delegate { hourly.Interval = 3600000; Updater.CheckIfDue(); };
        hourly.Start();
        Application.Run();
        tray.Dispose();
    }

    static string Name { get { return trial ? "Kitlog (시험용)" : "Kitlog"; } }

    static void StartServer(string app, string node)
    {
        var p = new ProcessStartInfo(node, "--no-warnings=ExperimentalWarning server\\index.js");
        p.WorkingDirectory = app;
        p.UseShellExecute = false;
        p.CreateNoWindow = true;
        p.RedirectStandardInput = true; // the server stops when this pipe closes
        p.RedirectStandardOutput = true;
        p.RedirectStandardError = true;
        p.StandardOutputEncoding = p.StandardErrorEncoding = Encoding.UTF8;
        p.EnvironmentVariables["KITLOG_HOME"] = home;
        p.EnvironmentVariables["KITLOG_LAUNCHER"] = "1";
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("KITLOG_DOCUMENTS")))
            p.EnvironmentVariables["KITLOG_DOCUMENTS"] = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        p.EnvironmentVariables.Remove("NODE_OPTIONS");

        var started = server = new Process();
        server.StartInfo = p;
        server.EnableRaisingEvents = true;
        server.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            if (e.Data.StartsWith("KITLOG-PICK ")) // server/launcher.js
            {
                string start = Decode(e.Data.Substring(12));
                ui.Post(delegate { PickFolder(start); }, null);
                return;
            }
            if (e.Data.StartsWith("KITLOG-UPDATE "))
            {
                Updater.Command(e.Data.Substring(14).Trim());
                return;
            }
            Log(e.Data);
            if (url == null && e.Data.StartsWith("Kitlog: http")) ui.Post(delegate { Ready(e.Data.Substring(8).Trim()); }, null);
        };
        server.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
        server.Exited += delegate { ui.Post(delegate { if (started == server) ServerExited(); }, null); };
        server.Start();
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();
    }

    static void Ready(string address)
    {
        url = address;
        if (selfTest != null)
        {
            ThreadPool.QueueUserWorkItem(delegate { string said = Probe(address); ui.Post(delegate { EndSelfTest(said); }, null); });
            return;
        }
        tray.Text = Name + " 실행 중";
        Updater.Push();
        if (restarted)
        {
            // the page that asked for the update loads again by itself
            restarted = false;
            if (!swapFailed) tray.ShowBalloonTip(10000, "Kitlog " + Updater.Current, "새 버전으로 바뀌었습니다.", ToolTipIcon.None);
            return;
        }
        // once: closing the browser does not quit the program, so say where it is
        string seen = Path.Combine(home, "tray-note-shown");
        if (!File.Exists(seen))
        {
            tray.ShowBalloonTip(10000, "Kitlog가 실행 중입니다", "다시 열거나 끝내려면 작업 표시줄 오른쪽의 이 아이콘을 누르세요.", ToolTipIcon.None);
            try { File.WriteAllText(seen, ""); } catch (IOException) { }
        }
        OpenBrowser();
    }

    static void OpenBrowser()
    {
        if (url == null || Environment.GetEnvironmentVariable("KITLOG_NO_BROWSER") == "1") return;
        try { Process.Start(url); }
        catch (Exception) { Error("브라우저를 열지 못했습니다. 브라우저 주소창에 직접 입력하세요.\n\n" + url); }
    }

    // Does the server answer, with the records it was given?
    static string Probe(string address)
    {
        try
        {
            using (var web = new System.Net.WebClient())
            {
                web.Proxy = null;
                web.Encoding = Encoding.UTF8;
                string at = "http://127.0.0.1:" + new Uri(address).Port;
                web.DownloadString(at + "/api/config");
                web.DownloadString(at + "/api/kits");
                return web.DownloadString(at + "/").Contains("id=\"app\"") ? "ok" : "no page";
            }
        }
        catch (Exception e) { return e.Message; }
    }

    static void EndSelfTest(string said)
    {
        if (quitting) return;
        quitting = true;
        CloseServer();
        File.WriteAllText(selfTest, said);
        Application.Exit();
    }

    // ---- for Updater.cs, called from its thread ----

    static bool swapFailed;

    public static void Send(string line)
    {
        ui.Post(delegate
        {
            try { server.StandardInput.WriteLine(line); server.StandardInput.Flush(); }
            catch (Exception) { } // no server right now; Ready sends the state again
        }, null);
    }

    public static void StopServer()
    {
        swapping = true;
        CloseServer();
    }

    public static void RestartServer()
    {
        ui.Post(delegate
        {
            url = null;
            restarted = swapFailed = true;
            string app = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app");
            try { StartServer(app, Path.Combine(app, "node.exe")); }
            catch (Exception e) { Log(e.ToString()); Error("Kitlog가 멈췄습니다. Kitlog.exe를 다시 실행하세요."); Environment.Exit(1); }
            swapping = false;
        }, null);
    }

    public static void Leave()
    {
        ui.Send(delegate { tray.Dispose(); }, null);
        Environment.Exit(0);
    }

    static void CloseServer()
    {
        try
        {
            server.StandardInput.Close();
            if (!server.WaitForExit(5000)) { server.Kill(); server.WaitForExit(5000); }
        }
        catch (Exception) { } // already gone
    }

    static void Quit()
    {
        if (swapping) return; // a few seconds; files are being moved
        quitting = true;
        tray.Visible = false;
        CloseServer();
        if (picking) Environment.Exit(0); // the folder window would keep us alive
        Application.Exit();
    }

    static void ServerExited()
    {
        if (quitting || swapping) return;
        if (selfTest != null) { EndSelfTest("server exited: " + server.ExitCode); return; }
        quitting = true;
        tray.Visible = false;
        if (server.ExitCode == PortInUse)
            Error("Kitlog가 쓰는 포트를 다른 프로그램이 이미 쓰고 있습니다.\n\nKitlog를 다른 방법(start.bat 등)으로 이미 켜 두었다면 그쪽을 끄고 다시 실행하세요.");
        else
            Error("Kitlog가 멈췄습니다. 다시 실행해 보고, 계속 멈추면 아래 파일을 확인하세요.\n\n" + logPath);
        Application.Exit();
    }

    static string Decode(string s)
    {
        return s.Trim() == "-" ? "" : Encoding.UTF8.GetString(Convert.FromBase64String(s.Trim()));
    }

    static void PickFolder(string start)
    {
        string path = null;
        picking = true;
        try
        {
            // The browser is in front and Windows does not let us take over from it, so the window belongs
            // to an invisible always-on-top one: it opens above the browser, on the screen in use.
            using (var owner = new Form())
            {
                Rectangle screen = Screen.FromPoint(Cursor.Position).WorkingArea;
                owner.FormBorderStyle = FormBorderStyle.None;
                owner.ShowInTaskbar = false;
                owner.Opacity = 0;
                owner.TopMost = true;
                owner.StartPosition = FormStartPosition.Manual;
                owner.Bounds = new Rectangle(screen.Left + screen.Width / 2, screen.Top + screen.Height / 2, 1, 1);
                owner.Show();
                TakeFocus(owner.Handle);
                path = FolderWindow.Show(owner.Handle, start, "매뉴얼을 모아 둔 폴더 고르기", "이 폴더로 정하기");
            }
        }
        catch (Exception e) { Log("folder window: " + e); }
        picking = false;
        try
        {
            server.StandardInput.WriteLine("PICKED " + (path == null ? "-" : Convert.ToBase64String(Encoding.UTF8.GetBytes(path))));
            server.StandardInput.Flush();
        }
        catch (Exception) { } // the server is gone; ServerExited tells the user
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    static void TakeFocus(IntPtr h)
    {
        uint me = GetCurrentThreadId(), front = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
        bool joined = front != 0 && front != me && AttachThreadInput(me, front, true);
        SetForegroundWindow(h);
        if (joined) AttachThreadInput(me, front, false);
    }

    public static void Log(string line)
    {
        lock (logLock)
        {
            try { File.AppendAllText(logPath, line + "\r\n", new UTF8Encoding(false)); } catch (IOException) { }
        }
    }

    static void Error(string text)
    {
        if (selfTest != null) { File.WriteAllText(selfTest, text); return; }
        MessageBox.Show(text, "Kitlog", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}

// The current Windows folder window (address bar, new folder, quick access). .NET Framework's own
// FolderBrowserDialog is the old tree without an address bar.
static class FolderWindow
{
    const uint PickFolders = 0x20, ForceFileSystem = 0x40, FileSystemPath = 0x80058000;

    // null = cancelled
    public static string Show(IntPtr owner, string start, string title, string ok)
    {
        var d = (IFileDialog)new FileOpenDialog();
        try
        {
            uint o;
            d.GetOptions(out o);
            d.SetOptions(o | PickFolders | ForceFileSystem);
            d.SetTitle(title);
            d.SetOkButtonLabel(ok);
            if (start != "" && Directory.Exists(start))
            {
                IShellItem at;
                Guid id = typeof(IShellItem).GUID;
                if (SHCreateItemFromParsingName(start, IntPtr.Zero, ref id, out at) == 0) d.SetFolder(at);
            }
            int hr = d.Show(owner);
            if (hr == unchecked((int)0x800704C7)) return null; // cancelled
            Marshal.ThrowExceptionForHR(hr);
            IShellItem item;
            string path;
            d.GetResult(out item);
            item.GetDisplayName(FileSystemPath, out path);
            return path;
        }
        finally { Marshal.FinalReleaseComObject(d); }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SHCreateItemFromParsingName(string path, IntPtr ctx, ref Guid id, out IShellItem item);

    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    class FileOpenDialog { }

    // every method up to the last one used, in the order of the COM interface
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint n, IntPtr types);
        void SetFileTypeIndex(uint i);
        void GetFileTypeIndex(out uint i);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint o);
        void GetOptions(out uint o);
        void SetDefaultFolder(IShellItem i);
        void SetFolder(IShellItem i);
        void GetFolder(out IShellItem i);
        void GetCurrentSelection(out IShellItem i);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string s);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string s);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string s);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string s);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string s);
        void GetResult(out IShellItem i);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem
    {
        void BindToHandler(IntPtr ctx, ref Guid handler, ref Guid id, out IntPtr o);
        void GetParent(out IShellItem i);
        void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string s);
    }
}
