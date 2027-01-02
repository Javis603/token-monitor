import SwiftUI

/// macOS puts the distinct tool marks before the camera gap, never with the counters.
struct ActivityAgentIcons: View {
    let agents: ActivityState.Agents

    var body: some View {
        if agents.incomplete == true {
            ActivityUnknownWork()
        } else {
            icons
        }
    }

    private var icons: some View {
        let clients = Array(agents.clients.prefix(3))
        // Include each overlap in the measured width so the system can
        // reserve the entire group beside the camera.
        return HStack(spacing: -9) {
            ForEach(Array(clients.enumerated()), id: \.offset) { index, client in
                ActivityMark(providerID: client, size: 19)
                    .padding(1)
                    .background(.black, in: Circle())
                    .zIndex(Double(clients.count - index))
            }
            if clients.isEmpty { ActivityMark(providerID: nil, size: 19) }
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: clients.map(ClientPresentation.displayName(for:)).joined(separator: ", ")))
    }
}
