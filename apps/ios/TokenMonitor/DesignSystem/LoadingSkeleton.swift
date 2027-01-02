import SwiftUI

/// Static placeholders keep the structure visible without showing invented readings.
struct LoadingSkeleton: View {
    enum Page { case overview, limits, sessions, insights, subscriptions }
    let page: Page
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.liveFlowUsesRows) private var liveFlowUsesRows
    @ScaledMetric(relativeTo: .body) private var unit = 14.0

    var body: some View {
        CardPage {
            switch page {
            case .overview:
                ForEach(preferences.visibleOverviewSections) { section in
                    switch section {
                    case .summary: summary
                    case .limits: block(section.title) { rows(4, quota: true) }
                    case .trend: block(section.title) { chart }
                    default: block(section.title) { rows(3) }
                    }
                }
            case .limits:
                ForEach(0..<4, id: \.self) { _ in
                    SurfaceCard {
                        VStack(spacing: 12) {
                            heading
                            HStack(spacing: 16) { quota; quota }
                        }
                    }
                }
            case .sessions:
                VStack(alignment: .leading, spacing: 10) {
                    HStack { bar(0.94, height: 2); bar(0.65, trailing: true) }
                    bar(0.32)
                    bar(0.64, height: 1.8)
                }
                rows(7)
            case .insights:
                summary
                block("Live Flow") {
                    if liveFlowUsesRows { rows(3) } else { chart }
                }
                block("Attribution") { rows(4) }
                block("Trend") { chart }
                block("Lifetime") { rows(2) }
                block("Activity") { chart }
                block("Subscriptions") { rows(1) }
            case .subscriptions:
                rows(1)
                rows(5)
            }
        }
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(page == .subscriptions ? Text("Loading subscriptions") : Text("Connecting"))
    }

    private var summary: some View {
        SurfaceCard {
            VStack(alignment: .leading, spacing: 10) {
                bar(0.32)
                bar(0.76, height: 2.9)
                let stacked = dynamicTypeSize > .xLarge
                let layout = stacked ? AnyLayout(VStackLayout(spacing: 12)) : AnyLayout(HStackLayout())
                layout {
                    bar(0.68)
                    if !stacked { Spacer() }
                    bar(0.48, trailing: !stacked)
                }
                Divider()
                layout {
                    ForEach(0..<3, id: \.self) { _ in
                        VStack(spacing: 6) { bar(0.68); bar(0.46) }
                    }
                }
            }
        }
    }

    private func block(_ title: LocalizedStringKey, @ViewBuilder content: () -> some View) -> some View {
        PageSection(header: { SectionHeader(title: title) { EmptyView() } }, content: content)
    }

    private var chart: some View {
        SurfaceCard { bar(1, height: 9) }
    }

    private var heading: some View {
        HStack(spacing: 8) {
            Circle().fill(.quaternary).frame(width: unit * 1.3, height: unit * 1.3)
            bar(0.85)
            bar(0.36, trailing: true)
        }
    }

    private var quota: some View {
        VStack(spacing: 8) {
            bar(0.65)
            bar(1, height: 0.4)
            bar(0.48)
        }
    }

    private func rows(_ count: Int, quota: Bool = false) -> some View {
        SurfaceCard {
            VStack(spacing: 12) {
                ForEach(0..<count, id: \.self) { index in
                    if index > 0 { Divider() }
                    VStack(spacing: 9) {
                        heading
                        if quota {
                            ForEach(0..<2, id: \.self) { _ in
                                HStack { bar(0.76); bar(0.8); bar(1, height: 0.36); bar(0.48, trailing: true) }
                                    .padding(.leading, unit * 1.3 + 8)
                            }
                        } else {
                            bar(0.56).padding(.leading, unit * 1.3 + 8)
                        }
                    }
                }
            }
        }
    }

    private func bar(_ fraction: CGFloat, height: CGFloat = 0.85, trailing: Bool = false) -> some View {
        GeometryReader { proxy in
            RoundedRectangle(cornerRadius: 5)
                .fill(.quaternary)
                .frame(width: proxy.size.width * fraction)
                .frame(maxWidth: .infinity, alignment: trailing ? .trailing : .leading)
        }
        .frame(height: unit * height)
    }
}
