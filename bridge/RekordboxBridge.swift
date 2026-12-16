import AppKit
import ApplicationServices
import Foundation

struct Node { let role: String; let title: String; let value: String; let help: String }
struct Track: Encodable { let artist: String; let title: String; let positionMs: Int; let durationMs: Int; let tempo: Double; let bpm: Double; let playing: Bool }
struct Payload: Encodable { let activeDeck: String; let decks: [String: Track?]; var sampledAt: Double? = nil }
func value(_ element: AXUIElement, _ attribute: String) -> AnyObject? { var output: CFTypeRef?; return AXUIElementCopyAttributeValue(element, attribute as CFString, &output) == .success ? output : nil }
func nodes(_ root: AXUIElement) -> [Node] {
    var queue = [root], result: [Node] = []; var i = 0
    while i < queue.count && i < 5000 {
        let item = queue[i]; i += 1
        func string(_ attr: String) -> String { value(item, attr).map { String(describing: $0) } ?? "" }
        result.append(Node(role: string(kAXRoleAttribute), title: string(kAXTitleAttribute), value: string(kAXValueAttribute), help: string(kAXHelpAttribute)))
        if let children = value(item, kAXChildrenAttribute) as? [AXUIElement] { queue.append(contentsOf: children) }
    }
    return result
}
func content(_ node: Node) -> String { (node.value.isEmpty ? node.title : node.value).trimmingCharacters(in: .whitespacesAndNewlines) }
func timeMs(_ minutesSeconds: String, _ fraction: String) -> Int? {
    let parts = minutesSeconds.trimmingCharacters(in: .whitespaces).split(separator: ":")
    guard parts.count == 2, let minutes = Int(parts[0]), let seconds = Int(parts[1]), seconds < 60 else { return nil }
    let digit = Int(fraction.trimmingCharacters(in: CharacterSet(charactersIn: ". "))) ?? 0
    return (minutes * 60 + seconds) * 1000 + digit * 100
}
var previous: [String: (Int, Date)] = [:]
var active = "A"
func parse(_ raw: [Node]) -> Payload? {
    let all = raw.filter { $0.role != "AXGroup" }
    // Rekordbox 7.3.0's two-deck horizontal layout exposes each deck header
    // as siblings around its KEY SYNC control. Reject unfamiliar layouts.
    let anchors = all.indices.filter { all[$0].title == "KEY SYNC" }
    guard anchors.count == 2 else { return nil }
    let playButtons = all.indices.filter { all[$0].title == "Play/Pause" }
    var decks: [String: Track?] = [:]
    for (deckIndex, anchor) in anchors.enumerated() {
        let name = deckIndex == 0 ? "A" : "B"
        guard anchor >= 7 && anchor + 4 < all.count else { return nil }
        let title = content(all[anchor - 7]), artist = content(all[anchor - 5])
        if title == "Not Loaded." || title.isEmpty { decks[name] = nil; previous.removeValue(forKey: name); continue }
        guard !artist.isEmpty, let elapsed = timeMs(content(all[anchor + 3]), content(all[anchor + 4])),
              let remaining = timeMs(content(all[anchor + 1]).replacingOccurrences(of: "-", with: ""), content(all[anchor + 2])) else { return nil }
        let base = Double(content(all[anchor - 4])) ?? 0
        let control = deckIndex < playButtons.count ? playButtons[deckIndex] : 0
        let bpmNode = control > 0 ? all[max(0, control - 12)..<control].last(where: { $0.help.hasPrefix("Deck BPM display:") }) : nil
        let bpm = bpmNode.flatMap { Double(content($0)) } ?? base
        let now = Date(), prior = previous[name]
        let playing = prior.map { elapsed != $0.0 || now.timeIntervalSince($0.1) < 0.8 } ?? false
        if prior == nil || prior!.0 != elapsed { previous[name] = (elapsed, now) }
        decks[name] = Track(artist: artist, title: title, positionMs: elapsed, durationMs: elapsed + remaining, tempo: base > 0 ? bpm / base : 1, bpm: bpm, playing: playing)
    }
    let a = decks["A"] ?? nil, b = decks["B"] ?? nil
    if a?.playing == true && b?.playing != true { active = "A" }
    if b?.playing == true && a?.playing != true { active = "B" }
    if decks[active] == nil || decks[active]! == nil { active = a != nil ? "A" : "B" }
    return Payload(activeDeck: active, decks: ["A": a, "B": b])
}
let inspect = CommandLine.arguments.contains("--inspect")
if CommandLine.arguments.contains("--self-test") {
    func n(_ text: String = "", help: String = "") -> Node { Node(role: "", title: text, value: "", help: help) }
    var fixture = [n("Drop It Like It's Hot"), n(), n("Snoop Dogg, Pharrell Williams"), n("92.00"), n("12A"), n("BEAT SYNC"), n(), n("KEY SYNC"), n("-03:11"), n(".8"), n("01:14"), n(".2")]
    fixture += [n("Not Loaded."), n(), n(), n(), n(), n("BEAT SYNC"), n(), n("KEY SYNC"), n("-00:00"), n(".0"), n("00:00"), n(".0")]
    fixture += [n("91.54", help: "Deck BPM display:"), n("Play/Pause"), n("Play/Pause")]
    guard let result = parse(fixture), let deck = result.decks["A"] ?? nil,
          deck.title == "Drop It Like It's Hot", deck.positionMs == 74200,
          abs(deck.tempo - 0.995) < 0.0001, abs(deck.bpm - 91.54) < 0.001, (result.decks["B"] ?? nil) == nil else { fputs("Bridge parser self-test failed\n", stderr); exit(1) }
    print("Bridge parser self-test passed"); exit(0)
}
let prompt = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
guard AXIsProcessTrustedWithOptions(prompt) else { fputs("Accessibility permission is required for GΞIST Bridge. Enable it in System Settings and restart the bridge.\n", stderr); exit(2) }
while true {
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.pioneerdj.rekordboxdj").first {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        let windows = value(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let readStart = Date().timeIntervalSince1970
        let all = windows.flatMap { nodes($0) }
        let sampledAt = (readStart + Date().timeIntervalSince1970) / 2 * 1000
        if inspect {
            for (index, node) in all.enumerated() {
                let record = ["index": String(index), "role": node.role, "title": node.title, "value": node.value, "help": node.help]
                if let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]) { print(String(decoding: data, as: UTF8.self)) }
            }; exit(0)
        }
        if var payload = parse(all) { payload.sampledAt = sampledAt.rounded()
            if let data = try? JSONEncoder().encode(payload) { print(String(decoding: data, as: UTF8.self)); fflush(stdout) } }
    } else if inspect { fputs("Rekordbox is not running.\n", stderr); exit(3) }
    Thread.sleep(forTimeInterval: 0.25)
}
