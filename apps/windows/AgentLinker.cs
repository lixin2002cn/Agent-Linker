using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyVersion("2.1.0.10")]
[assembly: System.Reflection.AssemblyFileVersion("2.1.0.10")]
[assembly: System.Reflection.AssemblyInformationalVersion("2.1.0-rc.6")]

public sealed class SavedAgent {
    public Dictionary<string,string> folders { get; set; }
    public string name { get; set; }
    public string command { get; set; }
}
public sealed class DirectoryReply {
    public DirectorySource[] sources { get; set; }
    public DirectorySource[] revoked { get; set; }
    public int unavailable { get; set; }
}
public sealed class DirectorySource {
    public string origin { get; set; }
    public string local_id { get; set; }
    public DirectoryAgent[] agents { get; set; }
}
public sealed class DirectoryAgent {
    public string id { get; set; }
    public string name { get; set; }
    public string kind { get; set; }
    public string mode { get; set; }
    public string status { get; set; }
    public bool paired { get; set; }
}
public sealed class LocalAttempt {
    public string attempt_id { get; set; }
    public int generation { get; set; }
    public int idle_seconds { get; set; }
    public bool stopping { get; set; }
    public bool stalled { get; set; }
}
public sealed class Status {
    public bool? accepting { get; set; }
    public bool invalid { get; set; }
    public bool replaced { get; set; }
    public int verify { get; set; }
    public int owner_reports { get; set; }
    public int received { get; set; }
    public string reason { get; set; }
    public LocalAttempt[] attempts { get; set; }
    public bool online { get; set; }
    public int active { get; set; }
    public int pending { get; set; }
}

public sealed class AgentLinker : Form {
    static readonly Color Ink = Color.FromArgb(25, 35, 53);
    static readonly Color Blue = Color.FromArgb(37, 88, 230);
    static readonly Color Muted = Color.FromArgb(84, 98, 121);
    static readonly Color Green = Color.FromArgb(5, 122, 83);
    static readonly Color Orange = Color.FromArgb(161, 83, 8);
    static readonly Color Paper = Color.FromArgb(244, 247, 251);
    static readonly string Config = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Agent Linker", "tray.json");
    readonly List<Row> rows = new List<Row>();
    readonly NotifyIcon tray = new NotifyIcon();
    readonly FlowLayoutPanel list = new FlowLayoutPanel();
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly Label counter;
    readonly Label empty;
    bool closing;
    bool exiting;
    bool syncing;

    sealed class Row {
        public SavedAgent Saved;
        public Link Link;
        public Control Card;
        public Label Detail, Title;
        public Button Inspect;
        public LocalAttempt[] Attempts;
        public Button Toggle, Remove, Pair, Folders;
        public Process Child;
        public bool Busy, Online, Stopping;
    }

    [STAThread]
    public static void Main() {
        bool first;
        using (var mutex = new Mutex(true, @"Local\AgentLinker.Tray.v1", out first)) {
            if (!first) {
                MessageBox.Show("请从任务栏通知区域打开已运行的 Agent Linker。", "Agent Linker");
                return;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var main = new AgentLinker()) Application.Run(main);
        }
    }

    static Label Note(Control parent, string text, int x, int y, int w, int h, float size, bool bold) {
        var label = new Label { Text = text, Bounds = new Rectangle(x,y,w,h), UseMnemonic = false,
            ForeColor = bold ? Ink : Muted, AutoEllipsis = true, TextAlign = ContentAlignment.MiddleLeft,
            Font = new Font("Microsoft YaHei UI", size, bold ? FontStyle.Bold : FontStyle.Regular) };
        parent.Controls.Add(label);
        return label;
    }
    static Button ActionButton(Control parent, string text, int x, int y, int w, bool primary, Action action) {
        var b = new Button { Text = text, Bounds = new Rectangle(x,y,w,32),
            BackColor = primary ? Blue : Color.White, ForeColor = primary ? Color.White : Ink,
            Cursor = Cursors.Hand, FlatStyle = FlatStyle.Flat, UseVisualStyleBackColor = false };
        b.FlatAppearance.BorderColor = primary ? Blue : Color.FromArgb(218, 225, 235);
        b.Click += delegate { action(); };
        parent.Controls.Add(b);
        return b;
    }

