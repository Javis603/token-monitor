import SwiftUI

/// Explains why a page shows older data, with a way to try again.
struct ConnectionStatusNotice: View {
    let phase: ConnectionPhase
    let retry: () -> Void
    @State private var showsDetails = false

    var body: some View {
        if case let .failed(message) = phase {
            HStack {
                Button { showsDetails = true } label: {
                    HStack(spacing: 6) {
                        Label("Offline", systemImage: "wifi.slash")
                        Image(systemName: "info.circle").accessibilityHidden(true)
                    }
                    .frame(minHeight: DesignTokens.controlHeight)
                    .contentShape(.rect)
                }
                .foregroundStyle(.secondary)
                .accessibilityLabel(Text("Hub is offline. \(message)"))
                .popover(isPresented: $showsDetails) {
                    VStack(alignment: .leading, spacing: 12) {
                        PopoverHeader("Offline")
                        Text("Showing the last received data. Pull to refresh or check your Hub connection.")
                        Text(message).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    .font(.footnote)
                    .padding(16)
                    .frame(idealWidth: 280, maxWidth: 320, alignment: .leading)
                    .presentationCompactAdaptation(.popover)
                }
                Spacer(minLength: 8)
                Button(action: retry) {
                    Label("Refresh", systemImage: "arrow.clockwise")
                        .frame(minHeight: DesignTokens.controlHeight)
                        .contentShape(.rect)
                }
                .foregroundStyle(DesignTokens.accent)
            }
            .buttonStyle(.plain)
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, DesignTokens.cardPadding)
        }
    }
}
