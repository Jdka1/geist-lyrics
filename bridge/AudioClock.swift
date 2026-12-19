import AppKit
import CoreAudio
import Foundation

// GΞIST audio clock. Reports Rekordbox's output-device latency and the kick onsets in the audio
// Rekordbox actually plays, read through a private Core Audio process tap (macOS 14.2+). Samples
// only feed the onset detector: nothing is recorded, stored or sent. One JSON object per line.

// MARK: Core Audio property helpers

func addr(_ s: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress { AudioObjectPropertyAddress(mSelector: s, mScope: scope, mElement: kAudioObjectPropertyElementMain) }
func u32(_ obj: AudioObjectID, _ s: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> UInt32? { var a = addr(s, scope); var v: UInt32 = 0; var size = UInt32(4); return AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr ? v : nil }
func f64(_ obj: AudioObjectID, _ s: AudioObjectPropertySelector) -> Double? { var a = addr(s); var v: Float64 = 0; var size = UInt32(8); return AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr ? v : nil }
func ids(_ obj: AudioObjectID, _ s: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> [AudioObjectID] {
    var a = addr(s, scope); var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(obj, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
    var out = [AudioObjectID](repeating: 0, count: Int(size) / 4)
    return AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &out) == noErr ? Array(out.prefix(Int(size) / 4)) : []
}
func str(_ obj: AudioObjectID, _ s: AudioObjectPropertySelector) -> String {
    var a = addr(s); var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size); var out: Unmanaged<CFString>?
    let status = withUnsafeMutablePointer(to: &out) { AudioObjectGetPropertyData(obj, &a, 0, nil, &size, $0) }
    return status == noErr ? (out?.takeRetainedValue() as String? ?? "") : ""
}
let system = AudioObjectID(kAudioObjectSystemObject)
func statusText(_ s: OSStatus) -> String {
    let b = [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: UInt32(bitPattern: s) >> UInt32($0)) }
    return b.allSatisfy({ $0 >= 32 && $0 < 127 }) ? "OSStatus \(s) '\(String(decoding: b, as: UTF8.self))'" : "OSStatus \(s)"
}

// MARK: Host clock

let nsPerTick: Double = { var t = mach_timebase_info_data_t(); mach_timebase_info(&t); return Double(t.numer) / Double(t.denom) }()
func hostNs(_ ticks: UInt64) -> Double { Double(ticks) * nsPerTick }
func nsPerFrame(_ t: AudioTimeStamp, _ rate: Double) -> Double {
    let scalar = t.mFlags.contains(.rateScalarValid) && t.mRateScalar > 0.9 && t.mRateScalar < 1.1 ? t.mRateScalar : 1
    return 1e9 / rate * scalar
}
// Pairs mach_absolute_time with the wall clock (tightest of five reads) so tap times become epoch ms.
// Re-sampled every second, so NTP slews never accumulate.
var clockHostNs = 0.0, clockEpochMs = 0.0
func syncClock() {
    var best = UInt64.max
    for _ in 0..<5 {
        let a = mach_absolute_time(); var ts = timespec(); clock_gettime(CLOCK_REALTIME, &ts); let b = mach_absolute_time()
        if b - a < best { best = b - a; clockHostNs = hostNs(a + (b - a) / 2); clockEpochMs = Double(ts.tv_sec) * 1000 + Double(ts.tv_nsec) / 1e6 }
    }
}
func epochMs(_ ns: Double) -> Double { clockEpochMs + (ns - clockHostNs) / 1e6 }
func nowMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded()) }

// MARK: Onset detector

// RBJ low-pass biquad in Double, transposed direct form II.
struct Biquad {
    let b0, b1, b2, a1, a2: Double
    var z1 = 0.0, z2 = 0.0
    init(lowPass f: Double, q: Double, rate: Double) {
        let w = 2 * Double.pi * f / rate, alpha = sin(w) / (2 * q), c = cos(w), a0 = 1 + alpha
        b0 = (1 - c) / 2 / a0; b1 = (1 - c) / a0; b2 = b0; a1 = -2 * c / a0; a2 = (1 - alpha) / a0
    }
    mutating func run(_ x: Double) -> Double { let y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return y }
    func phase(_ w: Double) -> Double {
        atan2(-b1 * sin(w) - b2 * sin(2 * w), b0 + b1 * cos(w) + b2 * cos(2 * w)) - atan2(-a1 * sin(w) - a2 * sin(2 * w), 1 + a1 * cos(w) + a2 * cos(2 * w))
    }
    // Group delay in samples: the slope of the phase response.
    func groupDelay(_ f: Double, _ rate: Double) -> Double { let w = 2 * Double.pi * f / rate, d = 1e-4; return -(phase(w + d) - phase(w - d)) / (2 * d) }
}

