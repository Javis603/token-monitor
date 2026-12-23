import SwiftUI

/// Leading region: beside the camera, so it holds only a short title.
struct ActivityExpandedLeading: View {
    let context: ActivityContext

    var body: some View {
        let source = context.layout.expandedSource
        Group {
            switch context.layout.expanded {
            case .quota:
                ActivityProviderName(providerID: context.reading(source)?.quota.providerID
                    ?? context.providerID(for: source))
            case .usage:
                if source.scope == .recent, let client = context.state.recent?.client {
                    ActivityProviderName(providerID: client, font: .caption.weight(.semibold), markSize: 13)
                } else {
                    ActivityCaption(title: context.tokensTitle(source))
                }
            case .providers:
                ActivityCaption(title: "AI limits")
            }
        }
        .padding(.leading, 6)
        .frame(maxHeight: .infinity)
    }
}

struct ActivityExpandedTrailing: View {
    let context: ActivityContext

    var body: some View {
        Group {
            switch context.layout.expanded {
            case .quota:
                if context.sourceIsStale(context.layout.expandedSource) {
                    ActivityFreshness(context: context, source: context.layout.expandedSource)
                } else if let plan = context.reading(context.layout.expandedSource)?.quota.planLabel, !plan.isEmpty {
                    Text(verbatim: plan)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            case .usage:
                if context.state.agents.incomplete == true || context.state.agents.running > 0 {
                    ActivityRunningLabel(agents: context.state.agents, updatedAt: context.state.updatedAt,
                                         isStale: context.sourceIsStale(nil))
                } else {
                    ActivityFreshness(context: context)
                }
            case .providers:
                ActivityFreshness(context: context)
            }
        }
        .padding(.trailing, 6)
        .frame(maxHeight: .infinity)
    }
}

struct ActivityExpandedBottom: View {
    let context: ActivityContext

    var body: some View {
        let source = context.layout.expandedSource
        Group {
            switch context.layout.expanded {
            case .quota:
                ActivityWindowColumns(context: context, reading: context.reading(source))
                    .opacity(context.sourceIsStale(source) ? 0.5 : 1)
            case .usage:
                usage(source)
            case .providers:
                ActivityProviderList(context: context, value: source.value)
            }
        }
        .padding(.horizontal, 6)
        .padding(.top, 4)
    }

    private func usage(_ source: ActivitySource) -> some View {
        let usage = context.usage(source)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: context.exactTokensText(usage))
                    .font(.system(size: 30, weight: .semibold).monospacedDigit())
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                Spacer(minLength: 8)
                Text(verbatim: context.costText(usage))
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            if let reading = context.reading(source) {
                HStack(spacing: 6) {
                    ActivityMark(providerID: reading.quota.providerID, size: 12)
                    Text(verbatim: reading.window.label)
                    Text(verbatim: context.percentText(reading.window, reading.value)).fontWeight(.semibold)
                    if context.sourceIsStale(source) {
                        ActivityFreshness(context: context, source: source)
                    }
                    Spacer(minLength: 6)
                    if let reset = context.resetText(reading.window) {
                        Text(verbatim: context.resetLabel(reset)).foregroundStyle(.secondary)
                    }
                }
                .font(.caption.monospacedDigit())
                .lineLimit(1)
                .opacity(context.sourceIsStale(source) ? 0.5 : 1)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// Up to three providers, each with their first two windows as thin meters.
struct ActivityProviderList: View {
    let context: ActivityContext
    let value: ActivitySource.Value

    var body: some View {
        let quotas = context.distinctQuotas(limit: 3)
        if quotas.isEmpty {
            ActivityNoQuota()
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(quotas.enumerated()), id: \.offset) { _, quota in
                    HStack(alignment: .center, spacing: 12) {
                        ActivityProviderName(providerID: quota.providerID, font: .caption.weight(.semibold), markSize: 13)
                            .frame(width: 84, alignment: .leading)
                        ForEach(Array(quota.windows.prefix(2).enumerated()), id: \.offset) { _, window in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 4) {
                                    Text(verbatim: window.label).foregroundStyle(.secondary)
                                    Text(verbatim: context.percentText(window, value)).fontWeight(.semibold)
                                }
                                .font(.caption2.monospacedDigit())
                                .lineLimit(1)
                                ActivityMeter(fraction: context.fraction(window, value),
                                              tint: ActivityPalette.quotaTint(quota.providerID), height: 4)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        if quota.windows.count < 2 {
                            Spacer(minLength: 0).frame(maxWidth: .infinity)
                        }
                    }
                    .opacity(context.isStale || context.quotaIsStale(quota) ? 0.5 : 1)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

/// The in-app stand-in for the system's expanded layout: the leading and
/// trailing regions flank the camera, the bottom region spans the width.
struct ActivityExpandedPreview: View {
    let context: ActivityContext

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                ActivityExpandedLeading(context: context)
                Spacer(minLength: 120)
                ActivityExpandedTrailing(context: context)
            }
            .frame(height: 30)
            ActivityExpandedBottom(context: context)
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
        .padding(.bottom, 16)
    }
}
