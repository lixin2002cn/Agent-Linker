import AppKit
import SwiftUI

@MainActor
final class MenuState: ObservableObject {
    @Published private(set) var snapshot: Snapshot?
    @Published private(set) var action: ConnectorCommand?
    @Published private(set) var refreshing = false
    @Published private(set) var error: String?
    private var probeError = false
    var didChange: (() -> Void)?
    var dismiss: (() -> Void)?
    private let queue = DispatchQueue(label: "cn.agentlinker.menubar.connector", qos: .utility)

    var ready: Bool { snapshot != nil && !probeError }
    var canSwitch: Bool {
        guard ready, let state = snapshot, state.host != .missing else { return false }
        return action == nil && state.stopBlock == nil
    }
    var running: Bool { snapshot?.running == true }
    var toggleOn: Bool { action == .start || (action != .stop && running) }
    var stateText: String {
        if let action { return action.progress }
        if probeError { return "状态未知" }
        guard let state = snapshot else { return "正在检测…" }
        if state.host == .missing { return "尚未接入" }
        if !state.running { return "已停止" }
        if !state.linked { return "正在连接…" }
        if let activity = state.activity {
            if activity.active > 0 { return "执行中 · \(activity.active) 个任务" }
            if activity.pending > 0 { return "正在回传结果" }
            return "已连接 · 空闲"
        }
        return "正在确认任务…"
    }

    @Published private(set) var directory = AgentDirectory()
    @Published private(set) var discovering = false
    @Published var browsing = false { didSet { didChange?() } }
    enum Removal: Equatable { case launcher, managed(UUID) }
    @Published var confirmation: Removal? { didSet { didChange?() } }
    @Published private(set) var removing: Removal?
    private var nextSync = Date.distantPast
    var legacyName: String { directory.legacyName ?? (discovering ? "正在同步名称…" : "本机 Agent") }
    var webAgents: [WebAgent] {
        var choices = directory.items
        if !hasLauncher, let fallback = directory.offlineLauncher,
           !choices.contains(where: { $0.id == fallback.id }) { choices.insert(fallback, at: 0) }
        return choices
    }
    var available: [WebAgent] {
        let saved = Set(agents.map { WebAgent.key($0.profile.origin, $0.id) })
        return webAgents.filter { !saved.contains($0.id) && !($0.access == .launcher && hasLauncher) }
    }

    func browse() {
        browsing = true
        syncNames(force: true)
    }

    func syncNames(force: Bool = false) {
        guard !discovering, force || Date() >= nextSync else { return }
        nextSync = Date().addingTimeInterval(18)
        discovering = true
        let home = snapshot?.deviceHome ?? directory.cache.legacyHome
        let runtime = paths
        DispatchQueue.global(qos: .utility).async {
            let result = Result { try runtime.directory(legacyHome: home) }
            DispatchQueue.main.async {
                self.discovering = false
                switch result {
                case .success(let reply):
                    self.applyDirectory(reply, home: home)
                case .failure(let failure):
                    self.directory.unavailable = true
                    self.directory.items = []
                    self.directory.setupIssue = (failure as? SetupError)?.localizedDescription
                }
                self.didChange?()
            }
        }
    }

    func applyDirectory(_ reply: DirectoryReply, home: String?) {
        var updated = directory
        updated.merge(reply, legacyHome: home)
        if updated.cache != directory.cache {
            do { try store.saveNames(updated.cache) }
            catch { self.error = SetupError.storage.localizedDescription }
        }
        directory = updated
        didChange?()
    }

    func choose(_ agent: WebAgent) {
        guard available.contains(agent), agent.selectable else { return }
        if agent.access == .launcher {
            setHidden(false)
            browsing = false
            return
        }
        let draft = AgentDraft()
        draft.fromDirectory = true
        draft.command = agent.pairingCommand
        editor = draft
    }

    func title(_ target: Removal) -> String {
        if case .managed(let id) = target, let row = agents.first(where: { $0.id == id }) {
            return directory.name(row.profile)
        }
        return legacyName
    }