// Kick onsets: mono -> two 150 Hz Butterworth biquads -> ~1 ms energy hops -> centred 5-hop
// smoothing -> dB rise detection. Hop energy is y² + (y'/ω₀)², not y²: a 50 Hz kick's y² falls to
// zero every 10 ms, so plain per-millisecond energy ripples by tens of dB and fakes onsets.
final class OnsetDetector {
    static let mask = 511
    let rate: Double, hop: Int, hopMs: Double, delaySamples: Double
    private let w0: Double
    private var lp1: Biquad, lp2: Biquad
    private var y1 = 0.0, y2 = 0.0, acc = 0.0, accN = 0, k = 0
    private var energy = [Double](repeating: 0, count: 512), level = [Double](repeating: -120, count: 512), amp = [Double](repeating: 0, count: 512)
    private var blockMax = [Double](repeating: -120, count: 40), block = -1 // 2 s peak as 40 x 50 ms maxima
    private var rising = false, riseBase = 0.0, riseBaseHop = 0, peakL = -120.0, peakHop = 0
    private var quietUntil = 50 // warm-up, then refractory, in hops
    var onOnset: (Double, Double) -> Void = { _, _ in } // (input sample position, strength)
    init(rate: Double) {
        self.rate = rate; hop = max(1, Int((rate / 1000).rounded())); hopMs = Double(hop) / rate * 1000
        lp1 = Biquad(lowPass: 150, q: 0.7071, rate: rate); lp2 = lp1
        delaySamples = 2 * lp1.groupDelay(50, rate) // ~3.2 ms at kick fundamentals
        w0 = 2 * Double.pi * 60 / rate
    }
    func process(_ x: UnsafePointer<Float>, _ n: Int) {
        for i in 0..<n {
            let y = lp2.run(lp1.run(Double(x[i])))
            let d = (y - y2) / (2 * w0) // central difference: quadrature for the previous sample
            acc += y1 * y1 + d * d; accN += 1
            y2 = y1; y1 = y
            if accN == hop { pushHop(acc / Double(hop)); acc = 0; accN = 0 }
        }
    }
    private func pushHop(_ e: Double) {
        let m = OnsetDetector.mask
        energy[k & m] = e
        if k >= 4 {
            let j = k - 2 // centred smoothing runs two hops behind, so it adds no delay
            var s = 0.0; for i in (k - 4)...k { s += energy[i & m] }
            let l = 10 * log10(s / 5 + 1e-12)
            level[j & m] = l
            amp[(k - 1) & m] = sqrt((energy[(k - 2) & m] + energy[(k - 1) & m] + energy[k & m]) / 3)
            if j / 50 != block { block = j / 50; blockMax[block % 40] = -120 }
            blockMax[block % 40] = max(blockMax[block % 40], l)
            detect(j, l)
        }
        k += 1
    }
    private func detect(_ j: Int, _ l: Double) {
        let m = OnsetDetector.mask
        if !rising {
            guard j >= quietUntil, l > -60 else { return }
            var base = Double.infinity, baseHop = j
            for i in (j - 10)..<j where level[i & m] < base { base = level[i & m]; baseHop = i }
            if l - base >= 6 { rising = true; riseBase = base; riseBaseHop = baseHop; peakL = l; peakHop = j }
            return
        }
        if l > peakL { peakL = l; peakHop = j }
        if l < peakL - 2 || j - peakHop >= 5 || j - riseBaseHop >= 40 { rising = false; finish(j) }
    }
    private func finish(_ j: Int) {
        let m = OnsetDetector.mask
        let recent = blockMax.max() ?? peakL
        guard peakL > -60, recent - peakL <= 15 else { return }
        // Time: centroid of the rising amplitude slope. On a clean rise it is the steepest point; when
        // a kick rises in two steps (its start phase, or a bassline under it) it moves smoothly instead
        // of jumping ~3 ms between the two steps as a single steepest hop would.
        var sw = 0.0, st = 0.0
        for i in (riseBaseHop - 3)...min(peakHop + 1, j) { let d = amp[(i + 1) & m] - amp[(i - 1) & m]; if d > 0 { sw += d; st += d * Double(i) } }
        guard sw > 0 else { return }
        let t = st / sw
        // Strength: sharpness (10-90 % rise time of the smoothed level, 5 ms = 1) x rise depth x
        // closeness to the 2 s peak. Slow swells and basslines rise over 20+ ms and score ~0.2.
        func la(_ i: Int) -> Double { pow(10, level[i & m] / 20) }
        var ib = riseBaseHop, aBase = la(ib)
        for i in (riseBaseHop - 2)...peakHop where la(i) < aBase { aBase = la(i); ib = i }
        let span = la(peakHop) - aBase
        guard span > 0 else { return }
        func cross(_ f: Double) -> Double {
            let target = aBase + f * span; var i = ib
            while i < peakHop && la(i + 1) < target { i += 1 }
            let a0 = la(i), a1 = la(i + 1)
            return Double(i) + (a1 > a0 ? min(1, max(0, (target - a0) / (a1 - a0))) : 0)
        }
        let riseMs = max(0.5, (cross(0.9) - cross(0.1)) * hopMs)
        let strength = min(3, max(0, 5 / riseMs * min(1, (peakL - riseBase) / 12) * min(1, max(0, 1 - (recent - peakL) / 20))))
        quietUntil = Int(t.rounded()) + Int((strength >= 0.4 ? 120 : 30) / hopMs) // weak swells must not mask the next kick
        // Hop h holds quadrature samples h*hop-1 ..< (h+1)*hop-1 (the difference lags one sample).
        onOnset(t * Double(hop) + Double(hop - 1) / 2 - 1 - delaySamples, strength)
    }
}

// MARK: Tap processing

