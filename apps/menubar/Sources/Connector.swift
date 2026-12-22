import Foundation
import SQLite3

enum HostProfile: String {
    case mini = "Mac mini", air = "MacBook Air", missing = "本机"
    static let support = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/Agent-Linker")

    static func detect() -> HostProfile {
        if trusted(.mini) { return .mini }
        if trusted(.air) { return .air }
        return .missing
    }

    var script: URL {
        Self.support.appendingPathComponent(self == .mini ? "mini/manager" : "agent_linker.py")
    }

    static func trusted(_ host: HostProfile) -> Bool {
        guard host != .missing else { return false }
        let fm = FileManager.default
        for url in [host.script, host.script.deletingLastPathComponent(), support] {
            guard let attrs = try? fm.attributesOfItem(atPath: url.path),
                  let uid = attrs[.ownerAccountID] as? NSNumber, uid.uint32Value == getuid(),
                  let mode = attrs[.posixPermissions] as? NSNumber, mode.intValue & 0o022 == 0,
                  attrs[.type] as? FileAttributeType == (url == host.script ? .typeRegular : .typeDirectory)
            else { return false }
        }
        return true
    }

    func invoke(_ action: String) throws -> String {
        guard Self.trusted(self) else { throw MenuFailure.noSetup }
        let result: Output
        if self == .mini {
            result = try command("/bin/zsh", [script.path, action], timeout: 22)
        } else {
            result = try command("/Library/Frameworks/Python.framework/Versions/3.11/bin/python3",
                                 ["-I", script.path, action], timeout: action == "status" ? 4 : 35)
        }
        guard result.status == 0 else { throw MenuFailure.manager }
        return result.text
    }

    // Detect the process from its existing supervisor. Do not start the tunnel on refresh.
    func pid() throws -> Int32? {
        switch self {
        case .mini:
            let status = try command("/bin/launchctl", ["list", "local.agent-linker.dual.mini"])
            if status.status == 113 || status.text.contains("Could not find service") { return nil }
            guard status.status == 0 else { throw MenuFailure.check }
            return try Self.parseMini(status.text)
        case .air: return try Self.parseAir(invoke("status"))
        case .missing: throw MenuFailure.noSetup
        }
    }

    static func parseMini(_ text: String) throws -> Int32? {
        guard let row = text.split(separator: "\n").first(where: { $0.contains("\"PID\" =") }) else {
            throw MenuFailure.check
        }
        let fields = row.split(separator: "=", maxSplits: 1)
        guard fields.count == 2,
              let pid = Int32(fields[1].trimmingCharacters(in: CharacterSet(charactersIn: " ;\t"))),
              pid > 1 else { throw MenuFailure.check }
        return pid
    }

    static func parseAir(_ text: String) throws -> Int32? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasSuffix("Connector 未启动") || value == "当前没有由这些入口启动的连接。" { return nil }
        guard let tail = value.components(separatedBy: "Connector ").last, tail != value,
              let pid = Int32(tail), pid > 1 else { throw MenuFailure.check }
        return pid
    }
}

struct Output {
    let status: Int32
    let text: String
}

enum MenuFailure: LocalizedError {
    case noSetup, manager, check, timeout, busy, pending, starting, stopping, workspace
    var errorDescription: String? {
        switch self {
        case .noSetup: return "未找到本机启动器，请先完成设备接入。"
        case .manager: return "启动器未能完成操作，请检查校园网和设备配对。"
        case .check: return "无法确认进程或任务状态，请刷新后重试。"
        case .timeout: return "连接超时，请检查网络后重试。"
        case .busy: return "任务仍在执行，完成后才能停止。"
        case .pending: return "正在等待结果回传，稍后再停止。"
        case .starting: return "Connector 未能启动，请检查原设备配置。"
        case .stopping: return "Connector 仍在运行，请稍后刷新。"
        case .workspace: return "未能打开工作区，请检查本机连接。"
        }
    }
}

// Run only fixed, local helpers. Background processes must not hold a pipe open.
// tmpfile is unlinked, so command output is never left in a named log.
func command(_ executable: String, _ arguments: [String], timeout: TimeInterval = 4,
             environment: [String: String]? = nil) throws -> Output {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: executable)
    task.arguments = arguments
    if let environment { task.environment = environment }
    task.standardInput = FileHandle.nullDevice
    guard let file = tmpfile() else { throw MenuFailure.check }
    defer { fclose(file) }
    let output = FileHandle(fileDescriptor: fileno(file), closeOnDealloc: false)
    task.standardOutput = output
    task.standardError = FileHandle.nullDevice
    let done = DispatchSemaphore(value: 0)
    task.terminationHandler = { _ in done.signal() }
    do { try task.run() } catch { throw MenuFailure.manager }
    guard done.wait(timeout: .now() + timeout) == .success else {
        if task.isRunning { task.terminate() }
        throw MenuFailure.timeout
    }
    try output.seek(toOffset: 0)
    let data = try output.read(upToCount: 512 * 1024) ?? Data()
    return Output(status: task.terminationStatus, text: String(decoding: data, as: UTF8.self))
}

