import AppKit
import SwiftUI

struct ProfileEditor: View {
    @ObservedObject var menu: MenuState
    @ObservedObject var draft: AgentDraft

    private var isNew: Bool { draft.editing == nil }
    private var preview: AgentProfile? {
        try? AgentProfile(command: draft.command, name: "预览")
    }

    private var webName: String? {
        guard let item = preview else { return nil }
        let key = WebAgent.key(item.origin, item.id)
        return menu.directory.items.first(where: { $0.id == key })?.name ?? menu.directory.cache.names[key]
    }

    private var pairing: some View {
        VStack(alignment: .leading, spacing: 7) {
            if isNew && (!draft.fromDirectory || webName == nil) {
                HStack {
                    Text("网页配对命令").fontWeight(.medium)
                    Spacer()
                    Button("从剪贴板粘贴") {
                        draft.command = NSPasteboard.general.string(forType: .string) ?? ""
                    }.buttonStyle(.link)
                }
                TextField("node connector.mjs link …", text: $draft.command)
                    .font(.system(size: 12, design: .monospaced))
            }
            if let item = preview {
                Label(item.origin + "  ·  " + item.uuid.prefix(8), systemImage: "link")
                    .lineLimit(1).truncationMode(.middle).help(item.command)
                    .foregroundStyle(.secondary)
            } else {
                Text("首次配对后自动同步网页名称。")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func chooseKey() {
        let panel = NSOpenPanel()
        panel.title = "选择本机凭据文件"
        panel.message = "文件须属于本人，权限为 600 或 400。仅接受一行受支持的 KEY=value。"
        panel.canChooseDirectories = false
        panel.showsHiddenFiles = true
        panel.resolvesAliases = false
        guard panel.runModal() == .OK, let path = panel.url?.path else { return }
        do {
            _ = try CredentialSource.environment(for: path, inheriting: [:])
            draft.keyFile = path
            draft.error = nil
        } catch { draft.error = SetupError.key.localizedDescription }
        menu.didChange?()
    }

    private func chooseFolder() {
        guard draft.folderKey.range(of: #"\A[\p{L}\p{N}_-]{1,64}\z"#, options: .regularExpression) != nil
        else {
            draft.error = "目录键可用 1–64 个字母、数字、下划线或连字符。"
            menu.didChange?()
            return
        }
        let panel = NSOpenPanel()
        panel.title = "选择本机目录"
        panel.message = "仅限本机登记。请在网页按项目授权，已有同名目录键的授权也会生效。"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.resolvesAliases = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        defer { menu.didChange?() }
        guard let info = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
              info.isDirectory == true, info.isSymbolicLink != true,
              FileManager.default.isReadableFile(atPath: url.path),
              FileManager.default.isExecutableFile(atPath: url.path) else {
            draft.error = "目录缺失或不可读，请选择有访问权限的本机目录。"
            return
        }
        draft.folders[draft.folderKey] = url.path
        draft.folderKey = ""
        draft.error = nil
    }

    private var options: some View {
        VStack(alignment: .leading, spacing: 11) {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("最大并发数")
                    Spacer()
                    Text("最多同时执行 \(draft.slots) 个任务").monospacedDigit()
                    Stepper("最大并发数", value: $draft.slots, in: 1...8).labelsHidden()
                }
                Text("可设 1–8 个，所有项目共用。超出的任务排队。")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("本机默认模型").fixedSize()
                    TextField("模型 ID · 可选", text: $draft.model)
                        .accessibilityLabel("本机默认模型 ID")
                }
                if !draft.effort.isEmpty {
                    HStack {
                        Text(draft.modelChanged ? "更换模型后将清除原推理模式" : "本机推理模式 · " + draft.effort)
                            .foregroundStyle(.secondary)
                        if !draft.modelChanged {
                            Button("清除") {
                                draft.effort = ""
                                menu.didChange?()
                            }.buttonStyle(.link)
                        }
                    }.font(.system(size: 11))
                }
                if !isNew, let url = preview?.modelURL {
                    Button { menu.openModelSettings(url) } label: {
                        Label("在网页调整运行设置", systemImage: "arrow.up.right.square")
                    }.buttonStyle(.link)
                    Text("网页设置优先，从下一轮执行开始生效。")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                } else {
                    Text("连接后从「… → 运行设置」选择模型及可用的推理模式。")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            HStack {
                Text("凭据文件")
                Spacer()
                if let file = draft.keyFile {
                    Text(URL(fileURLWithPath: file).lastPathComponent)
                        .lineLimit(1).truncationMode(.middle).help(file)
                    Button { draft.keyFile = nil } label: {
                        Image(systemName: "xmark.circle.fill")
                    }.buttonStyle(.plain).accessibilityLabel("移除凭据文件关联")
                }
                Button(draft.keyFile == nil ? "选择文件…" : "更换…") { chooseKey() }
            }
            TextField("CLI 可执行文件路径 · 自动查找", text: $draft.binary)
            TextField("目录映射文件路径 · 可选 JSON", text: $draft.directories)
            HStack {
                TextField("本机目录键", text: $draft.folderKey)
                Button("选择目录…", action: chooseFolder)
            }
            ForEach(draft.folders.keys.sorted(), id: \.self) { key in
                HStack {
                    Text(key + " · 可读").lineLimit(1).help(draft.folders[key] ?? "")
                    Spacer()
                    Button("移除") {
                        draft.folders.removeValue(forKey: key)
                        menu.didChange?()
                    }.buttonStyle(.link)
                }
            }
        }
    }

    private var actions: some View {
        HStack {
            if let id = draft.editing {
                Button("从本机移除", role: .destructive) {
                    menu.confirmation = .managed(id)
                }.buttonStyle(.plain).foregroundStyle(.red).disabled(!menu.canRemove(.managed(id)))
            }
            Spacer()
            if isNew {
                Button("仅保存") { menu.save(draft, startAfter: false) }
            }
            Button(isNew ? "保存并连接" : "保存") { menu.save(draft, startAfter: isNew) }
                .buttonStyle(.borderedProminent)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Button { menu.editor = nil } label: {
                    Image(systemName: "chevron.left").frame(width: 20, height: 24)
                }.buttonStyle(.plain).accessibilityLabel("返回列表").keyboardShortcut(.cancelAction)
                Text(isNew ? "添加 Agent" : "编辑本机设置").font(.system(size: 15, weight: .semibold))
                Spacer()
            }
            if let webName {
                Label(webName, systemImage: "terminal").fontWeight(.semibold).lineLimit(2)
            }
            pairing
            Divider()
            Button {
                draft.expanded.toggle()
                menu.didChange?()
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: draft.expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold)).frame(width: 11)
                    Text("高级设置").fontWeight(.medium)
                    Spacer()
                    if !draft.expanded {
                        Text("模型、并发与路径").foregroundStyle(.secondary)
                    }
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            if draft.expanded { options }
            if let error = draft.error { Text(error).foregroundStyle(.red) }
            Divider()
            actions
        }
        .disabled(menu.quitting)
        .textFieldStyle(.roundedBorder)
        .font(.system(size: 12))
        .padding(17)
    }
}
