import Testing
@testable import TokenMonitor

@MainActor
struct AppNavigationTests {
    @Test func overviewLinksResetOnlyTheRequestedTab() {
        var navigation = AppNavigation()
        navigation.paths[.sessions] = [.session(id: "previous")]
        navigation.paths[.insights] = [.attribution(.projects, .tokens), .project("other")]

        navigation.selectedTab = .sessions
        #expect(navigation.paths[.sessions] == [.session(id: "previous")])
        navigation.selectedTab = .overview
        navigation.open(.sessions)
        #expect(navigation.selectedTab == .sessions)
        #expect(navigation.paths[.sessions] == [])
        #expect(navigation.paths[.insights] == [.attribution(.projects, .tokens), .project("other")])
    }
}
