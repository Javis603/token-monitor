import Foundation

nonisolated enum HubClientError: LocalizedError, Sendable {
    case invalidResponse
    case httpStatus(Int)
    case streamEnded

    var errorDescription: String? {
        switch self {
        case .invalidResponse:
            String(localized: "The Hub returned an invalid response.")
        case let .httpStatus(status):
            status == 401
                ? String(localized: "The Hub rejected the shared secret.")
                : String(localized: "The Hub returned HTTP \(status).")
        case .streamEnded:
            String(localized: "The live connection ended.")
        }
    }
}
