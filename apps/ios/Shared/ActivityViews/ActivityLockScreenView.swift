import SwiftUI

struct ActivityLockScreenView: View {
    let context: ActivityContext
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            switch context.layout.lockScreen {
            case .overview: overview
            case .quota: quota
            }
        }
        .foregroundStyle(.primary)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    /// The iOS medium widget: the period's tokens beside the leading providers.
    private var overview: some View {
        let source = context.layout.lockScreenSource
        let usage = context.usage(source)
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            : AnyLayout(HStackLayout(alignment: .center, spacing: 16))
        return layout {
            VStack(alignment: .leading, spacing: 2) {
                if source.scope == .recent, let client = context.state.recent?.client {
                    ActivityProviderName(providerID: client, font: .caption2.weight(.semibold), markSize: 11)
                } else {
                    ActivityCaption(title: context.tokensTitle(source))
                }
                Text(verbatim: context.exactTokensText(usage))
                    .font(.system(size: 24, weight: .semibold).monospacedDigit())
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                HStack(spacing: 8) {
                    Text(verbatim: context.costText(usage))
                        .foregroundStyle(.secondary)
                    ActivityRunningLabel(agents: context.state.agents, updatedAt: context.state.updatedAt,
                                         isStale: context.sourceIsStale(nil))
                }
                .font(.footnote.monospacedDigit())
                .lineLimit(1)
                if context.isStale { ActivityFreshness(context: context) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .leading, spacing: 8) {
                let quotas = context.distinctQuotas(limit: 2, leading: context.reading(source)?.quota)
                if quotas.isEmpty { ActivityNoQuota() }
                ForEach(Array(quotas.enumerated()), id: \.offset) { _, quota in
                    VStack(alignment: .leading, spacing: 1) {
                        HStack {
                            ActivityProviderName(providerID: quota.providerID, font: .footnote.weight(.semibold), markSize: 12)
                            Spacer(minLength: 4)
                            if context.isStale || context.quotaIsStale(quota) {
                                Text("Stale").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            }
                        }
                        ForEach(Array(quota.windows.prefix(2).enumerated()), id: \.offset) { _, window in
                            HStack(spacing: 4) {
                                Text(verbatim: "\(window.label) \(context.percentText(window, source.value))")
                                Spacer(minLength: 6)
                                if let reset = context.resetText(window) {
                                    Text(verbatim: reset).foregroundStyle(.secondary)
                                }
                            }
                            .font(.caption.monospacedDigit())
                            .lineLimit(1)
                        }
                    }
                    .opacity(context.isStale || context.quotaIsStale(quota) ? 0.5 : 1)
                    .accessibilityElement(children: .combine)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// The desktop Limits card: provider, freshness and the chosen windows.
    private var quota: some View {
        let reading = context.reading(context.layout.lockScreenSource)
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                ActivityProviderName(providerID: reading?.quota.providerID)
                if let plan = reading?.quota.planLabel, !plan.isEmpty {
                    Text(verbatim: plan)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                ActivityFreshness(context: context, source: context.layout.lockScreenSource)
            }
            ActivityWindowColumns(context: context, reading: reading)
                .opacity(context.sourceIsStale(context.layout.lockScreenSource) ? 0.5 : 1)
        }
    }
}