// Mixes tap buffers to mono for the detector and maps detector sample positions to host time via the
// buffers' input timestamps. Runs on the IO queue; the main thread reads results under the lock.
final class TapProcessor {
    let rate: Double, detector: OnsetDetector
    static let defaultMinStrength = 0.2 // slow swells score ~0.2, typical kicks ~1
    var skipBuffers = 0, minStrength = TapProcessor.defaultMinStrength
    private let mono = UnsafeMutablePointer<Float>.allocate(capacity: 4096)
    private var frame: Int64 = 0, anchors = 0
    private var anchorFrame = [Int64](repeating: 0, count: 64), anchorNs = [Double](repeating: 0, count: 64), anchorStep = [Double](repeating: 0, count: 64)
    private let lock = NSLock()
    private var pending: [(Double, Double)] = [], lastCallbackNs = 0.0, lastSoundNs = 0.0
    init(rate: Double) {
        self.rate = rate; detector = OnsetDetector(rate: rate); pending.reserveCapacity(256)
        detector.onOnset = { [unowned self] position, strength in self.found(position, strength) }
    }
    deinit { mono.deallocate() }
    func ingest(_ abl: UnsafePointer<AudioBufferList>, _ time: UnsafePointer<AudioTimeStamp>) {
        let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: abl))
        var frames = 0, channels = 0
        for i in stride(from: skipBuffers, to: list.count, by: 1) where list[i].mData != nil && list[i].mNumberChannels > 0 {
            channels += Int(list[i].mNumberChannels); frames = max(frames, Int(list[i].mDataByteSize) / (4 * Int(list[i].mNumberChannels)))
        }
        let now = hostNs(mach_absolute_time()), t = time.pointee, step = nsPerFrame(t, rate)
        let last = (anchors - 1) & 63, start: Double
        if t.mFlags.contains(.hostTimeValid) { start = hostNs(t.mHostTime) }
        else if anchors > 0 { start = anchorNs[last] + Double(frame - anchorFrame[last]) * anchorStep[last] }
        else { start = now - Double(frames) * step }
        anchorFrame[anchors & 63] = frame; anchorNs[anchors & 63] = start; anchorStep[anchors & 63] = step; anchors += 1
        var sound = false, done = 0
        while channels > 0 && done < frames {
            let n = min(4096, frames - done)
            mono.update(repeating: 0, count: n)
            for i in stride(from: skipBuffers, to: list.count, by: 1) {
                let b = list[i], ch = Int(b.mNumberChannels)
                guard ch > 0, let p = b.mData?.assumingMemoryBound(to: Float.self) else { continue }
                for f in 0..<min(n, max(0, Int(b.mDataByteSize) / (4 * ch) - done)) {
                    var s: Float = 0; for c in 0..<ch { s += p[(done + f) * ch + c] }; mono[f] += s
                }
            }
            let gain = 1 / Float(channels)
            for f in 0..<n { mono[f] *= gain; if mono[f] != 0 { sound = true } }
            detector.process(mono, n)
            frame += Int64(n); done += n
        }
        lock.lock(); lastCallbackNs = now; if sound { lastSoundNs = start + Double(frames) * step }; lock.unlock()
    }
    // Onsets are found tens of ms after they happen, so use the newest buffer that starts before one.
    private func found(_ position: Double, _ strength: Double) {
        guard strength >= minStrength, position >= 0 else { return }
        var a = (anchors - 1) & 63
        for back in 0..<min(anchors, 64) { a = (anchors - 1 - back) & 63; if Double(anchorFrame[a]) <= position { break } }
        let ns = anchorNs[a] + (position - Double(anchorFrame[a])) * anchorStep[a]
        lock.lock(); if pending.count < 256 { pending.append((ns, strength)) }; lock.unlock()
    }
    func drain() -> [(Double, Double)] { lock.lock(); defer { lock.unlock() }; let out = pending; pending.removeAll(keepingCapacity: true); return out }
    func times() -> (callback: Double, sound: Double) { lock.lock(); defer { lock.unlock() }; return (lastCallbackNs, lastSoundNs) }
}

// MARK: Devices

struct OutputInfo {
    let device: AudioObjectID, name: String, uid: String, transport: String, rate: Double
    let latency: UInt32, streamLatency: UInt32, safety: UInt32, buffer: UInt32
    var presentationMs: Double { (Double(latency) + Double(streamLatency)) / rate * 1000 }
}
func transportName(_ t: UInt32) -> String {
    switch t {
    case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: return "bluetooth"
    case kAudioDeviceTransportTypeBuiltIn: return "builtin"
    case kAudioDeviceTransportTypeUSB: return "usb"
    case kAudioDeviceTransportTypeAggregate, kAudioDeviceTransportTypeAutoAggregate: return "aggregate"
    case kAudioDeviceTransportTypeVirtual: return "virtual"
    default: return "other"
    }
}
func outputInfo(_ d: AudioObjectID) -> OutputInfo? {
    guard d != 0, let rate = f64(d, kAudioDevicePropertyNominalSampleRate), rate > 0 else { return nil }
    let out = kAudioObjectPropertyScopeOutput, stream = ids(d, kAudioDevicePropertyStreams, out).first
    return OutputInfo(device: d, name: str(d, kAudioObjectPropertyName), uid: str(d, kAudioDevicePropertyDeviceUID), transport: transportName(u32(d, kAudioDevicePropertyTransportType) ?? 0), rate: rate,
                      latency: u32(d, kAudioDevicePropertyLatency, out) ?? 0, streamLatency: stream.flatMap { u32($0, kAudioStreamPropertyLatency) } ?? 0,
                      safety: u32(d, kAudioDevicePropertySafetyOffset, out) ?? 0, buffer: u32(d, kAudioDevicePropertyBufferFrameSize, out) ?? 0)
}
func defaultOutputDevice() -> AudioObjectID { ids(system, kAudioHardwarePropertyDefaultOutputDevice).first ?? 0 }
func processObject(_ pid: pid_t) -> AudioObjectID {
    var a = addr(kAudioHardwarePropertyTranslatePIDToProcessObject), q = pid, out = AudioObjectID(kAudioObjectUnknown), size = UInt32(4)
    return AudioObjectGetPropertyData(system, &a, UInt32(MemoryLayout<pid_t>.size), &q, &size, &out) == noErr ? out : 0
}
// Rekordbox's own output device; the system default is only a labelled fallback ("source").
struct Discovery { var pid: pid_t?; var process: AudioObjectID = 0; var info: OutputInfo?; var source = "default" }
func discover() -> Discovery {
    var r = Discovery()
    r.pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.pioneerdj.rekordboxdj").first(where: { !$0.isTerminated })?.processIdentifier
    guard let pid = r.pid else { return r }
    r.process = processObject(pid)
    var device = r.process != 0 ? (ids(r.process, kAudioProcessPropertyDevices, kAudioObjectPropertyScopeOutput).first ?? 0) : 0
    if device != 0 { r.source = "rekordbox" } else { device = defaultOutputDevice() }
    r.info = outputInfo(device)
    return r
}

// MARK: Tap session

