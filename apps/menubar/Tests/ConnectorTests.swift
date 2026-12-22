import Foundation
import SQLite3

// Exercise only parsers and local, read-only database probes. Never invoke a manager.
private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String, line: UInt = #line) { description = "ConnectorTests.swift:\(line) \(message)" }
}

private func expect(_ condition: @autoclosure () throws -> Bool, line: UInt = #line) throws {
    if try !condition() { throw Failure("check failed", line: line) }
}

private func expectUnknown<T>(_ read: @autoclosure () throws -> T, line: UInt = #line) throws {
    do {
        _ = try read()
        throw Failure("expected an unknown state", line: line)
    } catch MenuFailure.check {}
}

private func processTests() throws {
    let mini = "{\n\t\"LastExitStatus\" = 0;\n\t\"PID\" = 46942;\n}"
    try expect(try HostProfile.parseMini(mini) == 46942)
    try expectUnknown(try HostProfile.parseMini("\"LastExitStatus\" = 0;"))
    try expectUnknown(try HostProfile.parseMini("\"PID\" = -42;"))
    try expectUnknown(try HostProfile.parseMini("\"PID\" = 12x34;"))
    try expect(try HostProfile.parseAir("连接进程 27239，Connector 27251\n") == 27251)
    try expect(try HostProfile.parseAir("连接进程 27239，Connector 未启动\n") == nil)
    try expect(try HostProfile.parseAir("当前没有由这些入口启动的连接。\n") == nil)
    try expectUnknown(try HostProfile.parseAir("连接进程 27239"))
    try expectUnknown(try HostProfile.parseAir("连接进程 27239，Connector 0\n"))
}

private func connectionTests() throws {
    let path = "/tmp/Agent Linker/联调 目录/inbox.sqlite"
    let process = "p171\ncnode\nn\(path)\nn\(path)-wal\n"
    let tunnel = "n127.0.0.1:49215->127.0.0.1:3000\nTST=ESTABLISHED\n"
    let ipv6 = "n[::1]:64331->[::1]:3000\nTST=ESTABLISHED\n"
    let result = Snapshot.parseHandles(process + tunnel)
    try expect(result.database == path && result.tcp)
    try expect(Snapshot.parseHandles(process + ipv6).tcp)
    try expect(!Snapshot.parseHandles(process).tcp)
    try expect(!Snapshot.parseHandles(process + "n127.0.0.1:3000\nTST=LISTEN\n").tcp)
    try expect(!Snapshot.parseHandles(process + "n[::1]:64331->[::1]:3000\nTST=CLOSE_WAIT\n").tcp)
    try expect(!Snapshot.parseHandles(process + "n127.0.0.1:3000->127.0.0.1:49215\nTST=ESTABLISHED\n").tcp)
    try expect(!Snapshot.parseHandles(process + "n10.0.0.1:49215->10.0.0.2:3000\nTST=ESTABLISHED\n").tcp)
    let browser = "p199\ncBrowser\n" + tunnel
    try expect(!Snapshot.parseHandles(browser).tcp)
    try expect(!Snapshot.parseHandles(process + browser).tcp)
}

private func stopTests(in directory: URL) throws {
    let folder = directory.appendingPathComponent("设备 A")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    let path = folder.appendingPathComponent("inbox.sqlite").path
    try expectUnknown(try Activity.read(path))
    try expect(!FileManager.default.fileExists(atPath: path))
    try expect(Snapshot(host: .mini).stopBlock == nil)
    try expect(Snapshot(host: .mini, pid: 171).stopBlock == .check)

    var db: OpaquePointer?
    defer { sqlite3_close(db) }
    guard sqlite3_open(path, &db) == SQLITE_OK else { throw Failure("open failed") }
    func sql(_ statement: String, line: UInt = #line) throws {
        guard sqlite3_exec(db, statement, nil, nil, nil) == SQLITE_OK else {
            throw Failure(String(cString: sqlite3_errmsg(db)), line: line)
        }
    }
    func snapshot() throws -> Snapshot {
        Snapshot(host: .mini, pid: 171, linked: false, activity: try Activity.read(path))
    }
    try sql("PRAGMA journal_mode=WAL; CREATE TABLE inbox(state TEXT NOT NULL);")
    try expectUnknown(try Activity.read(path))
    try sql("CREATE TABLE outbox(message_id TEXT);")
    try expect(try snapshot().stopBlock == nil)
    try sql("INSERT INTO inbox VALUES ('finished'),('failed'),('stopped');")
    try expect(try snapshot().stopBlock == nil)
    // A newer Connector can introduce non-terminal states before the UI updates.
    for state in ["received", "starting", "running", "stopping", "future-state"] {
        try sql("INSERT INTO inbox VALUES ('\(state)');")
        try expect(try snapshot().stopBlock == .busy)
        try sql("DELETE FROM inbox WHERE state='\(state)';")
    }
    try sql("INSERT INTO outbox VALUES ('a'),('b');")
    try expect(try snapshot().stopBlock == .pending)
    try sql("INSERT INTO inbox VALUES ('starting'),('running');")
    try expect(try snapshot().activity == Activity(active: 2, pending: 2))
    try expect(try snapshot().stopBlock == .busy)
    try sql("BEGIN IMMEDIATE; UPDATE inbox SET state='finished'; DELETE FROM outbox;")
    try expect(try snapshot().stopBlock == .busy)
    try sql("COMMIT;")
    try expect(try snapshot().stopBlock == nil)
}

@main
struct ConnectorTests {
    static func main() {
        do {
            guard CommandLine.arguments.count == 2 else { throw Failure("run test.sh") }
            try processTests()
            try connectionTests()
            try stopTests(in: URL(fileURLWithPath: CommandLine.arguments[1]))
            print("Passed: mini and Air supervisors, loopback connection ownership, SQLite task and upload guards.")
        } catch {
            print(error)
            exit(1)
        }
    }
}