    private func setHidden(_ hidden: Bool) {
        var cache = directory.cache
        guard let key = cache.legacyKey else { error = "请先同步网页名称。"; return }
        cache.hiddenKey = hidden ? key : nil
        do { try store.saveNames(cache); directory.cache = cache }
        catch { self.error = SetupError.storage.localizedDescription }
        didChange?()
    }

    func canRemove(_ target: Removal) -> Bool {
        guard !quitting, removing == nil else { return false }
        switch target {
        case .launcher: return hasLauncher && canSwitch && directory.cache.legacyKey != nil
        case .managed(let id):
            guard let row = agents.first(where: { $0.id == id }) else { return false }
            return row.canStop && storageError == nil
        }
    }

    func confirmRemoval(_ target: Removal) {
        guard confirmation == target, canRemove(target) else { return }
        confirmation = nil
        switch target {
        case .launcher:
            if running { removing = target; run(.stop) }
            else { setHidden(true) }
        case .managed(let id):
            if agents.contains(where: { $0.id == id && $0.running }) {
                removing = target
                stop(id)
            } else { remove(id) }
        }
    }

    func refresh(manual: Bool = false) {
        guard !refreshing, action == nil else { return }
        refreshing = true
        if manual { error = nil }
        queue.async {
            let state = Result { try Snapshot.inspect() }
            DispatchQueue.main.async {
                self.refreshing = false
                self.apply(state)
                self.syncNames(force: manual)
            }
        }
    }

    func apply(_ state: Result<Snapshot, Error>) {
        switch state {
        case .success(let value):
            if probeError || value != snapshot { error = nil }
            snapshot = value
            probeError = false
        case .failure:
            probeError = true
            error = MenuFailure.check.localizedDescription
        }
        didChange?()
    }

    func run(_ operation: ConnectorCommand, modelURL: URL? = nil) {
        guard action == nil else { return }
        if operation == .start || operation == .stop {
            guard canSwitch, (operation == .start) != running else { return }
        }
        action = operation
        error = nil
        didChange?()
        queue.async {
            let result = Result { try ConnectorService.perform(operation, modelURL: modelURL) }
            let state = Result { try Snapshot.inspect() }
            DispatchQueue.main.async {
                self.action = nil
                self.apply(state)
                if self.removing == .launcher && operation == .stop {
                    self.removing = nil
                    if case .success = result, case .success(let latest) = state, !latest.running {
                        self.setHidden(true)
                    }
                }
                if operation == .start || operation == .stop { self.syncNames(force: true) }
                switch result {
                case .success(let url):
                    if let url, !NSWorkspace.shared.open(url) {
                        self.error = MenuFailure.workspace.localizedDescription
                    } else if operation == .workspace || operation == .manage {
                        self.dismiss?()
                    }
                case .failure(let failure):
                    self.error = failure.localizedDescription
                }
                self.didChange?()
            }
        }
    }


    @Published private(set) var agents: [AgentRow] = []
    @Published private(set) var storageError: String?
    @Published private(set) var quitting = false
    @Published var editor: AgentDraft? { didSet { didChange?() } }
    private let launcher: HostProfile
    private let store: ProfileStore
    private let paths: RuntimePaths

    init(store: ProfileStore = ProfileStore(), paths: RuntimePaths = RuntimePaths(), launcher: HostProfile = HostProfile.detect()) {
        self.launcher = launcher
        self.store = store
        self.paths = paths
        directory.cache = store.readNames()
        do { agents = try store.read().map { AgentRow(profile: $0) } }
        catch { storageError = SetupError.storage.localizedDescription }
    }

    var hasLauncher: Bool { (snapshot?.host ?? launcher) != .missing && (!directory.hidden || running) }
    var count: Int { agents.count + (hasLauncher ? 1 : 0) }
    var online: Int { agents.filter(\.online).count + (ready && snapshot?.linked == true ? 1 : 0) }
    var anyRunning: Bool { toggleOn || agents.contains(where: \.running) }
    var anyBusy: Bool { agents.contains(where: { $0.status?.busy == true || $0.stopping }) }
    var canSwitchAll: Bool { !quitting && !anyBusy && count > 0 && (!hasLauncher || canSwitch) }
    var summary: String { count == 0 ? "尚未添加 Agent" : "\(online) / \(count) 在线" }
    var origins: [String] {
        var values = launcher != .missing ? ["http://localhost:3000"] : []
        for row in agents where !values.contains(row.profile.origin) { values.append(row.profile.origin) }
        return values
    }

