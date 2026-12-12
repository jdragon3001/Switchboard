import AppKit
import SwiftUI

/// The menu-bar panel's content in a normal window, opened from the Dock icon.
@MainActor
enum MainWindow {
    private static var window: NSWindow?

    static func show() {
        if window == nil {
            // The window keeps its own size and the content scrolls. Letting SwiftUI resize the window to its content
            // crashes AppKit, which forbids new constraints during layout.
            let content = NSHostingView(rootView: ScrollView { MenuView(model: .shared).frame(maxWidth: .infinity) })
            content.sizingOptions = []
            let w = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 400, height: 460),
                styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            w.title = "Switchboard"
            w.contentMinSize = NSSize(width: 360, height: 240)
            w.contentView = content
            w.isReleasedWhenClosed = false
            w.center()
            window = w
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }
}