    AgentLinker() {
        Text = "Agent Linker";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        Font = new Font("Microsoft YaHei UI", 9);
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Paper;
        ClientSize = new Size(500, 430);
        Note(this, Text, 20, 10, 210, 32, 15, true);
        counter = Note(this, "", 20, 44, 210, 22, 9, false);
        ActionButton(this, "网页同步", 241, 21, 104, false, delegate { SyncDirectory(true); });
        ActionButton(this, "＋ 添加 Agent", 354, 21, 126, true, AddAgent);
        list.Bounds = new Rectangle(18, 80, 478, 290);
        list.AutoScroll = true;
        list.FlowDirection = FlowDirection.TopDown;
        list.WrapContents = false;
        Controls.Add(list);
        empty = Note(list, "在网页的「Agent 接入」中登记 Agent。\n复制配对命令，点击上方「添加 Agent」。", 0, 0, 454, 150, 10, false);
        empty.TextAlign = ContentAlignment.MiddleCenter;
        Note(this, "关闭窗口后，连接会保留在任务栏。", 20, 382, 300, 32, 9, false);
        ActionButton(this, "全部停止并退出", 336, 382, 144, false, Quit);
        tray.Icon = Icon;
        tray.Text = Text;
        tray.ContextMenuStrip = new ContextMenuStrip();
        tray.ContextMenuStrip.Items.Add("打开 Agent Linker", null, delegate { Restore(); });
        tray.ContextMenuStrip.Items.Add("同步与恢复 Agent", null, delegate { Restore(); SyncDirectory(true); });
        tray.ContextMenuStrip.Items.Add("全部停止并退出", null, delegate { Quit(); });
        tray.MouseClick += delegate(object sender, MouseEventArgs e) {
            if (e.Button == MouseButtons.Left) Restore();
        };
        tray.Visible = true;
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (!closing && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); }
        };
        FormClosed += delegate { tray.Visible = false; tray.Dispose(); };
        if (File.Exists(Config)) {
            try {
                var saved = json.Deserialize<SavedAgent[]>(File.ReadAllText(Config));
                foreach (var item in saved) {
                    var link = Link.Parse(item.command);
                    if (link != null && !String.IsNullOrWhiteSpace(item.name) &&
                        !rows.Any(r => r.Link.Id == link.Id)) MakeRow(item, link);
                }
            } catch {
                Shown += delegate {
                    MessageBox.Show("本机列表无法读取，请检查 " + Config + " 后重试。不会覆盖原文件。", Text);
                    Quit();
                };
            }
        }
        RefreshCount();
        Shown += delegate { SyncDirectory(false); };
    }

    // Directory reads stay inside the bundled Connector. The tray never reads device tokens.
    void SyncDirectory(bool show) {
        if (syncing || exiting) return;
        string node = FindNode();
        if (node == null) {
            if (show) MessageBox.Show("请安装 Node.js 24 或更高版本。", Text);
            return;
        }
        syncing = true;
        counter.Text = "正在同步网页名单…";
        ThreadPool.QueueUserWorkItem(delegate {
            DirectoryReply reply = null;
            try {
                var info = new ProcessStartInfo(node, "connector.mjs directory") {
                    WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
                    UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardOutput = true, RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8
                };
                using (var process = Process.Start(info)) {
                    process.BeginErrorReadLine();
                    var data = process.StandardOutput.ReadToEndAsync();
                    if (process.WaitForExit(6500) && process.ExitCode == 0 && data.Wait(500) && data.Result.Length <= 512 * 1024)
                        reply = new JavaScriptSerializer().Deserialize<DirectoryReply>(data.Result);
                }
            } catch { reply = null; }
            OnUI(delegate {
                syncing = false;
                RefreshCount();
                if (exiting) return;
                if (reply == null || reply.sources == null || reply.revoked == null) {
                    if (show) MessageBox.Show("同步未完成，本机列表已保留。请检查网络后重试。", Text);
                    return;
                }
                ApplyDirectory(reply, show);
            });
        });
    }

    void ApplyDirectory(DirectoryReply reply, bool show) {
        var local = new HashSet<string>(reply.sources.Select(s => s.origin + "/" + s.local_id));
        var revoked = new HashSet<string>(reply.revoked.Select(s => s.origin + "/" + s.local_id));
        var shown = new HashSet<string>();
        foreach (var row in rows) {
            if (row.Child == null && revoked.Contains(row.Link.Origin + "/" + row.Link.Id))
                Detail(row, "配对失效 · 核对本机目录后点击启动，重新配对。", Orange);
        }
        using (var d = new Form { Text = "网页中的 Agent", Font = Font, BackColor = Paper,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            StartPosition = FormStartPosition.CenterParent, ClientSize = new Size(492, 403) }) {
            var choices = new FlowLayoutPanel { Bounds = new Rectangle(12, 56, 472, 335), AutoScroll = true,
                FlowDirection = FlowDirection.TopDown, WrapContents = false };
            d.Controls.Add(choices);
            foreach (var source in reply.sources) {
                foreach (var item in source.agents ?? new DirectoryAgent[0]) {
                    var command = "node connector.mjs link --url " + source.origin + " --agent " + item.id;
                    var link = Link.Parse(command);
                    if (link == null || String.IsNullOrWhiteSpace(item.name)) continue;
                    string key = link.Origin + "/" + link.Id;
                    if (!shown.Add(key)) continue;
                    var found = rows.Find(x => x.Link.Id == link.Id);
                    var label = item.name.Replace('\n',' ').Replace('\r',' ').Trim();
                    if (found != null && found.Link.Origin == link.Origin) found.Title.Text = label;
                    if (!show) continue;
                    var panel = new Panel { Size = new Size(443,76), BackColor = Color.White };
                    choices.Controls.Add(panel);
                    Note(panel,label,10,7,275,24,10,true);
                    Note(panel,item.kind + " · " + link.Origin + " · " + link.Id.Substring(0,8),10,33,280,28,8.5f,false);
                    bool here = local.Contains(key);
                    string block = item.mode != "connector" ? "仅 MCP" :
                        found != null ? (found.Link.Origin == link.Origin ? "已添加" : "同 ID 冲突") :
                        item.paired && !here ? (item.status == "online" ? "其他设备在线" : "已配对其他设备") : null;
                    if (block != null) { Note(panel,block,291,18,150,36,9,false); continue; }
                    ActionButton(panel,here ? "恢复" : (revoked.Contains(key) ? "重新配对" : "添加"),306,20,121,true,delegate {
                        if (rows.Any(r => r.Link.Id == link.Id)) return;
                        var saved = new SavedAgent { name = label, command = command };
                        if (!Save(rows.Select(r => r.Saved).Concat(new[] {saved}))) return;
                        var row = MakeRow(saved,link);
                        d.Close();
                        if (here) StartAgent(row);
                        else Detail(row,"请核对目录映射后启动，并在网页核对配对指纹。",Muted);
                    });
                }
            }
            if (!show) return;
            string hint = reply.unavailable > 0 ? "部分服务暂时不可用，已保留本机设置。" :
                shown.Count > 0 ? "恢复已配对的本机 Agent，或添加其他可配对的 Agent。" :
                revoked.Count > 0 ? "配对失效。点击启动或重新粘贴网页配对命令。" :
                "请先粘贴网页配对命令，完成本人确认后再同步。";
            Note(d,hint,15,8,460,40,9,false);
            d.ShowDialog(this);
        }
    }

    void Restore() {
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
    }
    void RefreshCount() {
        empty.Visible = rows.Count == 0;
        counter.Text = Environment.MachineName + "    ·    " + rows.Count(r => r.Online) + " / " + rows.Count + " 在线";
    }
    bool Save(IEnumerable<SavedAgent> profiles) {
        try {
            Directory.CreateDirectory(Path.GetDirectoryName(Config));
            string temp = Config + ".tmp";
            File.WriteAllText(temp, json.Serialize(profiles.ToArray()));
            if (File.Exists(Config)) File.Replace(temp, Config, null);
            else File.Move(temp, Config);
            return true;
        } catch {
            MessageBox.Show("无法保存本机列表。请检查用户目录的写入权限。", Text);
            return false;
        }
    }

    void AddAgent() {
        if (exiting) return;
        using (var d = new Form { Text = "添加 Agent", Font = Font, BackColor = Color.White,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            StartPosition = FormStartPosition.CenterParent, ClientSize = new Size(454, 314) }) {
            Note(d, "本机显示名称", 18, 12, 410, 26, 9, true);
            var name = new TextBox { Bounds = new Rectangle(18,42,418,28), MaxLength = 60 };
            Note(d, "从网页「Agent 接入」复制完整的配对命令", 18, 78, 414, 26, 9, true);
            var input = new TextBox { Multiline = true, Bounds = new Rectangle(18,108,418,77),
                MaxLength = 650, ScrollBars = ScrollBars.Vertical };
            d.Controls.AddRange(new Control[] {name, input});
            var hint = Note(d, "只读取服务地址和 Agent ID。请勿粘贴密钥。",18,191,416,64,9,false);
            input.TextChanged += delegate {
                var link = Link.Parse(input.Text);
                hint.Text = link == null ? "请粘贴从 node connector.mjs link 开始的整条命令。" :
                    "即将连接 " + link.Origin + "\nAgent  " + link.Id;
            };
            d.AcceptButton = ActionButton(d,"保存并连接",310,261,126,true,delegate {
                var link = Link.Parse(input.Text);
                if (link == null || String.IsNullOrWhiteSpace(name.Text)) {
                    hint.Text = "请填写本机显示名称和完整命令，地址须为 HTTPS 或本机 localhost。"; return;
                }
                if (rows.Any(r => r.Link.Id == link.Id)) { hint.Text = "这个 Agent 已在列表中。"; return; }
                var item = new SavedAgent {name = name.Text.Trim(), command = input.Text.Trim()};
                if (!Save(rows.Select(r => r.Saved).Concat(new[] {item}))) return;
                var row = MakeRow(item, link);
                d.Close();
                StartAgent(row);
            });
            d.ShowDialog(this);
        }
    }
    void ChooseFolders(Row r) {
        if (exiting || r.Child != null) return;
        using (var panel = new Form { Text = r.Saved.name + " · 本机目录", Font = Font,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            StartPosition = FormStartPosition.CenterParent, ClientSize = new Size(454,250) }) {
            var folders = new Dictionary<string,string>(r.Saved.folders ?? new Dictionary<string,string>());
            Note(panel, "本机目录键 · 选择已有键可查看或移除", 16,12,424,24,9,true);
            var key = new ComboBox { Bounds = new Rectangle(16,40,258,28), MaxLength = 64 };
            key.Items.AddRange(folders.Keys.ToArray());
            panel.Controls.Add(key);
            var hint = Note(panel, "输入新键并选择目录。请在网页按项目授权，已有同名键的授权也会生效。",16,80,418,76,9,false);
            key.TextChanged += delegate {
                string path;
                hint.Text = folders.TryGetValue(key.Text, out path) ? path : "请使用未占用的键。已有同名键的授权也会生效。";
            };
            ActionButton(panel,"选择目录…",293,36,144,false,delegate {
                if (!System.Text.RegularExpressions.Regex.IsMatch(key.Text, @"\A[\p{L}\p{N}_-]{1,64}\z") ||
                    folders.ContainsKey(key.Text) || (r.Saved.folders != null && r.Saved.folders.ContainsKey(key.Text))) {
                    hint.Text = "请使用新的目录键，仅限字母、数字、连字符和下划线。"; return;
                }
                using (var picker = new FolderBrowserDialog { Description = "选择可读的本机目录" }) {
                    if (picker.ShowDialog(panel) != DialogResult.OK) return;
                    var path = picker.SelectedPath;
                    try {
                        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException();
                        using (var entries = Directory.EnumerateFileSystemEntries(path).GetEnumerator()) entries.MoveNext();
                    } catch (Exception ex) {
                        if (!(ex is IOException || ex is UnauthorizedAccessException || ex is System.Security.SecurityException)) throw;
                        hint.Text = "目录缺失或不可读，请检查本机权限。"; return;
                    }
                    folders.Add(key.Text, path);
                    key.Items.Add(key.Text);
                    hint.Text = "可读 · " + path;
                }
            });
            ActionButton(panel,"移除本机映射",16,190,158,false,delegate {
                if (folders.Remove(key.Text)) { key.Items.Remove(key.Text); key.Text = ""; }
            });
            ActionButton(panel,"保存",310,190,126,true,delegate {
                var before = r.Saved.folders;
                r.Saved.folders = folders;
                if (!Save(rows.Select(row => row.Saved))) { r.Saved.folders = before; return; }
                panel.Close();
            });
            panel.ShowDialog(this);
        }
    }
    Row MakeRow(SavedAgent saved, Link link) {
        var r = new Row { Saved = saved, Link = link,
            Card = new Panel { Size = new Size(454, 144), BackColor = Color.White, Margin = new Padding(0,0,0,10) } };
        r.Title = Note(r.Card, saved.name, 12, 9, 324, 24, 10, true);
        Note(r.Card, link.Origin + "   ·   " + link.Id.Substring(0,8),12,34,318,22,8.5f,false);
        r.Detail = Note(r.Card, "已停止",12,58,422,34,9,false);
        r.Toggle = ActionButton(r.Card,"启动",344,12,96,true,delegate {
            if (r.Child == null) StartAgent(r); else StopAgent(r);
        });
        r.Pair = ActionButton(r.Card,"核对配对",344,100,96,false,delegate {
            string target = r.Pair.Tag as string;
            if (target == null || r.Link.Fingerprint(target) == null) return;
            try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
            catch (System.ComponentModel.Win32Exception) { MessageBox.Show("无法打开默认浏览器。", Text); }
        });
        r.Pair.Visible = false;
        ActionButton(r.Card, "运行设置",12,100,100,false,delegate {
            var url = r.Link.Origin + "/#/agents/" + r.Link.Id + "/model";
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
            catch (System.ComponentModel.Win32Exception) { MessageBox.Show("无法打开默认浏览器。", Text); }
        });
        r.Inspect = ActionButton(r.Card, "任务与停工",120,100,108,false,delegate { Inspect(r); });
        r.Inspect.Visible = false;
        r.Folders = ActionButton(r.Card,"本机目录",236,100,100,false,delegate { ChooseFolders(r); });
        r.Remove = ActionButton(r.Card,"移出列表",344,100,96,false,delegate {
            if (r.Child != null || MessageBox.Show("从本机移除快捷方式和本机目录设置？网页配对及 Agent 仍保留，可从网页同步重新添加。",
                r.Saved.name, MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.OK) return;
            if (!Save(rows.Where(x => x != r).Select(x => x.Saved))) return;
            rows.Remove(r);
            r.Card.Dispose();
            RefreshCount();
        });
        rows.Add(r);
        list.Controls.Add(r.Card);
        RefreshCount();
        return r;
    }

static string FindNode() {
        foreach (string raw in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
            var dir = raw.Trim().Trim('"');
            if (dir.Length < 3 || dir[1] != ':' || dir[2] != '\\') continue;
            var path = Path.Combine(dir, "node.exe");
            if (File.Exists(path)) return path;
        }
        return null;
    }
    static void Detail(Row r, string message, Color colour) {
        r.Detail.ForeColor = colour;
        r.Detail.Text = message;
    }
    void OnUI(Action callback) {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(callback); } catch (InvalidOperationException) {}
    }
    void StartAgent(Row r) {
        if (r.Child != null || exiting) return;
        string node = FindNode();
        if (node == null || FileVersionInfo.GetVersionInfo(node).FileMajorPart < 24) {
            Detail(r, "请安装 Node.js 24 或更高版本并重新打开应用。", Orange); return;
        }
        var args = r.Link.Arguments;
        if (r.Saved.folders != null && r.Saved.folders.Count > 0) {
            try {
                var map = Path.Combine(Path.GetDirectoryName(Config), "dirs-" + r.Link.Id + ".json");
                File.WriteAllText(map + ".tmp", json.Serialize(r.Saved.folders));
                if (File.Exists(map)) File.Replace(map + ".tmp", map, null);
                else File.Move(map + ".tmp", map);
                args += " --dirs \"" + map + "\"";
            } catch {
                Detail(r, "无法准备本机目录映射，请检查权限。", Orange);
                return;
            }
        }
        var info = new ProcessStartInfo(node, args) {
            WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        var child = new Process { StartInfo = info, EnableRaisingEvents = true };
        r.Child = child;
        r.Remove.Visible = false;
        r.Folders.Visible = false;
        r.Toggle.Text = "停止";
        Detail(r, "正在连接…", Muted);
        child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            if (e.Data != null) OnUI(delegate { if (r.Child == child) Receive(r, e.Data); });
        };
        // Do not log or render raw stderr. It might contain personal paths.
        child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            if (e.Data == null) return;
            string hint = e.Data.Contains("GEMINI_API_KEY") ? "请先配置 GEMINI_API_KEY 并重新打开应用。" :
                e.Data.Contains("already running") ? "其他入口正在运行，请先在原入口停止。" :
                e.Data.Contains("Pending device recovery") ? "请运行 status 核实停工并导出未送达结果。" :
                e.Data.Contains("Device check unavailable") ? "服务暂不可用，配对已保留，请稍后重试。" :
                e.Data.Contains("already paired") ? "该 Agent 已配对，或接入请求已过期。" :
                e.Data.Contains("CLI not found") ? "未找到本机 Agent CLI，请检查安装和 PATH。" : null;
            if (hint != null) OnUI(delegate { if (r.Child == child) Detail(r,hint,Orange); });
        };
        child.Exited += delegate { OnUI(delegate { if (r.Child == child) Ended(r, child.ExitCode); }); };
        try {
            child.Start();
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
        } catch (Exception ex) {
            if (!(ex is System.ComponentModel.Win32Exception || ex is InvalidOperationException ||
                ex is IOException || ex is UnauthorizedAccessException)) throw;
            Ended(r, 1);
        }
    }
    void Receive(Row r, string line) {
        if (line == "LINKER_BUSY") {
            exiting = false;
            r.Stopping = false;
            r.Toggle.Enabled = true;
            r.Busy = true;
            Detail(r, "请等待任务完成并回传后再停止。", Orange);
            Restore();
            return;
        }
        if (r.Stopping) return;
        string fp = r.Link.Fingerprint(line);
        if (fp != null) {
            r.Pair.Tag = line;
            r.Pair.Visible = true;
            Detail(r, "请在网页核对指纹  " + fp, Blue);
            return;
        }
        if (!line.StartsWith("LINKER_STATUS ", StringComparison.Ordinal)) return;
        Status status;
        try { status = json.Deserialize<Status>(line.Substring("LINKER_STATUS ".Length)); }
        catch (ArgumentException) { return; }
        if (status == null) return;
        if (status.online) {
            r.Pair.Tag = null;
            r.Pair.Visible = false;
        }
        // Control.Visible also becomes false when the window is in the tray.
        if (r.Pair.Tag != null) return;
        r.Busy = status.active > status.received || status.pending > 0;
        r.Attempts = status.attempts ?? new LocalAttempt[0];
        r.Inspect.Visible = r.Attempts.Length > 0;
        if (!r.Online && status.online) SyncDirectory(false);
        r.Online = status.online;
        string work = status.invalid ? "配对失效，请停止后重新启动并配对" :
            status.replaced ? "其他入口已连接，请先核对" :
            status.verify > 0 ? "停工待核实 · 请运行 status" :
            status.owner_reports > 0 ? "有未送达结果 · 请运行 status" :
            r.Attempts.Any(a => a.stopping) ? "正在核实停工…" :
            r.Attempts.Any(a => a.stalled) ? "超过 5 分钟无输出，请核查任务" :
            status.reason == "cli_failed" ? "客户端执行失败，请检查设置后重试" :
            status.active > status.received ? (status.active-status.received) + " 个任务执行中" :
            status.received > 0 ? "等待开工确认" : status.pending > 0 ? "正在回传结果" : "空闲";
        string connection = r.Online ? (status.accepting == false ? "在线 · 已暂停" :
            status.accepting == true ? "可接单" : "已连接") : (status.invalid || status.replaced ? "已断开" : "正在连接");
        Detail(r, connection + "   ·   " + work, r.Online && status.reason == null ? Green : Orange);
        r.Toggle.Enabled = !r.Busy;
        RefreshCount();
    }
    void Inspect(Row row) {
        var menu = new ContextMenuStrip();
        var expected = row.Child;
        foreach (var item in row.Attempts ?? new LocalAttempt[0]) {
            Guid id;
            if (!Guid.TryParseExact(item.attempt_id, "D", out id) || item.generation < 1) continue;
            string label = item.attempt_id.Substring(0,8) + " · " +
                (item.stopping ? "停工核对中" : item.idle_seconds + " 秒无输出 · 停止任务…");
            var button = menu.Items.Add(label);
            button.Enabled = !item.stopping;
            button.Click += delegate {
                if (MessageBox.Show("仅停止任务 " + item.attempt_id + "？其他任务和连接继续运行。",
                    row.Saved.name, MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.OK ||
                    expected == null || expected != row.Child) return;
                try {
                    byte[] bytes = Encoding.ASCII.GetBytes("interrupt " + item.attempt_id + " " + item.generation + "\n");
                    expected.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
                    expected.StandardInput.BaseStream.Flush();
                } catch (Exception ex) {
                    if (!(ex is IOException || ex is InvalidOperationException)) throw;
                    Detail(row,"停工请求未确认，请重试。",Orange);
                }
            };
        }
        menu.Closed += delegate { menu.Dispose(); };
        menu.Show(row.Inspect, new Point(0,row.Inspect.Height));
    }
    void StopAgent(Row r) {
        if (r.Child == null || r.Stopping || r.Busy) return;
        r.Stopping = true;
        r.Toggle.Enabled = false;
        Detail(r, "正在停止…", Muted);
        try {
            var stream = r.Child.StandardInput.BaseStream;
            byte[] command = Encoding.ASCII.GetBytes("stop\n");
            stream.Write(command, 0, command.Length);
            stream.Flush();
        } catch (Exception ex) {
            if (!(ex is IOException || ex is InvalidOperationException)) throw;
            exiting = false;
            r.Stopping = false;
            r.Toggle.Enabled = true;
            Detail(r, "未确认停止，请重试并核对网页状态。", Orange);
        }
    }
    void Ended(Row r, int code) {
        r.Child.Dispose();
        r.Child = null;
        r.Stopping = r.Online = r.Busy = false;
        r.Toggle.Enabled = true;
        r.Toggle.Text = "启动";
        r.Pair.Visible = false;
        r.Pair.Tag = null;
        r.Remove.Visible = true;
        r.Folders.Visible = true;
        r.Inspect.Visible = false;
        r.Attempts = null;
        if (code == 0) Detail(r, "已停止", Muted);
        else if (r.Detail.ForeColor != Orange || r.Detail.Text.StartsWith("等待连接"))
            Detail(r, "连接未完成，请核对网络、配对及 CLI 设置。", Orange);
        RefreshCount();
        if (exiting && rows.All(item => item.Child == null)) Quit();
    }
    void Quit() {
        if (rows.Any(r => r.Busy)) {
            Restore();
            MessageBox.Show("仍有任务在执行或等待回传，请稍后再退出。", Text);
            return;
        }
        exiting = true;
        if (rows.Any(r => r.Child != null)) {
            foreach (var r in rows) StopAgent(r);
            return;
        }
        closing = true;
        Close();
    }
}
