import Foundation
@preconcurrency import UserNotifications

/// One macOS notification per new approval, with Approve and Deny buttons.
final class Notifications: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let shared = Notifications()
    static let category = "APPROVAL"

    private static var available: Bool { Bundle.main.bundleIdentifier != nil && Bundle.main.bundlePath.hasSuffix(".app") }

    @MainActor static func setUp() {
        guard available else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = shared
        let approve = UNNotificationAction(identifier: "approve", title: "Approve", options: [])
        let deny = UNNotificationAction(identifier: "deny", title: "Deny", options: [.destructive])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: category, actions: [approve, deny], intentIdentifiers: [], options: [])
        ])
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    @MainActor static func post(_ a: Approval) {
        guard available else { return }
        let content = UNMutableNotificationContent()
        content.title = "\(a.action ?? "Action") · \(a.app ?? "")"
        content.subtitle = [a.account, a.account_name].compactMap { $0 }.joined(separator: " · ")
        content.body = a.summary ?? ""
        content.categoryIdentifier = category
        content.userInfo = ["approval_id": a.id]
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: a.id, content: content, trigger: nil))
    }

    /// Takes down notifications for approvals that were decided elsewhere or expired.
    @MainActor static func clear(except pending: Set<String>) {
        guard available else { return }
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let stale = delivered.map(\.request.identifier).filter { !pending.contains($0) }
            if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale) }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let id = response.notification.request.content.userInfo["approval_id"] as? String else { return }
        switch response.actionIdentifier {
        case "approve": await MainActor.run { AppModel.shared.decide(approvalID: id, approve: true) }
        case "deny": await MainActor.run { AppModel.shared.decide(approvalID: id, approve: false) }
        default: await MainActor.run { MainWindow.show() } // the notification itself was clicked
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
}
