import SwiftUI

struct WebDirectoryView: View {
    @ObservedObject var model: MenuState

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack {
                Button { model.browsing = false } label: {
                    Image(systemName: "chevron.left").frame(width: 20, height: 23)
                }.buttonStyle(.plain).keyboardShortcut(.cancelAction).accessibilityLabel("返回本机列表")
                Text("网页中的 Agent").font(.system(size: 15, weight: .semibold))
                Spacer()
                if model.discovering { ProgressView().controlSize(.small) }
                Button { model.syncNames(force: true) } label: {
                    Image(systemName: "arrow.clockwise")
                }.buttonStyle(.plain).help("同步网页名单").disabled(model.discovering)
            }
            let options = model.webAgents
            let available = Set(model.available.map(\.id))
            if model.directory.unavailable {
                Label(model.directory.setupIssue ?? "部分连接暂时不可用，请检查网络或网页配对。",
                      systemImage: model.directory.setupIssue == nil ? "wifi.exclamationmark" : "exclamationmark.triangle")
                    .fixedSize(horizontal: false, vertical: true).foregroundStyle(.secondary)
            }
            if options.isEmpty && !model.directory.unavailable {
                Text(model.discovering ? "正在查找已配对账号下的 Agent…" :
                    "首次使用，请从网页「Agent 接入」复制一个配对命令。配对后自动同步该账号的名单。")
                    .fixedSize(horizontal: false, vertical: true).foregroundStyle(.secondary)
                    .padding(.vertical, 6)
            } else {
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(options) { agent in
                            HStack(spacing: 8) {
                                Image(systemName: agent.access == .mcp ? "cable.connector" : "terminal")
                                    .foregroundStyle(.secondary).frame(width: 18)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(agent.name).fontWeight(.medium).lineLimit(2).help(agent.name)
                                    Text(agent.kind + " · " + agent.origin)
                                        .font(.system(size: 10.5)).lineLimit(1).foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 0)
                                if !available.contains(agent.id) {
                                    Label("已添加", systemImage: "checkmark").font(.system(size: 11)).foregroundStyle(.secondary)
                                } else if agent.selectable {
                                    Button(agent.action) { model.choose(agent) }.controlSize(.small)
                                } else {
                                    Text(agent.action).font(.system(size: 11)).foregroundStyle(.secondary)
                                }
                            }.frame(height: 58)
                            Divider()
                        }
                    }
                }.frame(height: CGFloat(min(options.count, 5)) * 59)
            }
            HStack {
                Button("粘贴配对命令") { model.editor = AgentDraft() }
                Spacer()
                Button("去网页管理") { model.open(.manage) }.buttonStyle(.link)
            }
        }.font(.system(size: 12)).padding(16)
    }
}

struct RemoveConnectionView: View {
    @ObservedObject var model: MenuState
    let target: MenuState.Removal

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("从这台 Mac 移除？").font(.system(size: 15, weight: .semibold))
            Text(model.title(target)).lineLimit(3).fontWeight(.medium)
            Text("将停止这台 Mac 上的连接。网页会显示离线，保留 Agent、项目关系和历史消息。以后可从「网页中的 Agent」恢复。")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !model.canRemove(target) {
                Text("请等待任务和回传完成，或刷新连接状态。").foregroundStyle(.orange)
            }
            HStack {
                Spacer()
                Button("取消") { model.confirmation = nil }.keyboardShortcut(.cancelAction)
                Button("从本机移除", role: .destructive) { model.confirmRemoval(target) }
                    .disabled(!model.canRemove(target))
            }
        }.font(.system(size: 13)).padding(17)
    }
}
