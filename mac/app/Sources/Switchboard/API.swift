import Foundation

struct Account: Decodable, Identifiable, Equatable {
    let id: String
    let app: String?
    let provider: String?
    let label: String?
    let name: String?
    let username: String?
    let status: String?
}

struct Approval: Decodable, Identifiable, Equatable {
    let id: String
    let created_at: Double?
    let expires_at: Double?
    let app: String?
    let account: String?
    let account_name: String?
    let action: String?
    let summary: String?
    let details: String?

    var expiry: Date? { expires_at.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

struct AgentState: Decodable, Equatable {
    let mode: String
    let admin_url: String?
    let accounts: [Account]
    let approvals: [Approval]
}

enum APIError: Error, Equatable {
    case unauthorized
    case http(Int)
    case offline
}

/// Calls the Worker's /agent API. The token goes only in the Authorization header.
struct APIClient {
    let baseURL: URL
    let token: String

    init?(baseURL: String, token: String) {
        let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: trimmed), let scheme = url.scheme, ["http", "https"].contains(scheme), url.host != nil else { return nil }
        self.baseURL = url
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func request(_ path: String, method: String = "GET", body: [String: String]? = nil) async throws -> Data {
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = method
        req.timeoutInterval = 15
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw APIError.offline
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(status) else { throw APIError.http(status) }
        return data
    }

    func state() async throws -> AgentState {
        try JSONDecoder().decode(AgentState.self, from: try await request("agent/state"))
    }

    /// The admin session cookie for the app's own window.
    func adminSession() async throws -> HTTPCookie {
        let path = baseURL.appendingPathComponent("agent/session")
        var req = URLRequest(url: path)
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let response: URLResponse
        do {
            (_, response) = try await URLSession(configuration: .ephemeral).data(for: req)
        } catch {
            throw APIError.offline
        }
        let http = response as? HTTPURLResponse
        if http?.statusCode == 401 { throw APIError.unauthorized }
        let headers = http?.allHeaderFields as? [String: String] ?? [:]
        guard http?.statusCode == 200,
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: headers, for: path).first(where: { $0.name == "sb_session" })
        else { throw APIError.http(http?.statusCode ?? 0) }
        return cookie
    }

    func setMode(_ mode: String) async throws {
        _ = try await request("agent/mode", method: "POST", body: ["mode": mode])
    }

    func decide(_ approvalID: String, approve: Bool) async throws {
        _ = try await request("agent/approvals/\(approvalID)", method: "POST", body: ["decision": approve ? "approve" : "deny"])
    }
}