    func open(_ operation: ConnectorCommand, origin: String? = nil) {
        let base = origin ?? origins.first ?? "http://localhost:3000"
        if launcher != .missing && base == "http://localhost:3000" { run(operation); return }
        guard let url = URL(string: base + (operation == .manage ? "/#/agents" : "/")) else { return }
        open(url)
    }

    func openModelSettings(_ url: URL) {
        if launcher != .missing && url.absoluteString.hasPrefix(ConnectorService.origin + "#/agents/") {
            // Restore the launcher's web tunnel if needed, never start the Agent.
            run(.manage, modelURL: url)
        } else {
            open(url)
        }
    }

    func open(_ url: URL) {
        if NSWorkspace.shared.open(url) { dismiss?() }
        else { error = MenuFailure.workspace.localizedDescription; didChange?() }
    }

    func save(_ draft: AgentDraft, startAfter: Bool) {
        guard !quitting, storageError == nil else { return }
        var pending: URL?
        do {
            var profile = try draft.profile()
            if WebAgent.key(profile.origin, profile.id) == directory.cache.legacyKey {
                throw SetupError.duplicate
            }
            if !draft.folders.isEmpty {
                pending = try store.addFolders(draft.folders, to: profile.directories)
                profile = try draft.profile(mapping: pending?.path)
            }
            var next = agents
            if let id = draft.editing {
                guard let index = next.firstIndex(where: { $0.id == id }),
                      next[index].profile.origin == profile.origin, id == profile.id,
                      !next[index].running else { throw SetupError.inUse }
                next[index] = AgentRow(profile: profile)
            } else {
                next.insert(AgentRow(profile: profile), at: 0)
            }
            try store.save(next.map(\.profile))
            agents = next
            editor = nil
            browsing = false
            if startAfter { start(profile.id) }
        } catch {
            if let pending { try? FileManager.default.removeItem(at: pending) }
            draft.error = (error as? SetupError ?? .storage).localizedDescription
            didChange?()
        }
    }

    func remove(_ id: UUID) {
        guard !quitting, let index = agents.firstIndex(where: { $0.id == id }),
              !agents[index].running else { return }
        do {
            var next = agents
            next.remove(at: index)
            try store.save(next.map(\.profile))
            agents = next
            editor = nil
        } catch {
            self.error = SetupError.storage.localizedDescription
            didChange?()
        }
    }

    func start(_ id: UUID) {
        guard !quitting, let index = agents.firstIndex(where: { $0.id == id }),
              !agents[index].running else { return }
        let profile = agents[index].profile
        let runner = ManagedConnector()
        agents[index] = AgentRow(profile: profile, controller: runner)
        didChange?()
        runner.start(profile, paths: paths) { [weak self, weak runner] event in
            guard let self, let runner, let i = self.agents.firstIndex(where: { $0.id == id }),
                  self.agents[i].controller === runner else { return }
            let becameOnline = !self.agents[i].online
            self.agents[i].apply(event)
            if becameOnline && self.agents[i].online { self.syncNames(force: true) }
            if self.removing == .managed(id) {
                switch event {
                case .ended(let failure):
                    self.removing = nil
                    if failure == nil { self.remove(id) }
                case .busy: self.removing = nil
                default: break
                }
            }
            if self.quitting {
                if self.agents[i].status?.busy == true || event == .busy { self.quitting = false }
                if !self.agents.contains(where: \.running) { NSApp.terminate(nil) }
            }
            self.didChange?()
        }
    }

    func stop(_ id: UUID) {
        guard let i = agents.firstIndex(where: { $0.id == id }),
              let runner = agents[i].controller, agents[i].canStop else { return }
        agents[i].stopping = true
        runner.stop()
        didChange?()
    }

