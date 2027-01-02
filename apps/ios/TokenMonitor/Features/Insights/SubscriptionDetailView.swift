import SwiftUI

struct SubscriptionDetailView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale
    let recordID: String

    var body: some View {
        let today = BillingDay.string(from: .now)
        PageList {
            if let record = store.subscriptions.document?.subscriptions.first(where: { $0.id == recordID }) {
                Section { SubscriptionRow(record: record, today: today) }
                Section {
                    if let account = account(of: record) {
                        LabeledContent("Account", value: account).privacySensitive()
                    }
                    if let plan = record.displayPlan(on: today) {
                        if let start = BillingDay.valid(plan.startDate) { LabeledContent("Start date", value: label(start)) }
                        LabeledContent("Auto renew") { Text(plan.autoRenew == false ? "Off" : "On") }
                    }
                    if let renewal = record.nextRenewal(today: today) { LabeledContent("Next renewal", value: label(renewal)) }
                    if let end = record.coverageStop { LabeledContent("Coverage ends", value: label(end)) }
                }
                if record.plans.count > 1 {
                    Section("Plan history") {
                        ForEach(Array(record.plans.enumerated().reversed()), id: \.offset) { _, plan in
                            LabeledContent {
                                Text(verbatim: plan.amountMinor.map { MetricFormatter.currency($0 / 100, code: plan.currency) } ?? "—")
                            } label: {
                                Text(verbatim: plan.planName.flatMap { $0.isEmpty ? nil : $0 } ?? record.displayName)
                                if let start = BillingDay.valid(plan.startDate) { Text(verbatim: label(start)) }
                            }
                        }
                    }
                }
                if record.isTopUp {
                    Section("Top-ups") {
                        ForEach((record.topUps ?? []).sorted { $0.date > $1.date }) { payment in
                            LabeledContent(label(payment.date), value: MetricFormatter.currency(payment.amountMinor / 100, code: record.currency))
                        }
                    }
                }
                if let note = record.note, !note.isEmpty {
                    Section("Note") { Text(verbatim: note).privacySensitive() }
                }
            }
        }
        .monospacedDigit()
        .navigationTitle("Subscription details")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func label(_ day: String) -> String { BillingDay.label(day, locale: locale) }

    private func account(of record: SharedSubscription) -> String? {
        if let name = record.customAccountName, !name.isEmpty { return name }
        if let email = record.binding?.accountEmail, !email.isEmpty {
            return preferences.masksAccountEmails ? AccountIdentity.maskEmailAddress(email) : email
        }
        return record.binding?.profileName.flatMap { $0.isEmpty ? nil : $0 }
    }
}
