import SwiftUI

struct ConnectionBadge: View {
    let phase: ConnectionPhase

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).imageScale(.small)
            Text(title)
        }
            .font(.footnote.weight(.medium))
            .foregroundStyle(color)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(accessibilityLabel))
    }

    private var title: LocalizedStringKey {
        switch phase {
        case .idle: "Not Set"
        case .connecting: "Connecting"
        case .live: "Live"
        case .failed: "Offline"
        }
    }

    private var symbol: String {
        switch phase {
        case .idle: "link.badge.plus"
        case .connecting: "arrow.trianglehead.2.clockwise.rotate.90"
        case .live: "dot.radiowaves.left.and.right"
        case .failed: "exclamationmark.triangle.fill"
        }
    }

    private var color: Color {
        switch phase {
        case .idle: .secondary
        case .connecting: .orange
        case .live: .green
        case .failed: .red
        }
    }

    private var accessibilityLabel: LocalizedStringKey {
        switch phase {
        case .idle:
            "Hub is not configured"
        case .connecting:
            "Connecting to Hub"
        case .live:
            "Hub is live"
        case let .failed(message):
            "Hub is offline. \(message)"
        }
    }
}
