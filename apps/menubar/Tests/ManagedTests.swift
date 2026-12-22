import AppKit
import SwiftUI

private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String, line: UInt = #line) { description = "ManagedTests.swift:\(line) \(message)" }
}

private func expect(_ condition: @autoclosure () throws -> Bool, line: UInt = #line) throws {
    if try !condition() { throw Failure("check failed", line: line) }
}

private func rejects<T>(_ action: @autoclosure () throws -> T, line: UInt = #line) throws {
    do {
        _ = try action()
        throw Failure("unexpectedly accepted", line: line)
    } catch is SetupError {}
}

@MainActor private func waitFor(_ condition: () -> Bool, line: UInt = #line) throws {
    let deadline = Date().addingTimeInterval(8)
    while !condition() {
        if Date() > deadline { throw Failure("timed out", line: line) }
        RunLoop.main.run(until: Date().addingTimeInterval(0.03))
    }
}

// Optional off-screen captures. The test never instantiates AgentLinkerApp.
@MainActor private func capture(_ model: MenuState, _ name: String) throws {
    guard ProcessInfo.processInfo.environment["MENU_SCREENSHOTS"] == "1" else { return }
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    if let image = NSImage(contentsOfFile: "dist/Agent Linker.app/Contents/Resources/AppIcon.icns") {
        app.applicationIconImage = image
    }
    let panel = NSHostingView(rootView: PanelView(model: model).background(Color(nsColor: .windowBackgroundColor)))
    let window = NSWindow(contentRect: .init(x: -5000, y: -5000, width: 352, height: 350),
                          styleMask: .borderless, backing: .buffered, defer: false)
    window.appearance = NSAppearance(named: .aqua)
    window.contentView = panel
    window.setContentSize(panel.fittingSize)
    window.orderBack(nil)
    RunLoop.main.run(until: Date().addingTimeInterval(0.12))
    window.setContentSize(panel.fittingSize)
    window.displayIfNeeded()
    try expect(panel.bounds.height < 620 && panel.bounds.width == 352)
    guard let image = panel.bitmapImageRepForCachingDisplay(in: panel.bounds) else { throw Failure("bitmap") }
    panel.cacheDisplay(in: panel.bounds, to: image)
    let output = URL(fileURLWithPath: "dist", isDirectory: true)
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    try image.representation(using: .png, properties: [:])!.write(to: output.appendingPathComponent(name + ".png"))
    window.orderOut(nil)
}

private func credentialTests(_ path: String) throws {
    func write(_ source: String, _ mode: Int = 0o600) throws {
        try Data(source.utf8).write(to: URL(fileURLWithPath: path), options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path)
    }
    let inherited = ["PATH": "/bin", "OPENAI_API_KEY": "omit"]
    try write("GEMINI_API_KEY=fixture_A+=\n", 0o644)
    try rejects(try CredentialSource.environment(for: path, inheriting: inherited))
    for source in ["NODE_OPTIONS=--inspect", "GEMINI_API_KEY=$(x)", "GEMINI_API_KEY=$HOME",
                   "OPENAI_API_KEY=abc\nGEMINI_API_KEY=def", "OPENAI_API_KEY=abc;ls",
                   "export OPENAI_API_KEY=abc", "GEMINI_API_KEY=abc\n\n", "=GEMINI_API_KEY=abc",
                   "OPENAI_API_KEY=", "OPENAI_API_KEY=" + String(repeating: "a", count: 8192)] {
        try write(source)
        try rejects(try CredentialSource.environment(for: path, inheriting: inherited))
    }
    for name in CredentialSource.keys {
        try write(name + "=test-key\r\n")
        try expect(try CredentialSource.environment(for: path, inheriting: inherited) == ["PATH": "/bin", name: "test-key"])
    }
    try write("GEMINI_API_KEY=fixture_A+=\n", 0o400)
    try expect(try CredentialSource.environment(for: path, inheriting: inherited) == ["PATH": "/bin", "GEMINI_API_KEY": "fixture_A+="])
    try FileManager.default.createSymbolicLink(atPath: path + ".link", withDestinationPath: path)
    try rejects(try CredentialSource.environment(for: path + ".link", inheriting: inherited))
}