// A private tap on one process plus a private aggregate device clocked by the output device, so tap
// timestamps share that device's clock. Destroyed in reverse order; private objects never show in
// Audio MIDI Setup and die with the process even if teardown is skipped.
@available(macOS 14.2, *)
final class TapSession {
    struct Failure: Error { let detail: String }
    private(set) var tap = AudioObjectID(kAudioObjectUnknown), aggregate = AudioObjectID(kAudioObjectUnknown)
    private var ioProc: AudioDeviceIOProcID?
    private(set) var rate = 0.0, skipBuffers = 0, note = ""
    init(process: AudioObjectID, output: OutputInfo, muted: Bool, name: String) throws {
        let description = CATapDescription(stereoMixdownOfProcesses: [process])
        description.name = name; description.isPrivate = true; description.muteBehavior = muted ? .muted : .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tap), "create tap")
        let tapUID = str(tap, kAudioTapPropertyUID)
        var format = AudioStreamBasicDescription(), a = addr(kAudioTapPropertyFormat), size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try check(AudioObjectGetPropertyData(tap, &a, 0, nil, &size, &format), "read tap format")
        guard format.mFormatID == kAudioFormatLinearPCM, format.mFormatFlags & kAudioFormatFlagIsFloat != 0, format.mBitsPerChannel == 32 else {
            destroy(); throw Failure(detail: "tap format is not Float32 (bits \(format.mBitsPerChannel), flags \(format.mFormatFlags))")
        }
        let config: [String: Any] = [
            kAudioAggregateDeviceNameKey: name, kAudioAggregateDeviceUIDKey: "local.geistlyrics.audio." + UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true, kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceMainSubDeviceKey: output.uid, kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: output.uid]],
            kAudioAggregateDeviceTapAutoStartKey: true, kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: tapUID, kAudioSubTapDriftCompensationKey: true]],
        ]
        try check(AudioHardwareCreateAggregateDevice(config as CFDictionary, &aggregate), "create aggregate")
        // IO buffers run at the aggregate's rate, so time frames with it, not the tap format's.
        rate = f64(aggregate, kAudioDevicePropertyNominalSampleRate) ?? format.mSampleRate
        // Input streams of the output device itself (rare) come before the tap's stream.
        skipBuffers = ids(output.device, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).count
        let aggregateInputs = ids(aggregate, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).count
        if aggregateInputs != skipBuffers + 1 { note += "aggregate has \(aggregateInputs) input streams, expected \(skipBuffers + 1); " }
        if abs(format.mSampleRate - rate) > 0.5 { note += "tap \(Int(format.mSampleRate)) Hz resampled to \(Int(rate)) Hz; " }
    }
    func start(queue: DispatchQueue, _ block: @escaping AudioDeviceIOBlock) throws {
        try check(AudioDeviceCreateIOProcIDWithBlock(&ioProc, aggregate, queue, block), "create IO proc")
        try check(AudioDeviceStart(aggregate, ioProc), "start aggregate")
    }
    deinit { destroy() }
    func destroy() {
        if aggregate != kAudioObjectUnknown {
            if let p = ioProc { AudioDeviceStop(aggregate, p); AudioDeviceDestroyIOProcID(aggregate, p); ioProc = nil }
            AudioHardwareDestroyAggregateDevice(aggregate); aggregate = kAudioObjectUnknown
        }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap); tap = kAudioObjectUnknown }
    }
    private func check(_ status: OSStatus, _ step: String) throws { if status != noErr { destroy(); throw Failure(detail: "\(step) failed: \(statusText(status))") } }
}

// MARK: Output

