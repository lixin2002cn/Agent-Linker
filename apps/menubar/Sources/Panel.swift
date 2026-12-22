import AppKit
import SwiftUI

private let accent = Color(red: 0.15, green: 0.35, blue: 0.9)
private let green = Color(red: 0.08, green: 0.68, blue: 0.45)

private struct SymbolButton: View {
    let symbol: String
    let label: String
    var prominent = false
    var action: () -> Void
    @RowState private var hover = false
    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .medium))
                .frame(width: 27, height: 27)
                .foregroundStyle(prominent ? Color.white : Color.secondary)
                .background(RoundedRectangle(cornerRadius: 8)
                    .fill(prominent ? accent : Color.primary.opacity(hover ? 0.10 : 0.04)))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(label)
        .accessibilityLabel(label)
        .onHover { hover = $0 }
    }
}

struct PanelView: View {
    @ObservedObject var model: MenuState

    private var deviceName: String {
        let host = model.snapshot?.host ?? .missing
        return host == .missing ? Host.current().localizedName ?? "本机" : host.rawValue
    }
    private var header: some View {
        HStack(spacing: 8) {
            Image(nsImage: NSApp.applicationIconImage)
                .resizable().interpolation(.high).frame(width: 40, height: 40)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text("Agent Linker").font(.system(size: 16, weight: .semibold))
                HStack(spacing: 4) {
                    Text(deviceName).lineLimit(1)
                    Text("·  " + model.summary).fixedSize()
                }.font(.system(size: 12)).foregroundStyle(.secondary)
            }
            Spacer()
            SymbolButton(symbol: "arrow.clockwise", label: "刷新连接状态") {
                model.refresh(manual: true)
            }.disabled(model.refreshing || model.action != nil)
            SymbolButton(symbol: "plus", label: "添加 Agent", prominent: true) {
                model.browse()
            }.disabled(model.storageError != nil || model.quitting)
        }.padding(.leading, 11).padding(.trailing, 16).padding(.vertical, 13)
    }

    private var allControls: some View {
        HStack(spacing: 7) {
            Text("本机 Agent").fontWeight(.semibold)
            Spacer()
            if model.count > 1 {
                if model.anyRunning && model.agents.contains(where: { !$0.running }) ||
                    (model.hasLauncher && !model.running && model.anyRunning) {
                    Button("全部启动") { model.switchAll(true) }
                        .buttonStyle(.plain).foregroundStyle(Color.accentColor)
                        .disabled(!model.canSwitchAll)
                }
                Text(model.anyRunning ? "全部停止" : "全部启动").foregroundStyle(.secondary)
                Toggle("本机全部连接", isOn: Binding(get: { model.anyRunning },
                                               set: { model.switchAll($0) }))
                    .labelsHidden().toggleStyle(ConnectorToggle(accent: accent))
                    .disabled(!model.canSwitchAll)
                    .help("忙碌或状态未知时暂不可操作。")
            }
        }
        .font(.system(size: 12))
        .frame(height: 29)
        .padding(.horizontal, 19)
        .padding(.bottom, 5)
    }

    private var rows: some View {
        VStack(spacing: 0) {
            if model.hasLauncher {
                ServiceRow(name: model.legacyName, subtitle: model.stateText,
                           icon: "desktopcomputer", linked: model.ready && model.snapshot?.linked == true,
                           isOn: model.toggleOn, canToggle: model.canSwitch && !model.quitting,
                           blocked: model.snapshot?.stopBlock != nil,
                           toggle: { model.run($0 ? .start : .stop) },
                           settings: model.directory.launcherModelURL.map { url in { model.openModelSettings(url) } },
                           remove: { model.confirmation = .launcher }, canRemove: model.canRemove(.launcher))
                .help(model.legacyName + " · " + model.stateText)
            }
            ForEach(model.agents) { row in
                if model.hasLauncher || model.agents.first?.id != row.id { Divider().padding(.horizontal, 12) }
                ServiceRow(name: model.directory.name(row.profile), subtitle: row.label, icon: "terminal",
                           linked: row.online, isOn: row.running && !row.stopping,
                           canToggle: (!row.running || row.canStop) && !model.quitting,
                           blocked: row.error != nil || row.status?.busy == true,
                           toggle: { on in
                               if on { model.start(row.id) } else { model.stop(row.id) }
                           }, settings: row.profile.modelURL.map { url in { model.openModelSettings(url) } },
                           remove: { model.confirmation = .managed(row.id) },
                           canRemove: model.canRemove(.managed(row.id)), client: row.status?.clientLabel, edit: {
                               model.editor = AgentDraft(row.profile)
                           }, pairing: row.pairing.map { confirmation in
                               { model.open(confirmation.url) }
                           }, attempts: row.status?.attempts ?? [], interrupt: { attempt in
                               let prompt = NSAlert()
                               prompt.messageText = "停止这个任务？"
                               prompt.informativeText = attempt.label + "\n其余任务和设备连接继续运行。"
                               prompt.addButton(withTitle: "取消")
                               prompt.addButton(withTitle: "停止任务")
                               if prompt.runModal() == .alertSecondButtonReturn { row.controller?.interrupt(attempt) }
                           })
                .help(row.profile.origin + " · " + row.label)
            }
        }
        .padding(.vertical, 2)
    }

    private var connectionList: some View {
        Group {
            if model.count == 0 {
                VStack(spacing: 9) {
                    Image(systemName: "laptopcomputer")
                        .font(.system(size: 22)).foregroundStyle(Color.accentColor)
                    Text("连接这台 Mac").fontWeight(.semibold)
                    Text(model.available.isEmpty ? "从网页同步或粘贴配对命令。" : "从网页名单添加或恢复 Agent。")
                        .font(.system(size: 12)).foregroundStyle(.secondary)
                    Button("添加 Agent") { model.browse() }
                        .buttonStyle(.borderedProminent).disabled(model.storageError != nil)
                }.frame(maxWidth: .infinity).padding(.vertical, 18)
            } else if model.count > 5 {
                ScrollView { rows }.frame(height: 308)
            } else { rows }
        }
        .background(RoundedRectangle(cornerRadius: 13).fill(Color.primary.opacity(0.035)))
        .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Color.primary.opacity(0.075)))
        .padding(.horizontal, 12)
    }

    private var footer: some View {
        VStack(spacing: 1) {
            ActionRow(symbol: "rectangle.grid.2x2", label: "打开工作区", shortcut: "⌘ O") {
                model.open(.workspace)
            }.keyboardShortcut("o")
            ActionRow(symbol: "arrow.triangle.2.circlepath", label: "网页中的 Agent", shortcut: "") {
                model.browse()
            }
            ActionRow(symbol: "slider.horizontal.3", label: "管理 Agent", shortcut: "⌘ ,") {
                model.open(.manage)
            }.keyboardShortcut(",")
            if model.origins.count > 1 {
                Menu("其他服务地址") {
                    ForEach(model.origins.dropFirst().map { $0 }, id: \.self) { origin in
                        Button(origin) { model.open(.manage, origin: origin) }
                    }
                }.menuStyle(.borderlessButton).padding(.horizontal, 14)
            }
        }
        .disabled(model.action != nil || model.quitting)
        .padding(.horizontal, 8).padding(.vertical, 7)
    }

    var body: some View {
        VStack(spacing: 0) {
            if let target = model.confirmation {
                RemoveConnectionView(model: model, target: target)
            } else if let draft = model.editor {
                ProfileEditor(menu: model, draft: draft)
            } else if model.browsing {
                WebDirectoryView(model: model)
            } else {
                header
                if model.count > 1 { allControls }
                connectionList
                if let warning = model.storageError ?? model.error ?? model.snapshot?.stopBlock?.localizedDescription ?? model.directory.setupIssue {
                    Text(warning).font(.system(size: 12)).foregroundStyle(.secondary)
                        .padding(.horizontal, 17).padding(.top, 8)
                        .fixedSize(horizontal: false, vertical: true)
                }
                footer
                Divider().padding(.horizontal, 16)
                ActionRow(symbol: "power", label: model.agents.contains(where: \.running)
                          ? "停止新增连接并退出" : "退出菜单栏", shortcut: "⌘ Q", subdued: true) {
                    NSApp.terminate(nil)
                }
                .help("停止菜单栏启动的连接。独立运行的服务继续接单。")
                .keyboardShortcut("q")
                .disabled(model.action != nil || model.quitting || model.anyBusy)
                .padding(.horizontal, 8).padding(.vertical, 6)
            }
        }
        .frame(width: 352)
        .fixedSize(horizontal: false, vertical: true)
        .background(Color(nsColor: .windowBackgroundColor))
    }
}