@MainActor private func run(in directory: URL) throws {
    let key = directory.appendingPathComponent("provider.env").path
    try credentialTests(key)
    func command(_ origin: String = "http://localhost:3000") -> String {
        "node connector.mjs link --url \(origin) --agent \(UUID().uuidString.lowercased())"
    }
    let a = try AgentProfile(command: command(), name: "论文复核", slots: 3, model: "org/model-v1.0:a_b+2", effort: "high", keyFile: key)
    let b = try AgentProfile(command: command(), name: "评测助手")
    let hash = String(repeating: "ab10cdef", count: 8)
    for value in [command("http://example.org"), command("https://user@example.org"),
                  command("https://example.org/?token=a"), command("https://localhost:0"),
                  a.command + " --bin /bin/sh", a.command + ";echo hi", "echo " + a.command] {
        try rejects(try AgentProfile(command: value, name: "未知"))
    }
    try rejects(try AgentProfile(command: command(), name: "X", slots: 9))
    try rejects(try AgentProfile(command: command(), name: "X", effort: "auto"))
    try rejects(try AgentProfile(command: command(), name: "X", model: "--system"))
    try rejects(try AgentProfile(command: command(), name: "X", model: String(repeating: "a", count: 129)))
    try rejects(try AgentProfile(command: command(), name: "X", binary: "sh"))
    let c = try AgentProfile(command: command("https://example.org"), name: "C", binary: "/bin/test", directories: "/tmp/work folders 1.json")
    let target = "http://localhost:3000/#/agents/" + a.uuid + "/model"
    try expect(a.modelURL?.absoluteString == target)
    try expect(c.modelURL?.absoluteString == "https://example.org/#/agents/" + c.uuid + "/model")
    for key in [
        "https://example.org/not-a-uuid", "file:///tmp/" + a.uuid, "http://example.org/" + a.uuid,
        "https://example.org/path/" + a.uuid, "https://user@example.org/" + a.uuid,
        "https://example.org/?token=bad/" + a.uuid, "http://localhost:0/" + a.uuid,
    ] {
        let invalid = AgentDirectory(cache: NameCache(names: [key: "test"], legacyKey: key, hiddenKey: key))
        try expect(invalid.launcherModelURL == nil && invalid.offlineLauncher == nil)
    }
    try expect(Array(c.arguments.suffix(4)) == ["--bin", "/bin/test", "--dirs", "/tmp/work folders 1.json"])
    try expect(!b.arguments.contains("--model") && !b.arguments.contains("--effort"))
    try expect(ControlEvent.parse(a.confirmationPrefix + hash, for: b) == nil)
    try expect(ControlEvent.parse(a.confirmationPrefix + hash + "?token=x", for: a) == nil)
    try expect(ControlEvent.parse("LINKER_STATUS {\"online\":true,\"active\":0,\"pending\":0}", for: a)
        == .status(ControlStatus(online: true, active: 0, pending: 0)))
    try expect(ControlEvent.parse("LINKER_STATUS {\"online\":true,\"active\":-1,\"pending\":0}", for: a) == nil)

    let store = ProfileStore(directory: directory.appendingPathComponent("Menu"))
    try rejects(try store.save([a, a]))
    let fixture = URL(fileURLWithPath: "Tests/Control.mjs").standardizedFileURL
    let paths = RuntimePaths(connector: fixture,
                             environment: ["HOME": directory.path, "FIXTURE": directory.path,
                                           "PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin"])
    let menu = MenuState(store: store, paths: paths, launcher: .missing)
    try expect(menu.count == 0)
    try capture(menu, "empty")
    let first = AgentDraft()
    first.name = a.name; first.command = a.command
    first.slots = 3; first.keyFile = key
    menu.editor = first
    first.expanded = true
    try capture(menu, "new-agent")
    first.model = a.model
    first.effort = a.effort
    menu.save(first, startAfter: true)
    try waitFor { menu.agents.first?.pairing?.code == "AB10CDEF" }
    try expect(menu.agents.first?.pairing?.url.absoluteString == a.confirmationPrefix + hash)
    let args = try Data(contentsOf: directory.appendingPathComponent(a.uuid + ".args"))
    try expect(try JSONDecoder().decode([String].self, from: args) == Array(a.arguments.dropFirst(5)))
    try expect(try !String(contentsOf: store.path, encoding: .utf8).contains(hash))
    let duplicate = AgentDraft()
    duplicate.name = "另一个名字"; duplicate.command = a.command
    menu.save(duplicate, startAfter: false)
    try expect(menu.count == 1 && duplicate.error != nil)
    let second = AgentDraft()
    second.name = b.name; second.command = b.command
    menu.save(second, startAfter: true)
    func simulate(_ profile: AgentProfile, _ mode: String) throws {
        try Data(mode.utf8).write(to: directory.appendingPathComponent(profile.uuid), options: .atomic)
    }
    try simulate(a, "busy")
    try waitFor { menu.agents[0].pairing != nil && menu.agents[1].status?.active == 1 }
    try capture(menu, "pair")
    try expect(try !String(contentsOf: store.path, encoding: .utf8).contains("fixture_A"))
    try expect(try String(contentsOf: directory.appendingPathComponent(a.uuid + ".key"), encoding: .utf8) == "YES")
    try expect(try String(contentsOf: directory.appendingPathComponent(b.uuid + ".key"), encoding: .utf8) == "NO")
    try simulate(b, "idle")
    try waitFor { menu.online == 2 }
    try expect(menu.agents[0].pairing == nil && menu.agents[0].status?.kind == "pi")
    try expect(!menu.canSwitchAll && !menu.requestQuit())
    try expect(menu.agents[1].profile.modelURL?.absoluteString == target)
    menu.confirmation = .managed(a.id)
    menu.confirmRemoval(.managed(a.id))
    try expect(menu.confirmation == .managed(a.id) && menu.removing == nil)
    menu.confirmation = nil
    menu.remove(a.id); menu.stop(a.id); menu.switchAll(false)
    try expect(menu.count == 2 && !menu.agents.contains(where: \.stopping))
    try capture(menu, "agents")
    try simulate(a, "upload")
    try waitFor { menu.agents[1].status?.pending == 1 }
    try expect(!menu.agents[1].canStop)
    try expect(!menu.canRemove(.managed(a.id)))
    menu.stop(b.id)
    try waitFor { !menu.agents[0].running }
    try expect(menu.agents[1].running)
    try simulate(a, "idle")
    try waitFor { menu.canSwitchAll }
    try simulate(a, "refuse")
    menu.stop(a.id)
    try waitFor { menu.agents[1].error != nil && !menu.agents[1].stopping }
    try simulate(a, "idle")
    try waitFor { menu.agents[1].error == nil }
    menu.switchAll(false)
    try waitFor { !menu.anyRunning }
    let reopened = MenuState(store: store, paths: paths, launcher: .missing)
    try expect(reopened.agents.map(\.profile) == [b, a] && !reopened.anyRunning)
    reopened.switchAll(true)
    try waitFor { reopened.online == 2 }
    reopened.switchAll(false)
    try waitFor { !reopened.anyRunning }
    let edit = AgentDraft(a)
    reopened.editor = edit
    try capture(reopened, "edit-agent")
    edit.slots = 8
    try expect(try edit.profile().effort == a.effort)
    edit.model = "another-model"
    try expect(try edit.profile().effort.isEmpty)
    try expect(try !edit.profile().arguments.contains("--effort"))
    edit.model = " \(a.model) "
    try expect(try edit.profile().effort == a.effort)
    edit.name = "已修改"
    reopened.save(edit, startAfter: false)
    try expect(try store.read().last?.name == edit.name)
    try expect(try store.read().last?.effort == a.effort)
    reopened.remove(a.id)
    try expect(try store.read() == [b])
    reopened.start(b.id)
    try waitFor { reopened.online == 1 }
    reopened.confirmation = .managed(b.id)
    reopened.confirmRemoval(.managed(b.id))
    try waitFor { reopened.count == 0 && reopened.removing == nil }
    try expect(try store.read().isEmpty)

    // EOF alone cannot authorize removal while the process is still alive.
    try simulate(b, "stop-gate")
    try store.save([b])
    let gated = MenuState(store: store, paths: paths, launcher: .missing)
    gated.start(b.id)
    try waitFor { gated.online == 1 }
    gated.confirmation = .managed(b.id)
    gated.confirmRemoval(.managed(b.id))
    let closed = directory.appendingPathComponent(b.uuid + ".closed").path
    try waitFor { FileManager.default.fileExists(atPath: closed) }
    try expect(gated.removing == .managed(b.id) && gated.agents.first?.stopping == true)
    try expect(try store.read() == [b])
    try simulate(b, "release")
    try waitFor { gated.count == 0 && gated.removing == nil }
    try expect(try store.read().isEmpty)

    // A rapid exit races both readers. Keep the final status and diagnostic,
    // and deliver exactly one terminal event after them on every restart.
    try simulate(b, "stop-failure")
    for _ in 0..<4 {
        let runner = ManagedConnector()
        var events = [ControlEvent]()
        runner.start(b, paths: paths) { events.append($0) }
        try waitFor { !events.isEmpty }
        guard case .status(let first) = events.first, first.online else {
            throw Failure("expected initial online status")
        }
        runner.stop()
        try waitFor { if case .ended = events.last { return true }; return false }
        let last = ControlStatus(online: false, active: 0, pending: 1)
        try expect(Array(events.suffix(2)) == [.status(last), .ended("请在高级设置选择 Pi 凭据文件。")])
        try expect(events.dropLast().allSatisfy { if case .status = $0 { return true }; return false })
    }

    // Use a synthetic launcher. No test may invoke the real start/stop utility.
    let old = MenuState(store: store, paths: paths, launcher: .mini)
    try expect(old.directory.launcherModelURL == nil)
    let local = "http://127.0.0.1:3000"
    let web = "http://localhost:3000"
    let fresh = UUID(), remote = UUID(), mcp = UUID()
    func roster(_ name: String) -> DirectoryReply {
        let list: [DirectoryReply.Item] = [
            .init(id: a.id, name: name, kind: "codex", mode: "connector", paired: true, status: "online"),
            .init(id: b.id, name: "评测助手", kind: "pi", mode: "connector", paired: true, status: "offline"),
            .init(id: fresh, name: "论文复核", kind: "gemini", mode: "connector", paired: false, status: "offline"),
            .init(id: remote, name: "训练日志分析", kind: "codex", mode: "connector", paired: true, status: "online"),
            .init(id: mcp, name: "文献检索", kind: "custom", mode: "mcp", paired: false, status: "offline")
        ]
        return DirectoryReply(sources: [.init(origin: local, local_id: a.id, legacy: true, agents: list),
                                        .init(origin: web, local_id: b.id, legacy: false, agents: list)],
                              revoked: [], unavailable: 0)
    }
    old.apply(.success(Snapshot(host: .mini, pid: 123, linked: true, activity: .init(active: 1, pending: 0))))
    old.applyDirectory(roster("旧名称"), home: directory.path)
    try expect(old.directory.launcherModelURL?.absoluteString == target)
    try expect(!old.canRemove(.launcher) && old.legacyName == "旧名称")
    old.apply(.success(Snapshot(host: .mini, pid: 123, linked: true, activity: .init(active: 0, pending: 0))))
    old.applyDirectory(roster("DUAL · Mac mini · Codex"), home: directory.path)
    try expect(old.legacyName == "DUAL · Mac mini · Codex" && old.available.count == 4)
    try expect(old.directory.cache.names.count == 2 && old.canRemove(.launcher))
    try capture(old, "synced")
    old.browsing = true
    try capture(old, "directory")
    for item in old.available {
        old.choose(item)
        switch item.uuid {
        case remote, mcp: try expect(old.editor == nil)
        default:
            try expect(try old.editor?.profile().origin == web)
            try expect(try old.editor?.profile().id == item.uuid)
            old.editor = nil
        }
    }
    old.browsing = false
    old.apply(.success(Snapshot(host: .mini)))
    try expect(old.directory.launcherModelURL?.absoluteString == target)
    old.confirmation = .launcher
    try capture(old, "remove")
    old.confirmRemoval(.launcher)
    try expect(!old.hasLauncher && old.count == 0)
    let restored = MenuState(store: store, paths: paths, launcher: .mini)
    restored.applyDirectory(.init(sources: [], revoked: [], unavailable: 1), home: directory.path)
    try expect(restored.count == 0 && restored.available.first?.access == .launcher)
    restored.choose(restored.available[0])
    try expect(restored.count == 1 && !restored.running && restored.legacyName == old.legacyName)
    let air = MenuState(store: store, paths: paths, launcher: .air)
    air.apply(.success(Snapshot(host: .air)))
    try expect(!air.running && air.directory.launcherModelURL?.absoluteString == target)
    restored.applyDirectory(.init(sources: [], revoked: [.init(origin: local, local_id: a.id, legacy: true)],
                                  unavailable: 0), home: directory.path)
    try expect(restored.directory.legacyName == nil && restored.available.isEmpty && restored.directory.launcherModelURL == nil)
    let broken = MenuState(store: store, paths: RuntimePaths(connector: nil), launcher: .missing)
    broken.syncNames(force: true)
    try waitFor { !broken.discovering }
    try expect(broken.directory.setupIssue == SetupError.bundle.localizedDescription)
    broken.applyDirectory(roster("已恢复"), home: directory.path)
    try expect(broken.directory.setupIssue == nil)
    try store.save((0..<10).map { try AgentProfile(command: command(), name: "工作助手 \($0)") })
    try capture(MenuState(store: store, paths: paths, launcher: .missing), "long-list")
    try Data("not a profile".utf8).write(to: store.path)
    let invalid = MenuState(store: store, paths: paths, launcher: .missing)
    try expect(invalid.storageError != nil && invalid.count == 0)
}

@main
struct ManagedTests {
    @MainActor static func main() {
        do {
            guard CommandLine.arguments.count == 2 else { throw Failure("run test.sh") }
            try run(in: URL(fileURLWithPath: CommandLine.arguments[1]))
            print("Passed: safe profiles, two CLI processes, pairing, busy and upload guards, group controls, model links, legacy effort, edit, removal and restoration.")
        } catch {
            print(error)
            exit(1)
        }
    }
}