// Launched by run-bridge.sh through LaunchServices (so macOS asks for System Audio Recording for this
// app, not the terminal), the helper posts each line to the server. Without --port it prints them.
let postURL: URL? = CommandLine.arguments.firstIndex(of: "--port").flatMap { i in i + 1 < CommandLine.arguments.count ? URL(string: "http://127.0.0.1:\(CommandLine.arguments[i + 1])/api/audio") : nil }
let postSession: URLSession = { let c = URLSessionConfiguration.ephemeral; c.timeoutIntervalForRequest = 2; return URLSession(configuration: c) }()
var lastLogged = ""
func emit(_ line: String) {
    guard let url = postURL else { print(line); if fflush(stdout) != 0 { shutdown() }; return } // EPIPE: the reader is gone
    var request = URLRequest(url: url); request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type"); request.httpBody = Data(line.utf8)
    postSession.dataTask(with: request).resume()
    // Log status changes (not onsets or timestamps) for diagnosis.
    let key = line.replacingOccurrences(of: #""(sentAt|silentMs)":\d+"#, with: "", options: .regularExpression)
    if line.contains("\"tap\"") && key != lastLogged { lastLogged = key; print(line); fflush(stdout) }
}
// JSON string, truncated to a UTF-8 byte budget so every line stays short.
func json(_ s: String, _ maxBytes: Int) -> String {
    var out = "\"", used = 0
    for c in s.unicodeScalars {
        let piece: String
        switch c {
        case "\"": piece = "\\\""
        case "\\": piece = "\\\\"
        case _ where c.value < 0x20: piece = String(format: "\\u%04x", c.value)
        default: piece = String(c)
        }
        used += piece.utf8.count; if used > maxBytes { break }
        out += piece
    }
    return out + "\""
}
func number(_ v: Double) -> String { v == v.rounded() && abs(v) < 1e15 ? String(Int64(v)) : String(format: "%.1f", v) }
func statusLine(_ found: Discovery, state: String, silentMs: Int, detail: String, calibration: String = "null") -> String {
    let output = found.info.map { o in
        "{\"device\":\(json(o.name, 40)),\"source\":\"\(found.source)\",\"transport\":\"\(o.transport)\",\"sampleRate\":\(number(o.rate)),\"latencyFrames\":\(o.latency),"
            + "\"streamLatencyFrames\":\(o.streamLatency),\"safetyOffsetFrames\":\(o.safety),\"bufferFrames\":\(o.buffer),\"presentationMs\":\(String(format: "%.1f", o.presentationMs))}"
    } ?? "null"
    return "{\"type\":\"audio\",\"sentAt\":\(nowMs()),\"output\":\(output),\"tap\":{\"state\":\"\(state)\",\"silentMs\":\(silentMs),\"detail\":\(json(detail, 72))},\"calibration\":\(calibration),\"onsets\":[]}"
}
// Onset times go out on the output device's clock (tap time minus the calibrated tap offset): the
// moment the kick entered the device, which the browser turns into when it is heard.
func onsetLines(_ onsets: [(Double, Double)], offsetMs: Double = 0) -> [String] {
    stride(from: 0, to: onsets.count, by: 14).map { i in
        "{\"type\":\"audio\",\"sentAt\":\(nowMs()),\"onsets\":[" + onsets[i..<min(i + 14, onsets.count)].map { String(format: "[%.1f,%.2f]", epochMs($0.0) - offsetMs, $0.1) }.joined(separator: ",") + "]}"
    }
}

// MARK: Run loop (default mode)

var session: AnyObject? // TapSession, typed loosely so this file still loads before macOS 14.2
var processor: TapProcessor?
var sessionKey = "", failedKey = "", sessionStartNs = 0.0, lastAttemptNs = 0.0
var tapState = "starting", tapDetail = "", sessionNote = ""
let ioQueue = DispatchQueue(label: "local.geistlyrics.audio.io", qos: .userInteractive)
let parentPid = getppid()
// The bridge script's pid when launched through LaunchServices (whose parent is always launchd).
let watchedPid: pid_t? = CommandLine.arguments.firstIndex(of: "--parent").flatMap { i in i + 1 < CommandLine.arguments.count ? pid_t(CommandLine.arguments[i + 1]) : nil }
// Tap offsets measured per output route ("uid rate latency"); onsets wait until theirs is known.
var offsets: [String: Double] = [:], calibrating = "", calibrationDetail = "", calibrationFailedAt: [String: Double] = [:], calibrationAttempts: [String: Int] = [:]
func routeKey(_ o: OutputInfo) -> String { "\(o.uid) \(Int(o.rate)) \(o.latency) \(o.streamLatency)" }
func calibrationJSON(_ o: OutputInfo?) -> String {
    guard let o else { return "null" }
    let key = routeKey(o)
    let state = offsets[key] != nil ? "done" : calibrating == key ? "pending" : calibrationFailedAt[key] != nil ? "failed" : "pending"
    return "{\"state\":\"\(state)\",\"tapOffsetMs\":\(offsets[key].map { String(format: "%.2f", $0) } ?? "null"),\"detail\":\(json(calibrationDetail, 72))}"
}
func calibrate(_ output: OutputInfo) {
    guard #available(macOS 14.2, *) else { return }
    let key = routeKey(output); calibrating = key; calibrationDetail = "measuring the tap delay for \(output.name)"; calibrationAttempts[key, default: 0] += 1
    DispatchQueue.global(qos: .userInitiated).async {
        let result = measureTapOffset(output)
        DispatchQueue.main.async {
            calibrating = ""; calibrationDetail = result.detail
            if let offset = result.offsetMs {
                // A first success after a failure means capture was just allowed: restart the tap too.
                if calibrationFailedAt.removeValue(forKey: key) != nil { teardown() }
                offsets[key] = offset
            } else { calibrationFailedAt[key] = hostNs(mach_absolute_time()) }
            tick()
        }
    }
}

func teardown() {
    if #available(macOS 14.2, *), let s = session as? TapSession { s.destroy() }
    session = nil; processor = nil; sessionKey = ""
}
func shutdown() -> Never { teardown(); exit(0) }
func startTap(_ found: Discovery, _ output: OutputInfo, key: String) {
    lastAttemptNs = hostNs(mach_absolute_time())
    guard #available(macOS 14.2, *) else { tapState = "unavailable"; tapDetail = "process taps need macOS 14.2"; failedKey = key; return }
    do {
        let s = try TapSession(process: found.process, output: output, muted: false, name: "Geist Audio tap")
        let p = TapProcessor(rate: s.rate); p.skipBuffers = s.skipBuffers
        try s.start(queue: ioQueue) { _, input, inputTime, output, _ in
            // The aggregate also drives the speakers; keep its own output silent.
            for b in UnsafeMutableAudioBufferListPointer(output) { if let d = b.mData { memset(d, 0, Int(b.mDataByteSize)) } }
            p.ingest(input, inputTime)
        }
        session = s; processor = p; sessionKey = key; failedKey = ""; sessionStartNs = lastAttemptNs
        sessionNote = s.note.isEmpty ? "tap at \(Int(s.rate)) Hz" : s.note; tapState = "starting"; tapDetail = sessionNote
    } catch {
        tapState = "unavailable"; tapDetail = (error as? TapSession.Failure)?.detail ?? "\(error)"; failedKey = key
    }
}
var currentRoute = ""
func flush() {
    guard let p = processor else { return }
    let onsets = p.drain()
    if !onsets.isEmpty, let offset = offsets[currentRoute] { onsetLines(onsets, offsetMs: offset).forEach(emit) }
}
func tick() {
    if getppid() != parentPid { shutdown() } // re-parented to launchd: the bridge script is gone
    if let pid = watchedPid, kill(pid, 0) != 0, errno == ESRCH { shutdown() }
    syncClock(); flush()
    let found = discover(), now = hostNs(mach_absolute_time())
    var silentMs = 0
    if found.pid == nil { teardown(); tapState = "unavailable"; tapDetail = "rekordbox not running"; failedKey = "" }
    else if found.process == 0 { teardown(); tapState = "unavailable"; tapDetail = "rekordbox has no Core Audio process yet"; failedKey = "" }
    else if let output = found.info {
        currentRoute = routeKey(output)
        // Measure this route's tap delay once, one measurement at a time. Retry a failure twice (the first
        // run usually overlaps the permission prompt), not forever: if capture stays denied, mute may not
        // apply and the faint calibration clicks could be heard.
        let attempts = calibrationAttempts[currentRoute] ?? 0
        if offsets[currentRoute] == nil && calibrating.isEmpty && attempts < 3 && now - (calibrationFailedAt[currentRoute] ?? -1e12) > Double(attempts) * 15e9 { calibrate(output) }
        // Rebuild when Rekordbox restarts, changes device or rate, or the IO cycle stalls for 5 s.
        let key = "\(found.pid!) \(found.process) \(found.source) \(output.uid) \(output.rate)"
        let callback = processor?.times().callback ?? 0
        let stalled = processor != nil && now - max(callback, sessionStartNs) > 5e9
        if key != sessionKey || stalled {
            teardown()
            if key != failedKey || now - lastAttemptNs > 10e9 { startTap(found, output, key: key) }
        }
        if let p = processor {
            let t = p.times()
            if t.callback == 0 { tapState = now - sessionStartNs > 3e9 ? "error" : "starting"; tapDetail = tapState == "error" ? "no audio callbacks yet" : sessionNote }
            else if now - t.callback > 2e9 { tapState = "error"; tapDetail = String(format: "no audio callbacks for %.0f s", (now - t.callback) / 1e9) }
            else { tapState = "running"; tapDetail = sessionNote }
            // Zero buffers mean a paused deck or a denied capture permission; the browser decides which.
            let quiet = (now - (t.sound > 0 ? t.sound : sessionStartNs)) / 1e6
            silentMs = quiet > 150 ? Int(quiet) : 0
        }
    } else { teardown(); tapState = "unavailable"; tapDetail = "no output device"; failedKey = "" }
    emit(statusLine(found, state: tapState, silentMs: silentMs, detail: tapDetail, calibration: calibrationJSON(found.info)))
}

// MARK: Tap calibration
// What a tap timestamp means is not documented, and a Bluetooth device in the aggregate holds tap
// audio back by about its latency. So measure it per output route: faint clicks written at exact
// output sample positions (timed from inOutputTime) are read back through a muted tap of this
// process, configured exactly like the Rekordbox tap and timed like onsets. The result,
// tapTime - ioOutputTime, moves onsets onto the device's output clock. Blocks for ~2-7 s; call it
// off the main thread.
struct TapOffset { let offsetMs: Double?, stddevMs: Double, clicks: Int, detail: String }
@available(macOS 14.2, *)
func measureTapOffset(_ output: OutputInfo, seconds: Double = 3, amplitude: Double = 0.02, report: ((Double) -> Void)? = nil) -> TapOffset {
    let device = output.device
    var format = AudioStreamBasicDescription(), a = addr(kAudioStreamPropertyVirtualFormat), size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    if let stream = ids(device, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).first { AudioObjectGetPropertyData(stream, &a, 0, nil, &size, &format) }
    guard format.mFormatFlags & kAudioFormatFlagIsFloat != 0, format.mBitsPerChannel == 32 else { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: "output stream is not Float32") }
    // Uneven gaps, so a click can't be paired with the wrong one even when the tap lags by more than a gap.
    let gaps = [0.23, 0.41, 0.29, 0.37, 0.25, 0.33, 0.45, 0.27].map { ($0 * output.rate).rounded() }
    let rate = output.rate, clickLength = Int((rate * 0.002).rounded())
    let lock = NSLock()
    var armed = false, nextClick = -1.0, gap = 0, ioClicks: [Double] = [], tapClicks: [Double] = []
    var outProc: AudioDeviceIOProcID?
    var status = AudioDeviceCreateIOProcIDWithBlock(&outProc, device, DispatchQueue(label: "local.geistlyrics.audio.click", qos: .userInteractive)) { _, _, _, out, outputTime in
        let list = UnsafeMutableAudioBufferListPointer(out)
        for b in list { if let d = b.mData { memset(d, 0, Int(b.mDataByteSize)) } }
        lock.lock(); let on = armed; lock.unlock()
        guard on, let first = list.first, first.mNumberChannels > 0 else { return }
        let t = outputTime.pointee, s0 = t.mSampleTime.rounded(), step = nsPerFrame(t, rate)
        if nextClick < 0 { nextClick = s0 + (rate * 0.05).rounded() }
        for f in 0..<(Int(first.mDataByteSize) / (4 * Int(first.mNumberChannels))) {
            let s = s0 + Double(f)
            if s >= nextClick + Double(clickLength) { nextClick += gaps[gap % gaps.count]; gap += 1 }
            let j = Int(s - nextClick)
            guard s >= nextClick, j < clickLength else { continue }
            if j == 0 { lock.lock(); ioClicks.append(hostNs(t.mHostTime) + Double(f) * step); lock.unlock() }
            let v = Float(amplitude * sin(2 * Double.pi * 1000 * Double(j) / rate))
            for b in list {
                let ch = Int(b.mNumberChannels)
                guard ch > 0, let p = b.mData?.assumingMemoryBound(to: Float.self), (f + 1) * ch * 4 <= Int(b.mDataByteSize) else { continue }
                for c in 0..<ch { p[f * ch + c] = v }
            }
        }
    }
    guard status == noErr, let outProc else { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: "click output: \(statusText(status))") }
    status = AudioDeviceStart(device, outProc)
    defer { AudioDeviceStop(device, outProc); AudioDeviceDestroyIOProcID(device, outProc) }
    guard status == noErr else { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: "click output start: \(statusText(status))") }
    Thread.sleep(forTimeInterval: 0.3) // silence first, so this process has a Core Audio process object
    let me = processObject(getpid())
    guard me != 0 else { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: "no Core Audio process object for this helper") }
    let tapSession: TapSession
    do { tapSession = try TapSession(process: me, output: output, muted: true, name: "Geist tap calibration") }
    catch { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: (error as? TapSession.Failure)?.detail ?? "\(error)") }
    defer { tapSession.destroy() }
    let tapRate = tapSession.rate, skip = tapSession.skipBuffers, threshold = Float(amplitude / 25)
    let lead = asin(Double(threshold) / amplitude) / (2 * Double.pi * 1000) * tapRate // click start -> threshold, in samples
    var previous: Float = 0, holdoff = 0
    do {
        try tapSession.start(queue: DispatchQueue(label: "local.geistlyrics.audio.timing", qos: .userInteractive)) { _, input, inputTime, out, _ in
            for b in UnsafeMutableAudioBufferListPointer(out) { if let d = b.mData { memset(d, 0, Int(b.mDataByteSize)) } }
            let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
            guard list.count > skip, list[skip].mNumberChannels > 0, let p = list[skip].mData?.assumingMemoryBound(to: Float.self) else { return }
            let ch = Int(list[skip].mNumberChannels), t = inputTime.pointee, base = hostNs(t.mHostTime), step = nsPerFrame(t, tapRate)
            for f in 0..<(Int(list[skip].mDataByteSize) / (4 * ch)) {
                let v = abs(p[f * ch])
                if holdoff > 0 { holdoff -= 1 } else if v > threshold {
                    let fraction = previous < threshold && v > previous ? Double((threshold - previous) / (v - previous)) : 1
                    lock.lock(); tapClicks.append(base + (Double(f) - 1 + fraction - lead) * step); lock.unlock()
                    holdoff = Int(tapRate * 0.1)
                }
                previous = v
            }
        }
    } catch { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: (error as? TapSession.Failure)?.detail ?? "\(error)") }
    Thread.sleep(forTimeInterval: 0.4)
    lock.lock(); armed = true; lock.unlock()
    Thread.sleep(forTimeInterval: seconds)
    lock.lock(); armed = false; lock.unlock()
    // Bluetooth holds tap audio back by up to its latency: wait for the last clicks to come through.
    Thread.sleep(forTimeInterval: 0.3 + output.presentationMs / 1000)
    lock.lock(); let io = ioClicks, tapped = tapClicks; lock.unlock()
    // Every tapped click minus every written click: the true offset is the one value they all share.
    var all: [Double] = []
    for tc in tapped { for w in io { let d = (tc - w) / 1e6; if d > -200 && d < 1500 { all.append(d) } } }
    var mode = 0.0, votes = 0
    for d in all { let n = all.reduce(0) { abs($1 - d) <= 1.5 ? $0 + 1 : $0 }; if n > votes { votes = n; mode = d } }
    var diffs = all.filter { abs($0 - mode) <= 1.5 }
    diffs.forEach { report?($0) }
    guard !tapped.isEmpty else { return TapOffset(offsetMs: nil, stddevMs: 0, clicks: 0, detail: "calibration clicks not heard (System Audio Recording not allowed?)") }
    diffs.sort()
    let median = diffs.isEmpty ? 0 : diffs[diffs.count / 2], mean = diffs.reduce(0, +) / Double(max(1, diffs.count))
    let sd = sqrt(diffs.map { ($0 - mean) * ($0 - mean) }.reduce(0, +) / Double(max(1, diffs.count)))
    guard diffs.count >= 5, diffs.count * 2 > tapped.count, sd < 2 else { return TapOffset(offsetMs: nil, stddevMs: sd, clicks: diffs.count, detail: String(format: "calibration unsteady: %d of %d clicks agree, sd %.1f ms", diffs.count, tapped.count, sd)) }
    return TapOffset(offsetMs: median, stddevMs: sd, clicks: diffs.count, detail: String(format: "%+.1f ms over %d clicks (sd %.2f ms)", median, diffs.count, sd))
}

