import Foundation

enum SetupError: LocalizedError {
    case command, name, duplicate, storage, missingNode, bundle, path, inUse, model, value, key, mapping
    var errorDescription: String? {
        switch self {
        case .command: return "请粘贴网页中的完整配对命令，地址仅限 HTTPS 或本机 localhost。"
        case .name: return "离线备用名最多 60 字。"
        case .duplicate: return "这个 Agent 已在本机列表中。"
        case .storage: return "无法读写本机列表，请检查菜单栏配置文件。"
        case .missingNode: return "需要 Node.js 24 或更高版本，请安装后重试。"
        case .bundle: return "应用缺少 Connector，请重新安装。"
        case .path: return "请填写本机绝对路径，检查 CLI 或目录映射文件是否存在。"
        case .mapping: return "请检查目录映射 JSON，并使用未占用的目录键。请勿用新目录替换已有授权。"
        case .inUse: return "此 Agent 已有运行实例，请先从原入口停止。"
        case .model: return "请检查模型名称，最长 128 字符，只能用字母、数字和 ._/:+-。"
        case .key: return "凭据文件须属于本人，权限为 600 或 400，仅一行 KEY=value。"
        case .value: return "请检查并发数与推理强度。"
        }
    }
}

struct AgentProfile: Codable, Equatable, Identifiable {
    let id: UUID
    let origin: String
    let name: String
    let slots: Int
    let model: String
    let effort: String
    let binary: String
    let directories: String
    let keyFile: String?

    // Only saved profiles from older builds use a local effort flag. New choices
    // are made on the web from the model catalog reported by this connection.
    private static let legacyEfforts = ["", "low", "medium", "high"]

    init(command: String, name: String, slots: Int = 1, model: String = "", effort: String = "",
         binary: String = "", directories: String = "", keyFile: String? = nil) throws {
        let words = command.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard words.count == 7, words.prefix(4) == ["node", "connector.mjs", "link", "--url"],
              words[5] == "--agent", let id = UUID(uuidString: words[6]) else { throw SetupError.command }
        self.id = id
        self.keyFile = keyFile
        origin = words[4]
        self.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.model = model.trimmingCharacters(in: .whitespacesAndNewlines)
        self.slots = slots
        self.effort = effort
        self.binary = binary.trimmingCharacters(in: .whitespacesAndNewlines)
        self.directories = directories.trimmingCharacters(in: .whitespacesAndNewlines)
        try validate()
    }

    static func acceptsOrigin(_ origin: String) -> Bool {
        guard origin.count <= 512,
              origin.range(of: #"\Ahttps?://(?:[a-zA-Z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::[0-9]{1,5})?\z"#,
                           options: .regularExpression) != nil,
              let url = URLComponents(string: origin), let host = url.host, !host.isEmpty,
              url.url?.absoluteString == origin, (1...65535).contains(url.port ?? 443),
              url.scheme == "https" || host == "localhost"
        else { return false }
        return true
    }

    func validate() throws {
        guard name.count <= 60, name.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw SetupError.name
        }
        guard Self.acceptsOrigin(origin) else { throw SetupError.command }
        if let keyFile, !keyFile.hasPrefix("/") || keyFile.rangeOfCharacter(from: .controlCharacters) != nil { throw SetupError.key }
        guard (1...8).contains(slots), Self.legacyEfforts.contains(effort) else { throw SetupError.value }
        guard model.isEmpty || model.range(of: #"\A[A-Za-z0-9][A-Za-z0-9._/:+-]{0,127}\z"#,
                                            options: .regularExpression) != nil else { throw SetupError.model }
        for path in [binary, directories] where !path.isEmpty {
            guard path.hasPrefix("/") || path.hasPrefix("~/"),
                  path.rangeOfCharacter(from: .controlCharacters) == nil else { throw SetupError.path }
        }
    }

    var uuid: String { id.uuidString.lowercased() }
    var modelURL: URL? { WebAgent.modelURL(origin, id) }
    var command: String { "node connector.mjs link --url \(origin) --agent \(uuid)" }
    var confirmationPrefix: String { origin + "/#/connect/" + uuid + "/" }
    var arguments: [String] {
        var args = ["link", "--url", origin, "--agent", uuid, "--control-stdin", "--slots", String(slots)]
        if !model.isEmpty { args += ["--model", model] }
        if !effort.isEmpty { args += ["--effort", effort] }
        if !binary.isEmpty { args += ["--bin", (binary as NSString).expandingTildeInPath] }
        if !directories.isEmpty { args += ["--dirs", (directories as NSString).expandingTildeInPath] }
        return args
    }

    func checkFiles() throws {
        for path in [binary, directories] where !path.isEmpty {
            let expanded = (path as NSString).expandingTildeInPath
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir), !isDir.boolValue,
                  FileManager.default.isReadableFile(atPath: expanded)
            else { throw SetupError.path }
        }
    }
}

