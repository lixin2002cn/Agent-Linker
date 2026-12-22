import Foundation

struct RuntimePaths {
    var connector = Bundle.main.url(forResource: "connector", withExtension: "mjs")
    var environment = ProcessInfo.processInfo.environment

    // Finder apps do not inherit PATH from .zshrc. No shell startup files run here.
    func executable() throws -> (URL, [String: String]) {
        var env = environment
        let home = env["HOME"] ?? NSHomeDirectory()
        let versions = home + "/.nvm/versions/node"
        let paths = (try? FileManager.default.contentsOfDirectory(atPath: versions)) ?? []
        var dirs = (env["PATH"] ?? "").split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
        dirs += ["/opt/homebrew/bin", "/usr/local/bin", home + "/.local/bin", home + "/.volta/bin",
                 home + "/.npm-global/bin", home + "/.bun/bin"]
        dirs += paths.sorted { $0.compare($1, options: .numeric) == .orderedDescending }.map { versions + "/" + $0 + "/bin" }
        var seen = Set<String>()
        for dir in dirs where seen.insert(dir).inserted {
            let executable = dir + "/node"
            guard FileManager.default.isExecutableFile(atPath: executable),
                  let version = try? command(executable, ["--version"]), version.status == 0,
                  version.text.hasPrefix("v"),
                  let major = Int(version.text.dropFirst().prefix(while: \.isNumber)), major >= 24 else { continue }
            env["PATH"] = ([dir] + dirs.filter { $0 != dir }).joined(separator: ":")
            return (URL(fileURLWithPath: executable), env)
        }
        throw SetupError.missingNode
    }

    func ensureIdle(_ profile: AgentProfile) throws {
        let home = environment["AGENT_LINKER_HOME"].flatMap { $0.isEmpty ? nil : $0 }
            ?? ((environment["HOME"] ?? NSHomeDirectory()) + "/.agent-linker")
        let inbox = home + "/devices/" + profile.uuid + "/inbox.sqlite"
        if FileManager.default.fileExists(atPath: inbox) {
            let result = try command("/usr/sbin/lsof", ["-nP", "-t", inbox])
            guard result.status == 1 && result.text.isEmpty else { throw SetupError.inUse }
        }
    }
}

final class ManagedConnector {
    private let task = Process()
    private let input = Pipe()
    private let queue = DispatchQueue(label: "cn.agentlinker.menubar.start", qos: .utility)

    func start(_ profile: AgentProfile, paths: RuntimePaths,
               receive: @escaping @MainActor (ControlEvent) -> Void) {
        let emit: (ControlEvent) -> Void = { event in DispatchQueue.main.async { receive(event) } }
        queue.async { [self] in
            do {
                try profile.validate()
                try profile.checkFiles()
                guard let script = paths.connector, FileManager.default.isReadableFile(atPath: script.path)
                else { throw SetupError.bundle }
                let (node, env) = try paths.executable()
                try paths.ensureIdle(profile)
                task.executableURL = node
                task.currentDirectoryURL = script.deletingLastPathComponent()
                task.arguments = [script.path] + profile.arguments
                if let file = profile.keyFile {
                    task.environment = try CredentialSource.environment(for: file, inheriting: env)
                } else {
                    task.environment = env
                }
                let stdout = Pipe(), stderr = Pipe()
                _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
                task.standardInput = input
                task.standardOutput = stdout
                task.standardError = stderr
                // Register before launch. A quick exit can already have been
                // delivered when another worker reaches stdout EOF. Calling
                // waitUntilExit() on that worker can then stall indefinitely.
                let finished = DispatchGroup()
                finished.enter()
                task.terminationHandler = { _ in finished.leave() }
                do { try task.run() }
                catch {
                    task.terminationHandler = nil
                    finished.leave()
                    throw error
                }
                // Drain both pipes. Only parse stdout frames; map stderr to static
                // hints without storing or displaying arbitrary raw CLI output.
                let readers = DispatchQueue.global(qos: .utility)
                let hints = ErrorHint()
                readers.async(group: finished) {
                    Self.lines(stderr.fileHandleForReading) { hints.add($0) }
                }
                readers.async(group: finished) {
                    Self.lines(stdout.fileHandleForReading) { line in
                        if let event = ControlEvent.parse(line, for: profile) { emit(event) }
                    }
                }
                // Last status first, then exactly one terminal event, only
                // after a real exit and both EOFs, in either arrival order.
                finished.notify(queue: queue) { [self] in
                    emit(.ended(task.terminationStatus == 0 ? nil : (hints.message ?? "连接失败，请检查服务地址、登录和 CLI 版本。")))
                }
            } catch let error as SetupError { emit(.ended(error.localizedDescription)) }
              catch { emit(.ended("无法启动 Connector，请检查 Node.js。")) }
        }
    }

    private static func lines(_ pipe: FileHandle, consume: (String) -> Void) {
        var partial = Data()
        while true {
            let chunk = pipe.availableData
            if chunk.isEmpty { break }
            partial.append(chunk)
            while let end = partial.firstIndex(of: 10) {
                consume(String(decoding: partial[..<end], as: UTF8.self))
                partial.removeSubrange(...end)
            }
            if partial.count > 8192 { partial = Data() }
        }
    }

    func stop() {
        write("stop")
    }

    func interrupt(_ attempt: LocalAttempt) {
        guard !attempt.stopping, attempt.generation > 0 else { return }
        write("interrupt \(attempt.id.uuidString.lowercased()) \(attempt.generation)")
    }

    private func write(_ message: String) {
        queue.async { [self] in
            guard task.isRunning else { return }
            // The CLI checks SQLite again at command receipt and can refuse
            // the stop. Never use a stale PID or force-kill a managed instance.
            do { try input.fileHandleForWriting.write(contentsOf: Data((message + "\n").utf8)) }
            catch { try? input.fileHandleForWriting.close() }
        }
    }

    private final class ErrorHint {
        var message: String?
        func add(_ line: String) {
            guard message == nil, line.count < 512 else { return }
            if line.contains("Pi requires one provider") { message = "请在高级设置选择 Pi 凭据文件。" }
            else if line.contains("requires GEMINI_API_KEY") { message = "请在高级设置选择 Gemini 凭据文件。" }
            else if line.contains("OpenCode requires OPENAI_API_KEY") { message = "请在高级设置选择 OpenAI 凭据文件。" }
            else if line.contains("Set --model openai/") { message = "模型请填写 openai/模型名称。" }
            else if line.contains("Connector already running") { message = SetupError.inUse.localizedDescription }
            else if line.contains("OpenCode requires a stable") { message = "请使用兼容的 OpenCode 1.x 客户端。" }
            else if line.contains("another Agent or server") { message = "已有配对属于其他 Agent 或服务器。" }
            else if line.contains("already paired") { message = "此 Agent 已配对或不可用，请在网页核对。" }
            else if line.contains("Pending device recovery") { message = "请先运行 status，核实停工并导出未送达结果。" }
            else if line.contains("Device check unavailable") { message = "服务暂时不可用，配对已保留，请稍后重试。" }
            else if line.contains("ENOENT") { message = "未找到 CLI，请安装后重试或指定路径。" }
            else if line.contains("effort") || line.contains("lacks --thinking") { message = "此客户端不支持所选推理强度，请改为默认。" }
            else if line.contains("expired") { message = "配对已过期，请重新启动。" }
            else if line.contains("read-only policy") { message = "CLI 版本不支持所需的只读策略。" }
            else if line.contains("credentials rejected") { message = "设备凭据失效，请在网页核对。" }
        }
    }
}