// --tap-timing-test: the same measurement on the default output device, printed in detail.
@available(macOS 14.2, *)
func tapTimingTest() -> Int32 {
    syncClock()
    guard let output = outputInfo(defaultOutputDevice()) else { print("tap timing test: no default output device"); return 1 }
    var n = 0
    let result = measureTapOffset(output, seconds: 6, amplitude: 0.05) { d in n += 1; print(String(format: "click %2d  tapTime - ioOutputTime = %+8.3f ms", n, d)) }
    print("result: \(result.detail)")
    print("output \(output.name) (\(output.transport)) \(number(output.rate)) Hz: latency \(output.latency), stream latency \(output.streamLatency), safety offset \(output.safety), buffer \(output.buffer) frames; presentation \(String(format: "%.1f", output.presentationMs)) ms")
    print(String(format: "{\"type\":\"tapTiming\",\"clicks\":%d,\"offsetMs\":%.3f,\"stddevMs\":%.3f,\"latencyFrames\":%d,\"bufferFrames\":%d,\"sampleRate\":%.0f}", result.clicks, result.offsetMs ?? .nan, result.stddevMs, output.latency, output.buffer, output.rate))
    return result.offsetMs == nil ? 1 : 0
}

// MARK: --self-test

// Synthetic 126 BPM four-on-the-floor: decaying 55->45 Hz kicks with a 2 ms attack at known samples
// (100.3 ms offset), a 73 Hz offbeat bass with a 25 ms attack, and white noise at -50 dBFS.
func synthetic(rate: Double, phase: Double) -> (signal: [Float], kicks: [Int], offbeats: [Int]) {
    let n = Int(8 * rate), beat = 60 / 126 * rate
    var x = [Float](repeating: 0, count: n), kicks: [Int] = [], offbeats: [Int] = [], seed: UInt64 = 0x9E3779B97F4A7C15
    var i = 0
    while Int(0.1003 * rate + Double(i) * beat) < n - Int(0.3 * rate) {
        let s = Int(0.1003 * rate + Double(i) * beat), o = Int(Double(s) + beat / 2); kicks.append(s); offbeats.append(o)
        var ph = phase
        for t in 0..<min(Int(0.45 * rate), n - s) {
            let ts = Double(t) / rate, env = ts < 0.002 ? ts / 0.002 : exp(-(ts - 0.002) / 0.08)
            x[s + t] += Float(0.8 * env * sin(ph)); ph += 2 * Double.pi * (45 + 10 * exp(-ts / 0.03)) / rate
        }
        for t in 0..<min(Int(0.2 * rate), n - o) {
            let ts = Double(t) / rate, env = ts < 0.025 ? ts / 0.025 : (ts < 0.15 ? 1 : max(0, 1 - (ts - 0.15) / 0.05))
            x[o + t] += Float(0.4 * env * sin(2 * Double.pi * 73.4 * ts))
        }
        i += 1
    }
    let noise = pow(10, -50.0 / 20) * sqrt(3.0) // uniform noise with -50 dBFS RMS
    for t in 0..<n { seed = seed &* 6364136223846793005 &+ 1442695040888963407; x[t] += Float((Double(seed >> 11) / Double(1 << 53) * 2 - 1) * noise) }
    return (x, kicks, offbeats)
}
// Feeds stereo 512-frame buffers with host timestamps through TapProcessor.ingest, the IO proc's path.
func detect(_ x: [Float], rate: Double, interleaved: Bool) -> [(ms: Double, strength: Double)] {
    let p = TapProcessor(rate: rate); p.minStrength = 0
    let list = AudioBufferList.allocate(maximumBuffers: interleaved ? 1 : 2), data = UnsafeMutablePointer<Float>.allocate(capacity: 1024)
    defer { free(list.unsafeMutablePointer); data.deallocate() }
    let baseTicks = mach_absolute_time(), base = hostNs(baseTicks)
    var found: [(ms: Double, strength: Double)] = []
    for start in stride(from: 0, to: x.count, by: 512) {
        let n = min(512, x.count - start)
        for f in 0..<n { if interleaved { data[2 * f] = x[start + f]; data[2 * f + 1] = x[start + f] } else { data[f] = x[start + f]; data[512 + f] = x[start + f] } }
        if interleaved { list[0] = AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(n * 8), mData: data) }
        else { list[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(n * 4), mData: data); list[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(n * 4), mData: data + 512) }
        var ts = AudioTimeStamp()
        ts.mSampleTime = Double(start); ts.mRateScalar = 1; ts.mFlags = [.sampleTimeValid, .hostTimeValid, .rateScalarValid]
        ts.mHostTime = baseTicks + UInt64((Double(start) / rate * 1e9 / nsPerTick).rounded())
        p.ingest(list.unsafePointer, &ts)
        found += p.drain().map { (($0.0 - base) / 1e6, $0.1) }
    }
    return found
}
func selfTest() -> Int32 {
    var ok = true
    for (rate, interleaved) in [(48000.0, true), (44100.0, false)] {
        let (x, kicks, offbeats) = synthetic(rate: rate, phase: 0), found = detect(x, rate: rate, interleaved: interleaved)
        let kickMs = kicks.map { Double($0) / rate * 1000 }, offMs = offbeats.map { Double($0) / rate * 1000 }
        var errors: [Double] = [], strengths: [Double] = [], offStrengths: [Double] = [], falsePositives: [Double] = []
        for k in kickMs { if let h = found.min(by: { abs($0.ms - k) < abs($1.ms - k) }), abs(h.ms - k) < 20 { errors.append(h.ms - k); strengths.append(h.strength) } }
        for h in found where !kickMs.contains(where: { abs(h.ms - $0) < 20 }) {
            if offMs.contains(where: { h.ms - $0 > -10 && h.ms - $0 < 60 }) { offStrengths.append(h.strength) } else { falsePositives.append(h.ms) }
        }
        let median = strengths.sorted()[strengths.count / 2], worstOff = offStrengths.max() ?? 0, maxError = errors.map(abs).max() ?? .infinity
        let mean = errors.reduce(0, +) / Double(max(1, errors.count)), emitted = found.filter { $0.strength >= TapProcessor.defaultMinStrength }
        let pass = errors.count == kicks.count && maxError <= 1.5 && worstOff <= 0.5 * median && falsePositives.isEmpty
        ok = ok && pass
        print(String(format: "%@ %.0f Hz %@: kicks %d/%d, error mean %+.3f ms, max %.3f ms; kick strength median %.2f; strongest offbeat %.2f (%.2fx, %d candidates); false positives %d; emitted at default threshold: %d kicks, %d other",
                     pass ? "ok  " : "FAIL", rate, interleaved ? "interleaved" : "non-interleaved", errors.count, kicks.count, mean, maxError, median, worstOff, worstOff / median, offStrengths.count, falsePositives.count,
                     emitted.filter { e in kickMs.contains { abs(e.ms - $0) < 20 } }.count, emitted.filter { e in !kickMs.contains { abs(e.ms - $0) < 20 } }.count))
        if !pass { print("  errors ms:", errors.map { String(format: "%+.2f", $0) }.joined(separator: " "), "false positives ms:", falsePositives.map { String(format: "%.1f", $0) }.joined(separator: " ")) }
    }
    // Not gated: a low kick's energy arrives later or earlier depending on the phase its sine starts at.
    let sweep = stride(from: 0.0, to: Double.pi, by: Double.pi / 8).map { phase -> Double in
        let (x, kicks, _) = synthetic(rate: 48000, phase: phase), found = detect(x, rate: 48000, interleaved: true)
        let errors = kicks.compactMap { k in found.min(by: { abs($0.ms - Double(k) / 48) < abs($1.ms - Double(k) / 48) }).map { $0.ms - Double(k) / 48 } }
        return errors.reduce(0, +) / Double(max(1, errors.count))
    }
    print(String(format: "info: low-pass group delay %.2f ms removed; kick start-phase bias %+.2f..%+.2f ms over 8 phases (constant per kick sample)",
                 OnsetDetector(rate: 48000).delaySamples / 48, sweep.min() ?? 0, sweep.max() ?? 0))
    // Worst-case line lengths.
    syncClock()
    let long = Discovery(pid: 1, process: 1, info: OutputInfo(device: 1, name: String(repeating: "Ξ\"", count: 80), uid: "", transport: "bluetooth", rate: 192000, latency: .max / 2, streamLatency: .max / 2, safety: .max, buffer: .max), source: "rekordbox")
    calibrationDetail = String(repeating: "\u{1}x", count: 200)
    let longest = max(statusLine(long, state: "unavailable", silentMs: Int(Int32.max), detail: String(repeating: "\u{1}x", count: 200), calibration: calibrationJSON(long.info)).utf8.count,
                      onsetLines([(Double, Double)](repeating: (hostNs(mach_absolute_time()) + 9e14, 3), count: 14)).map { $0.utf8.count }.max() ?? 0)
    print("info: longest output line \(longest) bytes")
    ok = ok && longest < 640
    print(ok ? "Audio onset self-test passed" : "Audio onset self-test failed")
    return ok ? 0 : 1
}