// The menu stores only a non-secret display profile. The Connector owns device
// credentials and inbox.sqlite under ~/.agent-linker/devices/<agent-id>/.
struct ProfileStore {
    let directory: URL
    init(directory: URL = HostProfile.support.appendingPathComponent("Menu")) {
        self.directory = directory
    }
    var path: URL { directory.appendingPathComponent("agents.json") }

    private func check(_ profiles: [AgentProfile]) throws {
        guard Set(profiles.map(\.id)).count == profiles.count else { throw SetupError.duplicate }
        for item in profiles { try item.validate() }
    }
    func read() throws -> [AgentProfile] {
        guard FileManager.default.fileExists(atPath: path.path) else { return [] }
        let profiles = try JSONDecoder().decode([AgentProfile].self, from: Data(contentsOf: path))
        try check(profiles)
        return profiles
    }
    func save(_ profiles: [AgentProfile]) throws {
        try check(profiles)
        try saveFile(profiles, to: path)
    }
    // Always create a private copy. A manually supplied mapping may also be
    // in use by another profile or a terminal Connector.
    func addFolders(_ folders: [String: String], to original: String) throws -> URL {
        var mappings = [String: String]()
        if !original.isEmpty {
            let source = URL(fileURLWithPath: (original as NSString).expandingTildeInPath)
            guard let values = try? JSONDecoder().decode([String: String].self, from: Data(contentsOf: source))
            else { throw SetupError.mapping }
            mappings = values
        }
        for (key, folder) in folders {
            guard mappings[key] == nil || mappings[key] == folder else { throw SetupError.mapping }
            mappings[key] = folder
        }
        guard mappings.allSatisfy({ key, value in
            !value.isEmpty && key.range(of: #"\A[\p{L}\p{N}_-]{1,64}\z"#, options: .regularExpression) != nil
        }) else { throw SetupError.mapping }
        let copy = directory.appendingPathComponent("dirs-\(UUID().uuidString).json")
        try saveFile(mappings, to: copy)
        return copy
    }
    private var cacheFile: URL { directory.appendingPathComponent("names.json") }
    func readNames() -> NameCache {
        (try? JSONDecoder().decode(NameCache.self, from: Data(contentsOf: cacheFile))) ?? NameCache()
    }
    func saveNames(_ names: NameCache) throws { try saveFile(names, to: cacheFile) }
    private func saveFile<T: Encodable>(_ value: T, to path: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true,
                               attributes: [.posixPermissions: 0o700])
        let attributes = try fm.attributesOfItem(atPath: directory.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory,
              (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else { throw SetupError.storage }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try JSONEncoder().encode(value).write(to: path, options: .atomic)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path.path)
    }
}

struct LocalAttempt: Decodable, Equatable, Identifiable {
    let attempt_id: UUID
    let generation: Int
    let idle_seconds: Int
    let stopping: Bool
    let stalled: Bool
    var id: UUID { attempt_id }
    var label: String {
        let suffix = stopping ? "正在停工" : (stalled ? "请核查 · " : "") + "\(idle_seconds) 秒无输出"
        return "\(attempt_id.uuidString.prefix(8)) · \(suffix)"
    }
}

struct ControlStatus: Decodable, Equatable {
    let online: Bool
    let active: Int
    let pending: Int
    var kind: String? = nil
    var accepting: Bool?
    var invalid: Bool?
    var replaced: Bool?
    var verify: Int?
    var received: Int?
    var owner_reports: Int?
    var reason: String?
    var attempts: [LocalAttempt]?
    var clientLabel: String? {
        guard let kind else { return nil }
        return ["codex": "Codex", "claude": "Claude", "pi": "Pi", "gemini": "Gemini",
                "opencode": "OpenCode", "antigravity": "Antigravity"][kind]
    }
    var busy: Bool { active > (received ?? 0) || pending > 0 }
}

enum ControlEvent: Equatable {
    case pairing(URL, String), status(ControlStatus), busy, ended(String?)

    static func parse(_ line: String, for profile: AgentProfile) -> Self? {
        if line == "LINKER_BUSY" { return .busy }
        let prefix = "LINKER_STATUS "
        if line.hasPrefix(prefix),
           let status = try? JSONDecoder().decode(ControlStatus.self, from: Data(line.dropFirst(prefix.count).utf8)),
           status.active >= 0, status.pending >= 0 { return .status(status) }
        if line.hasPrefix(profile.confirmationPrefix) {
            let hash = line.dropFirst(profile.confirmationPrefix.count)
            if hash.count == 64, hash.allSatisfy({ $0.isHexDigit && !$0.isUppercase }),
               let url = URL(string: line) { return .pairing(url, hash.prefix(8).uppercased()) }
        }
        return nil
    }
}