private struct ServiceRow: View {
    let name: String
    let subtitle: String
    let icon: String
    let linked: Bool
    let isOn: Bool
    let canToggle: Bool
    let blocked: Bool
    let toggle: (Bool) -> Void
    let settings: (() -> Void)?
    let remove: () -> Void
    let canRemove: Bool
    var client: String? = nil
    var edit: (() -> Void)? = nil
    var pairing: (() -> Void)? = nil
    var attempts: [LocalAttempt] = []
    var interrupt: ((LocalAttempt) -> Void)? = nil

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(linked ? Color.accentColor : Color.secondary)
                .frame(width: 32, height: 32)
                .background(RoundedRectangle(cornerRadius: 9)
                    .fill(linked ? Color.accentColor.opacity(0.11) : Color.primary.opacity(0.055)))
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 5) {
                    Text(name).lineLimit(2).truncationMode(.middle).help(name)
                        .font(.system(size: 13, weight: .semibold))
                    if let client, !name.localizedCaseInsensitiveContains(client) {
                        Text(client).font(.system(size: 10))
                            .foregroundStyle(.secondary).lineLimit(1)
                            .padding(.horizontal, 4).padding(.vertical, 1)
                            .background(RoundedRectangle(cornerRadius: 4).fill(Color.primary.opacity(0.06)))
                    }
                }
                HStack(spacing: 5) {
                    Circle().fill(linked ? green : (isOn || blocked ? Color.orange : Color.secondary.opacity(0.6)))
                        .frame(width: 6, height: 6)
                    Text(subtitle).font(.system(size: 11.5)).monospacedDigit().lineLimit(1)
                        .foregroundStyle(.secondary).help(subtitle)
                }
            }
            Spacer(minLength: 2)
            if let pairing {
                SymbolButton(symbol: "arrow.up.forward", label: "打开网页核对指纹", prominent: true,
                             action: pairing)
            }
            Menu {
                Button("运行设置…") { settings?() }
                    .disabled(settings == nil)
                    .help(settings == nil ? "请先同步网页中的 Agent" : "在网页中设置，从下一轮执行开始生效")
                if let edit {
                    Button("编辑本机设置", action: edit).disabled(isOn || !canToggle)
                }
                if !attempts.isEmpty {
                    Menu("任务进度与停工") {
                        ForEach(attempts) { attempt in
                            Button(attempt.label) { interrupt?(attempt) }.disabled(attempt.stopping)
                        }
                    }
                }
                Divider()
                Button("从本机移除…", role: .destructive, action: remove).disabled(!canRemove)
            } label: {
                Image(systemName: "ellipsis").frame(width: 24, height: 26)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
            .accessibilityLabel("管理 " + name).help("管理 " + name)
            Toggle(name, isOn: Binding(get: { isOn }, set: toggle))
                .labelsHidden().toggleStyle(ConnectorToggle(accent: accent))
                .disabled(!canToggle)
                .accessibilityLabel((isOn ? "停止 " : "启动 ") + name)
                .help(!canToggle ? "等待任务结束和回传确认" : (isOn ? "停止此连接，保留配对" : "启动此连接"))
        }
        .frame(height: 60)
        .padding(.horizontal, 11)
    }
}
private struct ConnectorToggle: ToggleStyle {
    let accent: Color
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            Capsule()
                .fill(configuration.isOn ? accent : Color.secondary.opacity(0.38))
                .frame(width: 43, height: 25)
                .overlay(alignment: configuration.isOn ? .trailing : .leading) {
                    Circle().fill(.white).frame(width: 21, height: 21)
                        .shadow(color: .black.opacity(0.17), radius: 1, y: 1)
                        .padding(.horizontal, 2)
                }
                .opacity(enabled ? 1 : 0.55)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isOn)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }.toggleStyle(.switch)
        }
    }
}

// The command line SDK ships the property wrapper without the newer State macro plugin.
private typealias RowState<Value> = SwiftUI.State<Value>

private struct ActionRow: View {
    let symbol: String
    let label: String
    let shortcut: String
    var subdued = false
    var action: () -> Void
    @RowState private var hover = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .frame(width: 17, height: 17)
                    .foregroundStyle(.secondary)
                Text(label).foregroundColor(subdued ? .secondary : .primary)
                Spacer()
                Text(shortcut).font(.system(size: 12)).foregroundStyle(.secondary)
            }
            .font(.system(size: 13))
            .padding(.horizontal, 11).frame(height: 34)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(hover ? 0.065 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}
