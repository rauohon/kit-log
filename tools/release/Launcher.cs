// Kitlog.exe: starts the bundled Node server without a console window, opens the browser when the
// server is ready, and sits in the tray until the user quits. Built by build.mjs with the C# compiler
// that ships with Windows (.NET Framework 4, C# 5 syntax only).
//
// Records live in %LOCALAPPDATA%\Kitlog, not next to the program. For trial runs:
// KITLOG_HOME (another records folder), KITLOG_PORT, KITLOG_NO_BROWSER=1.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Launcher
{
    const int PortInUse = 98; // server/index.js
    static readonly object logLock = new object();
    static string home, logPath, url;
    static Process server;
    static NotifyIcon tray;
    static SynchronizationContext ui;
    static bool quitting;

    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        home = Environment.GetEnvironmentVariable("KITLOG_HOME");
        if (string.IsNullOrEmpty(home))
            home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Kitlog");
        home = Path.GetFullPath(home);

        // one per records folder; starting it again just opens the browser
        string id = "Kitlog-" + Convert.ToBase64String(Encoding.UTF8.GetBytes(home.ToLowerInvariant())).Replace('/', '_');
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
        if (!File.Exists(node))
        {
            Error("프로그램 파일(app 폴더)을 찾을 수 없습니다.\n\n받은 zip 파일의 압축을 모두 푼 다음, 풀린 폴더에서 Kitlog.exe를 실행하세요.");
            return;
        }
        try
        {
            Directory.CreateDirectory(home);
            logPath = Path.Combine(home, "kitlog.log");
            File.WriteAllText(logPath, "", new UTF8Encoding(false));
        }
        catch (Exception e)
        {
            Error("기록 폴더를 만들 수 없습니다.\n" + home + "\n\n" + e.Message);
            return;
        }

        SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
        ui = SynchronizationContext.Current;

        var menu = new ContextMenuStrip();
        var open = menu.Items.Add("Kitlog 열기", null, delegate { OpenBrowser(); });
        open.Font = new Font(open.Font, FontStyle.Bold);
        menu.Items.Add("기록 폴더 열기", null, delegate { Process.Start("explorer.exe", "\"" + home + "\""); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("끝내기", null, delegate { Quit(); });
        tray = new NotifyIcon();
        tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        tray.Text = "Kitlog 시작하는 중";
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
        Application.Run();
        tray.Dispose();
    }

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
        p.EnvironmentVariables.Remove("NODE_OPTIONS");

        server = new Process();
        server.StartInfo = p;
        server.EnableRaisingEvents = true;
        server.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            Log(e.Data);
            if (url == null && e.Data.StartsWith("Kitlog: http")) ui.Post(delegate { Ready(e.Data.Substring(8).Trim()); }, null);
        };
        server.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
        server.Exited += delegate { ui.Post(delegate { ServerExited(); }, null); };
        server.Start();
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();
    }

    static void Ready(string address)
    {
        url = address;
        tray.Text = "Kitlog 실행 중";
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

    static void Quit()
    {
        quitting = true;
        tray.Visible = false;
        try
        {
            server.StandardInput.Close();
            if (!server.WaitForExit(5000)) server.Kill();
        }
        catch (Exception) { } // already gone
        Application.Exit();
    }

    static void ServerExited()
    {
        if (quitting) return;
        quitting = true;
        tray.Visible = false;
        if (server.ExitCode == PortInUse)
            Error("Kitlog가 쓰는 포트를 다른 프로그램이 이미 쓰고 있습니다.\n\nKitlog를 다른 방법(start.bat 등)으로 이미 켜 두었다면 그쪽을 끄고 다시 실행하세요.");
        else
            Error("Kitlog가 멈췄습니다. 다시 실행해 보고, 계속 멈추면 아래 파일을 확인하세요.\n\n" + logPath);
        Application.Exit();
    }

    static void Log(string line)
    {
        lock (logLock)
        {
            try { File.AppendAllText(logPath, line + "\r\n", new UTF8Encoding(false)); } catch (IOException) { }
        }
    }

    static void Error(string text)
    {
        MessageBox.Show(text, "Kitlog", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
