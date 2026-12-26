import SwiftUI

/// Shown instead of a page while there is nothing from a Hub to read: its
/// skeleton during the first connection, then what stands in the way.
struct HubUnavailableView: View {
    let page: LoadingSkeleton.Page
    let phase: ConnectionPhase
    let isRefreshing: Bool
    let refresh: () -> Void
    @State private var showsConnection = false

    var body: some View {
        Group {
            if phase == .connecting {
                LoadingSkeleton(page: page)
            } else {
                unavailable
            }
        }
        // Readings replace this view, and the sheet with it, once a Hub answers.
        .sheet(isPresented: $showsConnection) {
            NavigationStack {
                HubConnectionView()
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Close", systemImage: "xmark", role: .close) { showsConnection = false }
                        }
                    }
            }
        }
    }

    private var unavailable: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(message)
        } actions: {
            VStack(spacing: 12) {
                if phase == .idle {
                    Button("Connect Hub") { showsConnection = true }
                        .buttonStyle(.borderedProminent)
                } else {
                    Button("Refresh", action: refresh)
                        .buttonStyle(.borderedProminent)
                        .disabled(isRefreshing)
                    Button("Hub Connection") { showsConnection = true }
                        .buttonStyle(.bordered)
                }
            }
            .controlSize(.large)
            .buttonBorderShape(.capsule)
        }
    }

    private var title: LocalizedStringKey {
        switch phase {
        case .idle: "Connect Your Hub"
        case .connecting, .live: "No Usage Yet"
        case .failed: "Hub Unavailable"
        }
    }

    private var symbol: String {
        switch phase {
        case .idle: "link.badge.plus"
        case .connecting, .live: "chart.bar"
        case .failed: "exclamationmark.icloud"
        }
    }

    private var message: LocalizedStringKey {
        switch phase {
        case .idle: "Add the Hub URL and shared secret. This app only reads data already collected by your devices."
        case .connecting, .live: "The Hub is connected but has not reported usage."
        case let .failed(error): "\(error)"
        }
    }
}