// MARK: Entry

let args = CommandLine.arguments
if args.contains("--self-test") { exit(selfTest()) }
if args.contains("--devices") {
    syncClock()
    let found = discover()
    emit(statusLine(found, state: "unavailable", silentMs: 0, detail: found.pid == nil ? "rekordbox not running" : "--devices reads latency only"))
    exit(found.pid == nil ? 3 : 0)
}
if args.contains("--tap-timing-test") {
    if #available(macOS 14.2, *) { exit(tapTimingTest()) }
    print("tap timing test: process taps need macOS 14.2"); exit(2)
}
for sig in [SIGINT, SIGTERM, SIGPIPE, SIGHUP] { signal(sig, SIG_IGN) } // handled below, after teardown
let signalSources = [SIGINT, SIGTERM, SIGPIPE, SIGHUP].map { sig -> DispatchSourceSignal in
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main); source.setEventHandler { shutdown() }; source.resume(); return source
}
// One helper at a time: a leftover instance would hold a second tap.
for app in NSRunningApplication.runningApplications(withBundleIdentifier: "local.geistlyrics.audio") where app.processIdentifier != getpid() { kill(app.processIdentifier, SIGTERM) }
syncClock(); tick()
Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in flush() }
Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in tick() }
RunLoop.main.run() // a run loop, not dispatchMain, so NSRunningApplication stays current
_ = signalSources
