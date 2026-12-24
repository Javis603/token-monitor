import SwiftUI

struct RegionSettingsView: View {
    @Environment(AppPreferences.self) private var preferences

    var body: some View {
        @Bindable var preferences = preferences
        PageForm {
            Section {
                Picker("Language", selection: $preferences.language) {
                    ForEach(AppLanguage.allCases) { languageName($0).tag($0) }
                }
                Picker("Currency", selection: $preferences.currency) {
                    ForEach(AppCurrency.allCases) { Text($0.displayName(locale: preferences.language.locale)).tag($0) }
                }
            } footer: {
                Text("Usage costs are converted from USD for display. Provider balances keep their original currency.")
            }
        }
        .navigationTitle("Language & Region")
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Languages are listed in their own names, which are never translated.
    private func languageName(_ language: AppLanguage) -> Text {
        language.nativeName.map { Text(verbatim: $0) } ?? Text("Auto (System)")
    }
}
