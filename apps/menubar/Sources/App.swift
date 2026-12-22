import AppKit
import SwiftUI

@main
@MainActor
final class AgentLinkerApp: NSObject, NSApplicationDelegate, NSPopoverDelegate {
    private var item: NSStatusItem!
    private let model = MenuState()
    private var panel: NSHostingController<PanelView>!
    private let popover = NSPopover()
    private var timer: Timer?
    private var lastGlyph = ""

    static func main() {
        if CommandLine.arguments.contains("--status") {
            do {
                let state = try Snapshot.inspect()
                let count = try ProfileStore().read().count
                print("\(state.host.rawValue) running=\(state.running) linked=\(state.linked) active=\(state.activity.map { String($0.active) } ?? "-") pending=\(state.activity.map { String($0.pending) } ?? "-") saved=\(count)")
            } catch {
                print(error.localizedDescription)
                exit(1)
            }
            return
        }
        if let id = Bundle.main.bundleIdentifier,
           let existing = NSRunningApplication.runningApplications(withBundleIdentifier: id)
                .first(where: { $0.processIdentifier != getpid() && !$0.isTerminated }) {
            existing.activate(options: [.activateIgnoringOtherApps])
            return
        }
        let app = NSApplication.shared
        let delegate = AgentLinkerApp()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Accessory applications have no standard Edit menu by default.
        let main = NSMenu()
        let edit = NSMenu(title: "编辑")
        for (label, action, key) in [("撤销", "undo:", "z"), ("重做", "redo:", "Z"),
                                    ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
                                    ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            edit.addItem(withTitle: label, action: Selector(action), keyEquivalent: key)
        }
        main.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = main
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.target = self
            button.action = #selector(togglePopover)
            button.setAccessibilityLabel("Agent Linker")
            button.imagePosition = .imageOnly
        }
        panel = NSHostingController(rootView: PanelView(model: model))
        popover.behavior = .transient
        popover.delegate = self
        popover.contentViewController = panel
        model.didChange = { [weak self] in self?.update() }
        model.dismiss = { [weak self] in self?.popover.performClose(nil) }
        update()
        model.refresh()
        schedule(interval: 20)
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(awake), name: NSWorkspace.didWakeNotification, object: nil
        )
    }

    private func schedule(interval: TimeInterval) {
        timer?.invalidate()
        let timer = Timer(timeInterval: interval, target: self, selector: #selector(refresh),
                          userInfo: nil, repeats: true)
        timer.tolerance = interval * 0.12
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    @objc private func awake() { model.refresh() }
    @objc private func refresh() { model.refresh() }

    private func update() {
        guard let button = item?.button else { return }
        let live = model.online > 0
        let mark = live ? "linked" : model.anyRunning ? "waiting" : "off"
        if mark != lastGlyph {
            lastGlyph = mark
            button.image = Self.linkIcon(mark)
        }
        button.toolTip = "Agent Linker · " + model.summary
        button.setAccessibilityValue(model.summary)
        if popover.isShown {
            DispatchQueue.main.async { [weak self] in self?.sizePanel() }
        }
    }

    private func sizePanel() {
        panel.view.layoutSubtreeIfNeeded()
        let size = panel.view.fittingSize
        guard size.width > 0, size.height > 0 else { return }
        popover.contentSize = NSSize(width: 352, height: ceil(size.height))
    }

    @objc private func togglePopover() {
        guard let button = item.button else { return }
        if popover.isShown {
            popover.performClose(nil)
            return
        }
        model.refresh()
        sizePanel()
        NSApp.activate(ignoringOtherApps: true)
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
        schedule(interval: 3)
    }

    func popoverDidClose(_ notification: Notification) { schedule(interval: 20) }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if item != nil && !popover.isShown { togglePopover() }
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        model.requestQuit() ? .terminateNow : .terminateCancel
    }

    // The two arcs follow the web mark. A missing centre stroke means stopped.
    static func linkIcon(_ state: String) -> NSImage {
        let image = NSImage(size: NSSize(width: 19, height: 19), flipped: false) { _ in
            let line = NSBezierPath()
            line.lineCapStyle = .round
            line.lineJoinStyle = .round
            line.lineWidth = 2.05
            line.move(to: .init(x: 7.9, y: 14))
            line.line(to: .init(x: 9.65, y: 15.75))
            line.curve(to: .init(x: 15.75, y: 9.65),
                       controlPoint1: .init(x: 13.7, y: 19.8), controlPoint2: .init(x: 19.8, y: 13.7))
            line.line(to: .init(x: 14, y: 7.9))
            line.move(to: .init(x: 11.1, y: 5))
            line.line(to: .init(x: 9.35, y: 3.25))
            line.curve(to: .init(x: 3.25, y: 9.35),
                       controlPoint1: .init(x: 5.3, y: -0.8), controlPoint2: .init(x: -0.8, y: 5.3))
            line.line(to: .init(x: 5, y: 11.1))
            if state == "linked" {
                line.move(to: .init(x: 6, y: 6))
                line.line(to: .init(x: 13, y: 13))
            }
            NSColor.black.setStroke()
            line.stroke()
            if state == "waiting" {
                NSColor.black.setFill()
                NSBezierPath(ovalIn: .init(x: 7.8, y: 7.8, width: 3.4, height: 3.4)).fill()
            }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Agent Linker"
        return image
    }
}
