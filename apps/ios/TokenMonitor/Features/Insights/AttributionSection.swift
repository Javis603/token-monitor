import SwiftUI

enum AttributionGroup: CaseIterable {
    case tools, models, projects, devices

    var title: LocalizedStringKey {
        switch self {
        case .tools: "Tools"
        case .models: "Models"
        case .projects: "Projects"
        case .devices: "Devices"
        }
    }

    struct Reading: Identifiable {
        let id: String
        let amounts: UsageAmounts
        var name: String?
        var platform: String?
    }

    /// Rank the selected measure, keeping missing prices distinct from reported zeros.
    func readings(in usage: UsagePeriod, metric: UsageMetric, period: UsagePeriodKey,
                  devices: [DeviceSnapshot], preview: Bool) -> [Reading] {
        var rows: [Reading] = []
        func before(_ lhs: Reading, _ rhs: Reading) -> Bool {
            let left = lhs.amounts.value(metric) ?? -1
            let right = rhs.amounts.value(metric) ?? -1
            return left == right ? lhs.id < rhs.id : left > right
        }

        func add(_ row: Reading) {
            guard preview else { rows.append(row); return }
            guard let value = row.amounts.value(metric), value.isFinite,
                  value > 0 || (value == 0 && metric == .cost && (row.amounts.tokens ?? 0) > 0) else { return }
            // Avoid sorting a paged all-time project list just to show its first four.
            let index = rows.firstIndex { before(row, $0) } ?? rows.count
            if index < 4 {
                rows.insert(row, at: index)
                if rows.count > 4 { rows.removeLast() }
            }
        }

        switch self {
        case .tools, .models:
            let tokens = self == .tools ? usage.clients : usage.models
            let costs = self == .tools ? usage.clientCosts : usage.modelCosts
            let unpriced = self == .tools ? usage.clientUnpricedTokens : usage.modelUnpricedTokens
            let ids = Set((tokens ?? [:]).keys).union((costs ?? [:]).keys)
            for id in ids {
                let amounts = UsageAmounts(tokens: tokens?[id], cost: costs?[id], unpriced: unpriced?[id] ?? 0)
                add(Reading(id: id, amounts: amounts))
            }
        case .projects:
            for (id, project) in usage.projects ?? [:] {
                add(Reading(id: id, amounts: project.amounts, name: project.label))
            }
        case .devices:
            for device in devices {
                add(Reading(id: device.id, amounts: device.period(period).amounts,
                            name: device.displayName, platform: device.platform))
            }
        }
        return preview ? rows : rows.sorted(by: before)
    }
}

struct AttributionSection: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    @State private var group = AttributionGroup.tools
    @State private var metric = UsageMetric.tokens

    var body: some View {
        let usage = store.currentPeriod
        let devices = group == .devices ? store.usageDevices(for: store.selectedPeriod) : []
        let rows = group.readings(in: usage, metric: metric, period: store.selectedPeriod, devices: devices, preview: true)
        PageSection {
            SectionHeader(title: "Attribution", route: .attribution(group, metric)) { Text("View all") }
        } content: {
            SurfaceCard {
                VStack(alignment: .leading, spacing: 14) {
                    controls
                    if rows.isEmpty {
                        Label("No breakdown available", systemImage: "chart.bar.xaxis")
                            .font(.subheadline).foregroundStyle(.secondary)
                    } else {
                        let total = metric == .tokens ? usage.totalTokens : usage.costUsd
                        let partial = metric == .cost && (usage.unpricedTokens ?? 0) > 0
                        ForEach(rows) { row in
                            reading(row, total: partial ? nil : total)
                        }
                    }
                    if group == .projects, store.projectDetailsIncomplete {
                        Text("Project details may be incomplete.").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .task(id: group == .projects ? store.projectRevisions : [:]) {
            if group == .projects { await store.loadProjectPages() }
        }
    }

    private var controls: some View {
        @Bindable var store = store
        let picker = Picker("Attribution", selection: $group) {
            ForEach(AttributionGroup.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        return VStack(alignment: .leading, spacing: 10) {
            if dynamicTypeSize.isAccessibilitySize {
                picker.pickerStyle(.menu)
            } else {
                picker.pickerStyle(.segmented)
            }
            HStack {
                Picker("Period", selection: $store.selectedPeriod) {
                    ForEach(UsagePeriodKey.allCases) { Text($0.title).tag($0) }
                }
                .pickerStyle(.menu)
                .labelsHidden()
                .tint(.primary)
                Spacer(minLength: 6)
                UsageMetricPicker(metric: $metric)
            }
        }
        .sensoryFeedback(.selection, trigger: group)
    }

    private func reading(_ row: AttributionGroup.Reading, total: Double?) -> some View {
        let kind: BreakdownKind = group == .models ? .model : .tool
        let label = row.name ?? kind.displayName(for: row.id)
        let color = row.name == nil ? kind.color(for: row.id) : DesignTokens.usage
        let value = row.amounts.value(metric)
        let showShare = (total ?? 0) > 0 && (value ?? 0) <= (total ?? 0) && (metric == .tokens || row.amounts.unpriced == 0)
        let layout = dynamicTypeSize > .xLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 8))
        return VStack(spacing: 7) {
            layout {
                HStack(spacing: 8) {
                    Group {
                        switch group {
                        case .tools, .models: BrandMark(asset: kind.assetName(for: row.id))
                        case .projects: Image(systemName: "folder")
                        case .devices: DeviceMark(platform: row.platform)
                        }
                    }
                    .frame(width: 18, height: 18)
                    .accessibilityHidden(true)
                    Text(verbatim: label).font(DesignTokens.rowTitle).lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 10) {
                    if showShare, let total, let value {
                        Text(MetricFormatter.percent(value / total * 100))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Text(verbatim: amount(row)).font(DesignTokens.rowValue)
                        .accessibilityLabel(Text(verbatim: amount(row, spokenIn: locale)))
                }
                .monospacedDigit()
                .fixedSize(horizontal: !dynamicTypeSize.isAccessibilitySize, vertical: false)
            }
            if showShare, let total {
                UsageMeter(value: value, maximum: total, color: color)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func amount(_ row: AttributionGroup.Reading, spokenIn locale: Locale? = nil) -> String {
        if metric == .tokens, let tokens = row.amounts.tokens {
            return locale == nil ? MetricFormatter.tokens(tokens) : MetricFormatter.exactTokens(tokens)
        }
        return MetricFormatter.historyCostFromUSD(row.amounts.cost, unpricedTokens: row.amounts.unpriced,
                                                  currency: preferences.currency, spokenIn: locale)
    }
}
