import Foundation

// Only the bundled CLI handles device credentials. Discovery does not open a
// WebSocket or change the Agent's online state.
struct DirectoryReply: Decodable {
    struct Item: Decodable {
        let id: UUID
        let name: String
        let kind: String
        let mode: String
        let paired: Bool
        let status: String
    }
    struct Source: Decodable {
        let origin: String
        let local_id: UUID
        let legacy: Bool
        let agents: [Item]
    }
    struct Revoked: Decodable {
        let origin: String
        let local_id: UUID
        let legacy: Bool
    }
    let sources: [Source]
    let revoked: [Revoked]
    let unavailable: Int
}

struct WebAgent: Identifiable, Equatable {
    enum Access { case add, reconnect, launcher, elsewhere, mcp, revoked }
    let origin: String
    let uuid: UUID
    let name: String
    let kind: String
    let access: Access
    let online: Bool
    var id: String { Self.key(origin, uuid) }
    var pairingCommand: String { "node connector.mjs link --url \(origin) --agent \(uuid.uuidString.lowercased())" }
    static func key(_ origin: String, _ uuid: UUID) -> String {
        serviceOrigin(origin) + "/" + uuid.uuidString.lowercased()
    }
    static func modelURL(_ origin: String, _ uuid: UUID) -> URL? {
        guard AgentProfile.acceptsOrigin(origin) else { return nil }
        return URL(string: origin + "/#/agents/" + uuid.uuidString.lowercased() + "/model")
    }
    static func serviceOrigin(_ value: String) -> String {
        guard var url = URLComponents(string: value), url.scheme == "http",
              let host = url.host, ["127.0.0.1", "[::1]", "::1"].contains(host) else { return value }
        url.host = "localhost"
        return url.string ?? value
    }
    static func normalize(_ raw: String) -> String {
        raw.components(separatedBy: .controlCharacters).joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    var action: String {
        switch access {
        case .add: return "添加"
        case .reconnect, .launcher: return "恢复"
        case .mcp: return "仅 MCP"
        case .revoked: return "重新配对"
        case .elsewhere: return online ? "其他设备在线" : "已配对其他设备"
        }
    }
    var selectable: Bool { access == .add || access == .reconnect || access == .launcher || access == .revoked }
}

// Keep names only for this Mac's own connections. The rest of the account
// directory exists in memory while at least one local binding can read it.
struct NameCache: Codable, Equatable {
    var names = [String: String]()
    var legacyHome: String?
    var legacyKey: String?
    var hiddenKey: String?
}

struct AgentDirectory {
    var cache = NameCache()
    var items = [WebAgent]()
    var unavailable = false
    var setupIssue: String?

    var legacyName: String? { cache.legacyKey.flatMap { cache.names[$0] } }
    var hidden: Bool { cache.legacyKey != nil && cache.hiddenKey == cache.legacyKey }
    // Cache entries survive sign-out and may be edited outside the app. Validate
    // them just like a pairing command before opening a link or restoring a row.
    private var launcherIdentity: (origin: String, id: UUID)? {
        guard let key = cache.legacyKey, let slash = key.lastIndex(of: "/"),
              let id = UUID(uuidString: String(key[key.index(after: slash)...])) else { return nil }
        let origin = String(key[..<slash])
        guard AgentProfile.acceptsOrigin(origin) else { return nil }
        return (origin, id)
    }
    var launcherModelURL: URL? {
        launcherIdentity.flatMap { WebAgent.modelURL($0.origin, $0.id) }
    }
    // On a Mac where the launcher also provides the SSH tunnel, removing it
    // can disconnect the directory lookup itself. Keep a local way back.
    var offlineLauncher: WebAgent? {
        guard hidden, let launcher = launcherIdentity, let name = legacyName else { return nil }
        return WebAgent(origin: launcher.origin, uuid: launcher.id, name: name,
                        kind: "本机", access: .launcher, online: false)
    }
    func name(_ profile: AgentProfile) -> String {
        cache.names[WebAgent.key(profile.origin, profile.id)] ??
          (profile.name.isEmpty ? "Agent · " + String(profile.uuid.prefix(8)) : profile.name)
    }

    mutating func merge(_ reply: DirectoryReply, legacyHome: String?) {
        setupIssue = nil
        unavailable = reply.unavailable > 0
        var revoked = Set<String>()
        for stale in reply.revoked {
            let key = WebAgent.key(stale.origin, stale.local_id)
            revoked.insert(key)
            cache.names.removeValue(forKey: key)
            if stale.legacy && cache.legacyKey == key {
                cache.legacyKey = nil
                cache.hiddenKey = nil
            }
        }
        var local = Set<String>()
        var legacy: String?
        for group in reply.sources {
            let key = WebAgent.key(group.origin, group.local_id)
            local.insert(key)
            if group.legacy {
                legacy = key
                cache.legacyHome = legacyHome
                cache.legacyKey = key
                if cache.hiddenKey != key { cache.hiddenKey = nil }
            }
        }
        if !unavailable { cache.names = cache.names.filter { local.contains($0.key) } }
        var discovered = [String: WebAgent]()
        for group in reply.sources {
            for agent in group.agents {
                let key = WebAgent.key(group.origin, agent.id)
                let name = WebAgent.normalize(agent.name)
                if name.isEmpty { continue }
                let access: WebAgent.Access
                if agent.mode != "connector" { access = .mcp }
                else if key == legacy { access = .launcher }
                else if local.contains(key) { access = .reconnect }
                else if agent.paired { access = .elsewhere }
                else if revoked.contains(key) { access = .revoked }
                else { access = .add }
                if local.contains(key) { cache.names[key] = name }
                discovered[key] = WebAgent(origin: WebAgent.serviceOrigin(group.origin), uuid: agent.id,
                    name: name, kind: agent.kind, access: access, online: agent.status == "online")
            }
        }
        items = discovered.values.sorted {
            let comparison = $0.name.localizedStandardCompare($1.name)
            return comparison == .orderedSame ? $0.id < $1.id : comparison == .orderedAscending
        }
    }
}

extension RuntimePaths {
    func directory(legacyHome: String?) throws -> DirectoryReply {
        guard let connector else { throw SetupError.bundle }
        let (node, environment) = try executable()
        var args = [connector.path, "directory"]
        if let path = legacyHome, path.hasPrefix("/") { args += ["--home", path] }
        let output = try command(node.path, args, timeout: 6, environment: environment)
        guard output.status == 0 else { throw MenuFailure.check }
        return try JSONDecoder().decode(DirectoryReply.self, from: Data(output.text.utf8))
    }
}
