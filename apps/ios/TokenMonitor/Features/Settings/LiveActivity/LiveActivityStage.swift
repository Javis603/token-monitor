import SwiftUI

/// The swipeable preview: every surface on an iPhone drawn at true geometry.
/// Tapping a side of the compact island selects that slot.
struct LiveActivityStage: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let context: ActivityContext
    @Binding var layout: LiveActivityLayout
    @Binding var surface: LiveActivitySurface
    @Binding var slot: LiveActivitySlot
    let onEdit: () -> Void

    private var stageAnimation: Animation? { reduceMotion ? nil : .snappy }
    private var canEdit: Bool { layout.sourceNeeds(for: surface, slot: slot).any }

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
        VStack(spacing: 14) {
            TabView(selection: $surface.animation(stageAnimation)) {
                phone { compactPage(context) }.tag(LiveActivitySurface.compact)
                phone { minimalPage(context) }.tag(LiveActivitySurface.minimal)
                phone { expandedPage(context) }.tag(LiveActivitySurface.expanded)
                phone(dimmed: true) { lockScreenPage(context) }.tag(LiveActivitySurface.lockScreen)
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: Self.stageHeight)
            HStack(spacing: 6) {
                ForEach(LiveActivitySurface.allCases) { item in
                    Capsule()
                        .fill(item == surface ? Color.primary : Color.secondary.opacity(0.3))
                        .frame(width: item == surface ? 18 : 6, height: 6)
                        .onTapGesture { withAnimation(stageAnimation) { surface = item } }
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(surface.title))
            .accessibilityAdjustableAction { direction in
                let next = surface.rawValue + (direction == .increment ? 1 : -1)
                if let value = LiveActivitySurface(rawValue: next) { withAnimation(stageAnimation) { surface = value } }
            }
        }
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
            LinearGradient(stops: [.init(color: .black, location: 0.62), .init(color: .clear, location: 1)],
                           startPoint: .top, endPoint: .bottom)
        }
    }

    /// Show only the phone's top: the surface and a short fade beneath it.
    private static let stageHeight: CGFloat = 190

    private func compactPage(_ context: ActivityContext) -> some View {
        VStack(spacing: 18) {
            compactIsland(context)
                .padding(.top, Device.islandTop)
            if layout.mode == .custom && layout[slot].style != .none {
                editPill(deletes: true)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }

    private func compactIsland(_ context: ActivityContext) -> some View {
        HStack(spacing: 0) {
            if layout.mode == .automatic {
                ActivityCompactItemView(context: context, slot: context.layout.compactLeading).padding(.horizontal, 12)
                Color.clear.frame(width: Device.sensorWidth)
                ActivityCompactItemView(context: context, slot: context.layout.compactTrailing).padding(.horizontal, 12)
            } else {
                slotButton(.leading, context: context)
                Color.clear.frame(width: Device.sensorWidth)
                slotButton(.trailing, context: context)
            }
        }
        .frame(height: Device.islandHeight)
        .foregroundStyle(.white)
        .background(.black, in: Capsule())
        .overlay(alignment: slot == .leading ? .leading : .trailing) {
            if layout.mode == .custom {
                SlotArc(trailing: slot == .trailing, islandHeight: Device.islandHeight)
            }
        }
        .animation(stageAnimation, value: slot)
    }

    /// One side of the island: its reading, or a plus while empty.
    private func slotButton(_ target: LiveActivitySlot, context: ActivityContext) -> some View {
        let item = context.layout[target]
        return Button {
            withAnimation(stageAnimation) { slot = target }
        } label: {
            Group {
                if item.style == .none {
                    Image(systemName: "plus")
                        .font(.system(size: 17, weight: .light))
                        .foregroundStyle(.white.opacity(0.85))
                } else {
                    ActivityCompactItemView(context: context, slot: item)
                }
            }
            .padding(.leading, target == .leading ? 11 : 4)
            .padding(.trailing, target == .leading ? 4 : 13)
            .frame(minWidth: 40, maxHeight: .infinity)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(target == .leading ? "Left" : "Right"))
        .accessibilityAddTraits(slot == target ? .isSelected : [])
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

    /// The glass "Edit | Delete" capsule floating under the island.
    private func editPill(deletes: Bool) -> some View {
        HStack(spacing: 0) {
            Button("Edit") { onEdit() }
                .disabled(!canEdit)
                .opacity(canEdit ? 1 : 0.45)
            if deletes {
                Rectangle().fill(.white.opacity(0.35)).frame(width: 1, height: 16)
                    .padding(.horizontal, 14)
                Button("Delete") {
                    withAnimation(stageAnimation) { layout[slot].style = .none }
                }
            }
        }
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 26)
        .frame(height: 46)
        .background(Color(white: 0.32).opacity(0.62), in: Capsule())
        .background(.ultraThinMaterial, in: Capsule())
        .buttonStyle(.plain)
    }
}

/// A thin arc hugging the selected end of the island, as in the reference.
private struct SlotArc: View {
    let trailing: Bool
    let islandHeight: CGFloat

    var body: some View {
        let radius = islandHeight / 2 + 6
        Circle()
            // Bottom quadrant toward the selected end: 3 o'clock is 0, 6 o'clock 0.25.
            .trim(from: trailing ? 0.07 : 0.28, to: trailing ? 0.22 : 0.43)
            .stroke(Color.black, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
            .frame(width: radius * 2, height: radius * 2)
            .offset(x: trailing ? 6 : -6)
            .accessibilityHidden(true)
    }
}
