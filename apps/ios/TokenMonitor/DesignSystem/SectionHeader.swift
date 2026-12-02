import SwiftUI

/// A section title above a SurfaceCard, with an optional trailing accessory.
struct SectionHeader<Accessory: View>: View {
    let title: String
    let accessory: Accessory

    init(_ title: String, @ViewBuilder accessory: () -> Accessory) {
        self.title = title
        self.accessory = accessory()
    }

    init(_ title: String) where Accessory == EmptyView {
        self.init(title) { EmptyView() }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(LocalizedStringKey(title))
                .font(DesignTokens.sectionTitle)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            accessory
        }
        .padding(.horizontal, 4)
    }
}

/// Shared by each navigation destination, including the root of presented sheets.
struct AppNavigationItems: ToolbarContent {
    var refreshAdditionalData: (() -> Void)? = nil

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Image("VendorTokenMonitor")
                .resizable()
                .scaledToFit()
                .frame(width: 24, height: 24)
                .foregroundStyle(.primary)
                .accessibilityLabel(Text(verbatim: "Token Monitor"))
        }
        .sharedBackgroundVisibility(.hidden)
        ToolbarItem(placement: .topBarTrailing) {
            HubRefreshButton(refreshAdditionalData: refreshAdditionalData)
        }
    }
}

private struct HubRefreshButton: View {
    @Environment(TokenMonitorStore.self) private var store: TokenMonitorStore?
    let refreshAdditionalData: (() -> Void)?

    var body: some View {
        Button {
            guard let store else { return }
            Task {
                refreshAdditionalData?()
                await store.refresh()
            }
        } label: {
            if store?.isRefreshing == true {
                ProgressView()
            } else {
                Image(systemName: "arrow.clockwise")
            }
        }
        .accessibilityLabel("Refresh")
        .disabled(store == nil || store?.isRefreshing == true || store?.phase == .idle)
    }
}

/// An intrinsic title leaves the system room for back navigation and window controls.
struct RootPageHeader: ViewModifier {
    let title: LocalizedStringKey

    init(_ title: LocalizedStringKey) { self.title = title }

    func body(content: Content) -> some View {
        content
            .navigationTitle(Text(title))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarVisibility(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(title)
                        .font(.title2.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .accessibilityAddTraits(.isHeader)
                }
                AppNavigationItems()
            }
    }
}
