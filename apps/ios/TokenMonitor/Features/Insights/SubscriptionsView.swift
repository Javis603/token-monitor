import SwiftUI

struct SubscriptionsView: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences

    var body: some View {
        let state = store.subscriptions
        PageList {
            if let error = state.errorMessage {
                Section {
                    Label("Subscriptions unavailable", systemImage: "wifi.exclamationmark")
                    Text(error).font(.footnote).foregroundStyle(.secondary)
                    Button("Retry") { Task { await state.refresh() } }
                } footer: {
                    if state.isStale { Text("Showing the last loaded subscription records.") }
                }
            }
            if let document = state.document, !document.subscriptions.isEmpty {
                let today = BillingDay.string(from: .now)
                Section {
                    LabeledContent("Monthly equivalent") {
                        Text(document.monthlyTotalUSD(today: today).map {
                            MetricFormatter.currencyFromUSD($0, currency: preferences.currency)
                        } ?? "—").monospacedDigit()
                    }
                } footer: {
                    Text("Recurring plans are normalized by their billing interval; top-ups include this calendar month’s payments. Expired plans are excluded.")
                }
                Section {
                    ForEach(document.subscriptions) { record in
                        NavigationLink(value: AppRoute.subscription(id: record.id)) {
                            SubscriptionRow(record: record, today: today)
                        }
                    }
                } footer: {
                    Text("Manage these shared records in the Desktop app connected to this Hub.")
                }
            }
        }
        .background(DesignTokens.canvas)
        .overlay { if state.errorMessage == nil { placeholder(state) } }
        .navigationTitle("Subscriptions")
        .navigationBarTitleDisplayMode(.inline)
        .task { state.observe(revision: store.stats?.subscriptionsUpdatedAt) }
        .refreshable { await state.refresh() }
    }

    @ViewBuilder private func placeholder(_ state: SubscriptionStore) -> some View {
        if let document = state.document {
            if document.subscriptions.isEmpty {
                ContentUnavailableView("No subscriptions", systemImage: "creditcard",
                                       description: Text("Record subscriptions in the Desktop app connected to this Hub."))
            }
        } else if state.isLoading {
            LoadingSkeleton(page: .subscriptions)
        } else if state.isUnsupported {
            ContentUnavailableView("Subscriptions unavailable", systemImage: "creditcard",
                                   description: Text("This Hub does not support shared subscription records."))
        } else {
            ContentUnavailableView("Connect to a Hub", systemImage: "network",
                                   description: Text("Connect a Hub to view shared subscription records."))
        }
    }
}

struct SubscriptionPreviewSection: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let state = store.subscriptions
        PageSection("Subscriptions", route: .subscriptions) {
            if let document = state.document, !document.subscriptions.isEmpty {
                let today = BillingDay.string(from: .now)
                let monthly = document.monthlyTotalUSD(today: today)
                SurfaceCard {
                    VStack(alignment: .leading, spacing: 12) {
                        let layout = dynamicTypeSize.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                            : AnyLayout(HStackLayout())
                        layout {
                            Label("Monthly equivalent", systemImage: "creditcard")
                                .font(DesignTokens.rowTitle)
                            if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                            Text(monthly.map { MetricFormatter.currencyFromUSD($0, currency: preferences.currency) } ?? "—")
                                .font(.headline.monospacedDigit())
                        }
                        if state.isStale {
                            Text("Showing the last loaded subscription records.").font(.footnote).foregroundStyle(.secondary)
                        } else if let next = document.nextRenewal(today: today) {
                            Divider()
                            layout {
                                Text(verbatim: next.record.displayName)
                                if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                                Text("Renews \(BillingDay.label(next.date, locale: locale))")
                            }
                            .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
            } else if state.isLoading {
                SurfaceCard {
                    Label("Monthly equivalent", systemImage: "creditcard")
                        .redacted(reason: .placeholder)
                        .accessibilityLabel("Loading subscriptions")
                }
            } else if state.errorMessage != nil || state.isUnsupported {
                CardPlaceholder(title: "Subscriptions unavailable", systemImage: "creditcard")
            } else {
                CardPlaceholder(title: "No subscriptions", systemImage: "creditcard")
            }
        }
    }
}