    func switchAll(_ on: Bool) {
        guard canSwitchAll else { return }
        if hasLauncher && running != on { run(on ? .start : .stop) }
        for id in agents.map(\.id) {
            if on { start(id) } else { stop(id) }
        }
    }

    // A pre-existing launcher can run independently of this menu. New instances
    // belong to this app; wait for each CLI to accept the graceful stop request.
    func requestQuit() -> Bool {
        guard action == nil, !anyBusy, removing == nil else { return false }
        guard agents.contains(where: \.running) else { return true }
        quitting = true
        for id in agents.map(\.id) { stop(id) }
        return false
    }
}

struct AgentRow: Identifiable {
    let profile: AgentProfile
    var id: UUID { profile.id }
    var controller: ManagedConnector?
    var status: ControlStatus?
    var pairing: (url: URL, code: String)?
    var stopping = false
    var error: String?
    var online: Bool { running && status?.online == true }
    var running: Bool { controller != nil }
    var canStop: Bool { !stopping && status?.busy != true }

    var label: String {
        if stopping { return "正在停止…" }
        if let error { return error }
        if let pairing { return "核对指纹  " + pairing.code }
        guard running else { return "已停止" }
        guard let status else { return "正在启动…" }
        if status.invalid == true { return "配对失效 · 停止后重新启动配对" }
        if status.replaced == true { return "其他入口已连接 · 请先核对" }
        if (status.verify ?? 0) > 0 { return "待核实停工 · 请运行 status" }
        if (status.owner_reports ?? 0) > 0 { return "有未送达结果 · 请运行 status" }
        if status.attempts?.contains(where: { $0.stopping }) == true { return "正在核实停工…" }
        if status.attempts?.contains(where: { $0.stalled }) == true { return "超过 5 分钟无输出 · 请核查任务" }
        if status.reason == "cli_failed" { return "客户端执行失败 · 检查设置后重试" }
        if status.online && status.accepting == false { return "在线 · 暂停接单" }
        if (status.received ?? 0) > 0 && !status.busy { return "已收件 · 等待开工确认" }
        if status.active > 0 { return "\(status.active) 个任务执行中" }
        if status.pending > 0 { return "正在回传 \(status.pending) 项结果" }
        return status.online ? (status.accepting == true ? "在线 · 可接单" : "已连接 · 等待状态") : "正在连接…"
    }

    mutating func apply(_ event: ControlEvent) {
        switch event {
        case .pairing(let url, let code): pairing = (url, code)
        case .status(let next):
            status = next
            if next.online { pairing = nil }
            error = nil
        case .busy:
            stopping = false
            error = "有任务或待回传结果，请稍后停止。"
        case .ended(let failure):
            self = AgentRow(profile: profile, error: failure)
        }
    }
}

@MainActor
final class AgentDraft: ObservableObject {
    let editing: UUID?
    private let originalModel: String?
    var fromDirectory = false
    @Published var name: String
    @Published var command: String
    @Published var keyFile: String?
    @Published var binary: String
    @Published var directories: String
    @Published var folders: [String: String] = [:]
    @Published var folderKey = ""
    @Published var model: String
    @Published var effort: String
    @Published var slots: Int
    @Published var expanded = false
    @Published var error: String?

    init(_ profile: AgentProfile? = nil) {
        editing = profile?.id
        originalModel = profile?.model
        name = profile?.name ?? ""
        command = profile?.command ?? ""
        keyFile = profile?.keyFile
        binary = profile?.binary ?? ""
        directories = profile?.directories ?? ""
        model = profile?.model ?? ""
        effort = profile?.effort ?? ""
        slots = profile?.slots ?? 1
        expanded = editing != nil
    }

    var modelChanged: Bool {
        guard let originalModel else { return false }
        return originalModel != model.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func profile(mapping: String? = nil) throws -> AgentProfile {
        try AgentProfile(command: command, name: name, slots: slots, model: model,
                         effort: modelChanged ? "" : effort, binary: binary, directories: mapping ?? directories, keyFile: keyFile)
    }
}