struct Activity: Equatable {
    let active: Int
    let pending: Int
    static func read(_ path: String) throws -> Activity {
        var db: OpaquePointer?
        let rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, nil)
        defer { sqlite3_close(db) }
        guard rc == SQLITE_OK, let db else { throw MenuFailure.check }
        sqlite3_busy_timeout(db, 350)
        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        let sql = """
        SELECT (SELECT count(*) FROM inbox WHERE state NOT IN ('finished','failed','stopped')),
               (SELECT count(*) FROM outbox)
        """
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK,
              sqlite3_step(statement) == SQLITE_ROW else { throw MenuFailure.check }
        return Activity(active: Int(sqlite3_column_int(statement, 0)), pending: Int(sqlite3_column_int(statement, 1)))
    }
}

struct Snapshot: Equatable {
    var host: HostProfile
    var pid: Int32?
    var linked = false
    var activity: Activity?
    var deviceHome: String?
    var running: Bool { pid != nil }
    var stopBlock: MenuFailure? {
        guard running else { return nil }
        guard let activity else { return .check }
        if activity.active > 0 { return .busy }
        if activity.pending > 0 { return .pending }
        return nil
    }

    // The live process owns the inbox. This also discovers Air's non-default home
    // without reading device credentials, directory mappings or private job text.
    static func parseHandles(_ list: String) -> (database: String?, tcp: Bool) {
        var database: String?
        var isTunnel = false
        var connected = false
        var sawProcess = false
        for line in list.split(separator: "\n") {
            if line.first == "p" {
                guard !sawProcess else { return (nil, false) }
                sawProcess = true
                isTunnel = false
                connected = false
                database = nil
            } else if line.first == "n" {
                if line.hasSuffix("/inbox.sqlite") { database = String(line.dropFirst()) }
                isTunnel = line.hasSuffix("->127.0.0.1:3000") || line.hasSuffix("->[::1]:3000")
            } else if line == "TST=ESTABLISHED" && isTunnel { connected = true }
        }
        return (database, connected && database != nil)
    }

    static func inspect() throws -> Snapshot {
        let host = HostProfile.detect()
        if host == .missing { return Snapshot(host: host) }
        guard let pid = try host.pid() else { return Snapshot(host: host) }
        let handle = try command("/usr/sbin/lsof", ["-nP", "-p", String(pid), "-FpcnT"])
        guard handle.status == 0, handle.text.hasPrefix("p\(pid)\n") else {
            if try host.pid() == nil { return Snapshot(host: host) }
            throw MenuFailure.check
        }
        let (path, connected) = parseHandles(handle.text)
        let activity = path.flatMap { try? Activity.read($0) }
        return Snapshot(host: host, pid: pid, linked: connected, activity: activity,
                        deviceHome: path.map { ($0 as NSString).deletingLastPathComponent })
    }
}

enum ConnectorCommand: String {
    case start, stop, workspace, manage
    var progress: String {
        switch self {
        case .start: return "正在启动…"
        case .stop: return "正在停止…"
        case .workspace, .manage: return "正在打开…"
        }
    }
}

enum ConnectorService {
    static let origin = "http://localhost:3000/"
    static func webReady() -> Bool {
        guard let page = try? command("/usr/bin/curl",
            ["-q", "--noproxy", "*", "--max-time", "3", "-fsS", origin], timeout: 4)
        else { return false }
        return page.status == 0 && page.text.contains("<title>Agent Linker</title>")
    }

    static func perform(_ action: ConnectorCommand, modelURL: URL? = nil) throws -> URL? {
        let host = HostProfile.detect()
        if action == .manage || action == .workspace {
            if !webReady() {
                guard host != .missing else { throw MenuFailure.noSetup }
                if host == .mini {
                    _ = try host.invoke("open")
                    if modelURL == nil { return nil }
                } else {
                    _ = try host.invoke("check")
                }
                guard webReady() else { throw MenuFailure.workspace }
            }
            return modelURL ?? URL(string: origin + (action == .manage ? "#/agents" : ""))
        }
        guard host != .missing else { throw MenuFailure.noSetup }
        let state = try Snapshot.inspect()
        if action == .stop {
            guard let pid = state.pid else { return nil }
            if let block = state.stopBlock { throw block }
            guard try host.pid() == pid else { throw MenuFailure.check }
        } else if state.running { return nil }
        _ = try host.invoke(action.rawValue)
        for _ in 0..<10 {
            if (try host.pid() != nil) == (action == .start) { return nil }
            Thread.sleep(forTimeInterval: 0.25)
        }
        throw action == .start ? MenuFailure.starting : MenuFailure.stopping
    }
}
