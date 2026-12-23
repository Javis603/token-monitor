import SwiftUI

/// Shown instead of a page while there is nothing from a Hub to read.
struct HubUnavailableView: View {
    let phase: ConnectionPhase
    let isRefreshing: Bool
    let refresh: () -> Void
    var openSettings: (() -> Void)?

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(message)
        } actions: {
            if canRefresh {
                Button("Refresh", action: refresh)
                    .buttonStyle(.borderedProminent)
                    .disabled(isRefreshing)
            }
            if let openSettings {
                Button("Open Settings", action: openSettings)
                    .buttonStyle(.bordered)
            }
        }
    }

    private var canRefresh: Bool {
        switch phase {
        case .failed, .live: true
        case .idle, .connecting: false
        }
    }

    private var title: LocalizedStringKey {
        switch phase {
        case .idle: "Connect Your Hub"
        case .connecting: "Connecting"
        case .live: "No Usage Yet"
        case .failed: "Hub Unavailable"
        }
    }

    private var symbol: String {
        switch phase {
        case .idle: "link.badge.plus"
        case .connecting: "arrow.trianglehead.2.clockwise.rotate.90"
        case .live: "chart.bar"
        case .failed: "exclamationmark.icloud"
        }
    }

    private var message: LocalizedStringKey {
        switch phase {
        case .idle:
            "Add the Hub URL and shared secret. This app only reads data already collected by your devices."
        case .connecting:
            "Establishing a secure live connection to Token Monitor Hub."
        case .live:
            "The Hub is connected but has not reported usage."
        case let .failed(error):
            "\(error)"
        }
    }
}
