import SwiftUI

/// Explains why a page shows older data, with a way to try again.
struct ConnectionStatusNotice: View {
    let phase: ConnectionPhase
    let retry: () -> Void

    var body: some View {
        switch phase {
        case let .failed(message):
            SurfaceCard {
                VStack(alignment: .leading, spacing: 12) {
                    Label("Offline", systemImage: "wifi.slash")
                        .font(.headline)
                    Text("Showing the last received data. Pull to refresh or check your Hub connection.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                    Button("Refresh", systemImage: "arrow.clockwise", action: retry)
                        .buttonStyle(.bordered)
                }
            }
        case .idle, .connecting, .live:
            EmptyView()
        }
    }
}
