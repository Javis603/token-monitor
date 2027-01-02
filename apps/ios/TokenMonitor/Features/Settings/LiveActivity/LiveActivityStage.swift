import SwiftUI

/// The swipeable preview: every surface on an iPhone drawn at true geometry.
struct LiveActivityStage: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let context: ActivityContext
    @Binding var surface: LiveActivitySurface

    private var stageAnimation: Animation? { reduceMotion ? nil : .snappy }

    /// iPhone 17 Pro portrait geometry in points. The screen renders at this
    /// width and scales to fit inside the bezel, so the island keeps its true
    /// position, size and margins.
    private enum Device {
        static let width: CGFloat = 402
        static let islandTop: CGFloat = 11
        static let islandHeight: CGFloat = 37
        static let sensorWidth: CGFloat = 96
        static let shellRadius: CGFloat = 60
        static let bezelInset: CGFloat = 7
        static let expandedInset: CGFloat = 11
    }

    var body: some View {
        VStack(spacing: 0) {
            TabView(selection: $surface.animation(stageAnimation)) {
                phone { compactPage(context) }.tag(LiveActivitySurface.compact)
                phone { minimalPage(context) }.tag(LiveActivitySurface.minimal)
                phone { expandedPage(context) }.tag(LiveActivitySurface.expanded)
                phone(dimmed: true) { lockScreenPage(context) }.tag(LiveActivitySurface.lockScreen)
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: Self.stageHeight)
            HStack(spacing: 0) {
                Button { move(-1) } label: {
                    Image(systemName: "chevron.left").frame(width: 44, height: 44)
                }.disabled(surface == .compact)
                Text(surface.title).font(.subheadline).frame(minWidth: 100)
                Button { move(1) } label: {
                    Image(systemName: "chevron.right").frame(width: 44, height: 44)
                }.disabled(surface == .lockScreen)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(surface.title))
            .accessibilityAdjustableAction { move($0 == .increment ? 1 : -1) }
        }
    }

    private func move(_ offset: Int) {
        guard let next = LiveActivitySurface(rawValue: surface.rawValue + offset) else { return }
        withAnimation(stageAnimation) { surface = next }
    }

    /// The top of an iPhone: a light outer frame, the black bezel and the
    /// screen inside it, fading into the page at the bottom.
    private func phone(dimmed: Bool = false, @ViewBuilder content: () -> some View) -> some View {
        let content = content()
        return ZStack(alignment: .top) {
            RoundedRectangle(cornerRadius: Device.shellRadius, style: .continuous)
                .fill(.black)
            GeometryReader { proxy in
                let scale = proxy.size.width / Device.width
                // Match the screen corner to the same shell curve after scaling.
                let screenRadius = (Device.shellRadius - Device.bezelInset) / scale
                ZStack(alignment: .top) {
                    LinearGradient(
                        colors: [Color(red: 0.69, green: 0.77, blue: 0.98), Color(red: 0.86, green: 0.89, blue: 0.98),
                                 Color(red: 0.96, green: 0.96, blue: 0.99)],
                        startPoint: .top, endPoint: .bottom
                    )
                    .overlay(Color.black.opacity(dimmed ? 0.18 : 0))
                    content
                        .environment(\.colorScheme, .dark)
                }
                .frame(width: Device.width, height: proxy.size.height / scale, alignment: .top)
                .clipShape(.rect(cornerRadius: screenRadius, style: .continuous))
                .scaleEffect(scale, anchor: .topLeading)
            }
            .padding(Device.bezelInset)
        }
        .overlay {
            RoundedRectangle(cornerRadius: Device.shellRadius, style: .continuous)
                .strokeBorder(Color(white: 0.84), lineWidth: 1.5)
        }
        // Only the top of the phone is shown: it runs past the stage so its
        // lower corners never appear, and fades into the page.
        .frame(height: Self.stageHeight + 120, alignment: .top)
        .frame(height: Self.stageHeight, alignment: .top)
        .clipped()
        .mask {
            LinearGradient(stops: [.init(color: .black, location: 0.81), .init(color: .clear, location: 1)],
                           startPoint: .top, endPoint: .bottom)
        }
    }

    /// Show only the phone's top: the surface and a short fade beneath it.
    private static let stageHeight: CGFloat = 202

    private func compactPage(_ context: ActivityContext) -> some View {
        HStack(spacing: 12) {
            ActivityAgentIcons(agents: context.agents)
            Color.clear.frame(width: Device.sensorWidth)
            ActivityWorkStatus(agents: context.agents, updatedAt: context.state.updatedAt, isStale: context.isStale)
        }
        .padding(.horizontal, 12)
        .frame(height: Device.islandHeight)
        .foregroundStyle(.white)
        .background(.black, in: Capsule())
        .padding(.top, Device.islandTop)
        .frame(maxHeight: .infinity, alignment: .top)
    }

    private func minimalPage(_ context: ActivityContext) -> some View {
        VStack(spacing: 18) {
            HStack(spacing: 7) {
                Capsule().fill(.black)
                    .frame(width: Device.sensorWidth + 30, height: Device.islandHeight)
                ActivityMinimalView(context: context)
                    .foregroundStyle(.white)
                    .frame(width: Device.islandHeight, height: Device.islandHeight)
                    .background(.black, in: Circle())
            }
            // The minimal bubble attaches to the right of the island.
            .offset(x: (Device.islandHeight + 7) / 2)
            .padding(.top, Device.islandTop)
            Text("Shown when another app's activity shares the island")
                .font(.system(size: 15))
                .foregroundStyle(Color.black.opacity(0.5))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }

    private func expandedPage(_ context: ActivityContext) -> some View {
        VStack(spacing: 0) {
            ActivityExpandedPreview(context: context)
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .background(.black, in: .rect(cornerRadius: 44, style: .continuous))
                .padding(.horizontal, Device.expandedInset)
                .padding(.top, Device.islandTop)
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }

    /// Just the activity, as the reference does — the clock adds height, not meaning.
    private func lockScreenPage(_ context: ActivityContext) -> some View {
        ActivityLockScreenView(context: context)
            .modifier(LockScreenGlass(tint: 0.32))
            .padding(.horizontal, 14)
            .padding(.top, 26)
            .frame(maxHeight: .infinity, alignment: .top)
    }
}
