#pragma once
// Binary frame for the 40 ms `engine.snapshot` poll.
//
// The control thread used to build a nlohmann::json object (one string key per
// track peak, dynamics insert and MIDI message) and the desktop parsed that
// document on every poll, on the same thread that applies project.set /
// project.patch. This frame is a packed little-endian buffer: no JSON, no
// host-endian stores, no alignment requirement. Multi-byte values are written
// and read one byte at a time (or via memcpy of a value that was assembled
// that way), so a big-endian host and an unaligned pointer both work.
//
// Response envelope, immediately where a JSON line would have been:
//   byte 0:     0x1E
//   bytes 1..8: int64 request id, little-endian
//   bytes 9..12: uint32 frame length, little-endian
//   bytes 13..:  the frame (exactly that many bytes)
// JSON replies still start with '{'. Errors stay JSON lines.
//
// Frame (version 1), header of headerBytes bytes, then tagged sections.
// Header:
//   0   u32 magic 0x504E5347 ('G','S','N','P' on the wire)
//   4   u16 version = 1
//   6   u16 flags
//   8   u32 sampleRate
//   12  i64 frame
//   20  u64 revision
//   28  f32 masterLevel
//   32  u64 commandOverflows
//   40  u64 voiceOverflows
//   48  u64 invalidSamples
//   56  i64 recordingStartFrame
//   64  u64 recordedFrames
//   72  u64 recordingDroppedFrames
//   80  u32 latencyFrames
//   84  u32 workerThreads
//   88  u32 renderAheadTracks
//   92  u64 renderAheadResyncs
//   100 u64 midiDropped          (0 omits the JSON key)
//   108 u8  processingThreads    (0xFF = "auto", else 0..16)
//   109 u8  renderAhead          (0 off, 1 normal, 2 high)
//   110 u16 reserved = 0
// Flags: ready=1, playing=2, recording=4, testClock=8, rustEngine=16,
//        hasDevice=32, hasError=64, hasEngine=128. Any other bit is rejected.
// Integers that become JavaScript numbers must be safe (±(2^53-1)).
// Floats are IEEE-754 binary32, little-endian; non-finite values are written
// as 0 and rejected if found on read.
//
// Sections, each `u8 tag`, `u32 payloadBytes`, payload. Canonical order is
// below; decode accepts any order, one of each tag, and rejects unknown tags,
// truncated payloads and trailing bytes.
//   1 levels   (always)            u16 count, then (u16 idBytes, id, f32 peak)
//   2 dynamics (iff hasEngine)     u16 count, then (u16 idBytes, id, f32 input, f32 gain)
//   3 midi     (always)            u16 count, then (u16 sourceBytes, source,
//                                  u8 status, data1, data2, flags, i64 frame)
//                                  midi flags bit0 = frame is valid; other bits 0;
//                                  the i64 is 0 when the frame is null
//   4 missing  (iff hasEngine)     u16 count, then (u16 idBytes, id)
//   5 error    (iff hasError)      u16 bytes, UTF-8 text
//   6 device   (iff hasDevice)     see Device below
// Strings are UTF-8, no U+0000, u16 byte length. Ids and MIDI sources are
// 1..512 bytes. Device names are 0..1024. Errors are 1..4096 (the error
// section) or 0..4096 (the device's own error strings).
// Counts: levels/missing ≤ 256, dynamics ≤ 64, midi ≤ 512, device channel
// lists and name lists ≤ 64. The whole frame is at most 1 MiB.
//
// Device payload:
//   u32 flags (configured=1, running=2, needsReconfigure=4, resampling=8,
//              bufferAdjusted=16, recovering=32, suspended=64, directMonitoring=128,
//              hasInputLatency=256, hasOutputLatency=512, hasErrorCode=1024,
//              hasClockSource=2048, testClock=4096; other bits rejected)
//   u32 sampleRate, bufferFrames, inputChannels, outputChannels,
//       inputChannelOffset, outputChannelOffset,
//       inputDeviceSampleRate, outputDeviceSampleRate,
//       inputLatencyFrames (0 if the flag is clear; 0 with the flag set is a real 0),
//       outputLatencyFrames
//   u64 underruns, overloads
//   f32 lastCallbackLoad
//   u64 recoveries
//   i32 clockSource (0 if the flag is clear)
//   u16 inputChannelCount, inputNameCount, outputNameCount, reserved=0
//   u32 inputChannelList[inputChannelCount]
//   strings: backend, inputDeviceId, outputDeviceId, name (both inputName and
//            outputName), error, errorCode (empty iff hasErrorCode is clear)
//   strings inputNames[inputNameCount], outputNames[outputNameCount]
//
// The desktop bridge turns the frame back into the object `engine.snapshot`
// used to return as JSON, including `midi`. Transport replies still use JSON
// and do not carry `midi`.

#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace garak::snapshot_frame {

inline constexpr std::uint32_t magic = 0x504E5347u;
inline constexpr std::uint16_t version = 1;
inline constexpr std::size_t headerBytes = 112;
inline constexpr std::size_t maxFrameBytes = 1024u * 1024u;
inline constexpr std::size_t maxTracks = 256;
inline constexpr std::size_t maxDynamics = 64;
inline constexpr std::size_t maxMidi = 512;
inline constexpr std::size_t maxChannels = 64;
inline constexpr std::size_t maxIdBytes = 512;
inline constexpr std::size_t maxNameBytes = 1024;
inline constexpr std::size_t maxErrorBytes = 4096;
inline constexpr std::uint8_t processingAuto = 0xff;
inline constexpr std::uint8_t responseMark = 0x1e;
inline constexpr std::size_t responseHeaderBytes = 13;
inline constexpr std::int64_t maxSafeInteger = 9007199254740991LL;

inline constexpr std::uint16_t flagReady = 1;
inline constexpr std::uint16_t flagPlaying = 2;
inline constexpr std::uint16_t flagRecording = 4;
inline constexpr std::uint16_t flagTestClock = 8;
inline constexpr std::uint16_t flagRustEngine = 16;
inline constexpr std::uint16_t flagHasDevice = 32;
inline constexpr std::uint16_t flagHasError = 64;
inline constexpr std::uint16_t flagHasEngine = 128;
inline constexpr std::uint16_t knownFlags = flagReady | flagPlaying | flagRecording | flagTestClock | flagRustEngine | flagHasDevice | flagHasError | flagHasEngine;

inline constexpr std::uint8_t sectionLevels = 1;
inline constexpr std::uint8_t sectionDynamics = 2;
inline constexpr std::uint8_t sectionMidi = 3;
inline constexpr std::uint8_t sectionMissing = 4;
inline constexpr std::uint8_t sectionError = 5;
inline constexpr std::uint8_t sectionDevice = 6;

enum class RenderAhead : std::uint8_t { Off = 0, Normal = 1, High = 2 };

struct Level { std::string id; float peak = 0; };
struct Dynamics { std::string id; float input = 0; float gain = 1; };
struct MidiMessage {
  std::string source;
  std::uint8_t status = 0, data1 = 0, data2 = 0;
  bool hasFrame = false;
  std::int64_t frame = 0;
};
struct Device {
  bool configured = false, running = false, needsReconfigure = false, resampling = false;
  bool bufferAdjusted = false, recovering = false, suspended = false, directMonitoring = false;
  bool testClock = false;
  std::string backend, inputDeviceId, outputDeviceId, name, error, errorCode;
  std::uint32_t sampleRate = 0, bufferFrames = 0, inputChannels = 0, outputChannels = 0;
  std::uint32_t inputChannelOffset = 0, outputChannelOffset = 0;
  std::uint32_t inputDeviceSampleRate = 0, outputDeviceSampleRate = 0;
  std::optional<std::uint32_t> inputLatencyFrames, outputLatencyFrames;
  std::uint64_t underruns = 0, overloads = 0, recoveries = 0;
  float lastCallbackLoad = 0;
  std::optional<std::int32_t> clockSource;
  std::vector<std::uint32_t> inputChannelList;
  std::vector<std::string> inputNames, outputNames;
};
struct Snapshot {
  bool ready = false, playing = false, recording = false, testClock = false, rustEngine = false;
  bool hasEngine = false, hasDevice = false;
  std::optional<std::string> error;
  std::uint32_t sampleRate = 48000;
  std::int64_t frame = 0;
  std::uint64_t revision = 0;
  float masterLevel = 0;
  std::uint64_t commandOverflows = 0, voiceOverflows = 0, invalidSamples = 0;
  std::int64_t recordingStartFrame = 0;
  std::uint64_t recordedFrames = 0, recordingDroppedFrames = 0;
  std::uint32_t latencyFrames = 0, workerThreads = 0, renderAheadTracks = 0;
  std::uint64_t renderAheadResyncs = 0;
  std::uint64_t midiDropped = 0;
  bool processingAuto = true;
  std::uint32_t processingThreads = 0;
  RenderAhead renderAhead = RenderAhead::Off;
  std::vector<Level> levels;
  std::vector<Dynamics> dynamics;
  std::vector<MidiMessage> midi;
  std::vector<std::string> tracksMissingInput;
  Device device;
};

/// Desktop `JSON.stringify({ id, method, params })` for the 40 ms poll, with no
/// extra whitespace. Returns the request id, or nullopt when the line is some
/// other request (those still go through the JSON parser).
inline std::optional<std::int64_t> snapshotPollId(std::string_view line) {
  constexpr std::string_view prefix = "{\"id\":";
  constexpr std::string_view suffix = ",\"method\":\"engine.snapshot\",\"params\":{}}";
  if (line.size() < prefix.size() + suffix.size() + 1 || !line.starts_with(prefix) || !line.ends_with(suffix)) return std::nullopt;
  const auto digits = line.substr(prefix.size(), line.size() - prefix.size() - suffix.size());
  if (digits.empty() || digits.size() > 16 || (digits.size() > 1 && digits.front() == '0')) return std::nullopt;
  for (const char c : digits) if (c < '0' || c > '9') return std::nullopt;
  std::int64_t id = 0;
  const auto parsed = std::from_chars(digits.data(), digits.data() + digits.size(), id);
  if (parsed.ec != std::errc{} || parsed.ptr != digits.data() + digits.size() || id < 0) return std::nullopt;
  return id;
}

inline bool validUtf8(std::string_view text) {
  const auto* p = reinterpret_cast<const unsigned char*>(text.data());
  const auto* const end = p + text.size();
  while (p < end) {
    if (*p < 0x80) { ++p; continue; }
    if (*p < 0xC2 || *p > 0xF4) return false;
    const int extra = *p < 0xE0 ? 1 : *p < 0xF0 ? 2 : 3;
    if (end - p < extra + 1) return false;
    for (int i = 1; i <= extra; ++i) if ((p[i] & 0xC0) != 0x80) return false;
    if (*p == 0xE0 && p[1] < 0xA0) return false;
    if (*p == 0xED && p[1] >= 0xA0) return false;
    if (*p == 0xF0 && p[1] < 0x90) return false;
    if (*p == 0xF4 && p[1] >= 0x90) return false;
    p += extra + 1;
  }
  return true;
}

namespace detail {

inline void checkSafe(std::int64_t value) {
  if (value > maxSafeInteger || value < -maxSafeInteger) throw std::runtime_error("Snapshot integer is out of range");
}
inline void checkSafe(std::uint64_t value) {
  if (value > static_cast<std::uint64_t>(maxSafeInteger)) throw std::runtime_error("Snapshot integer is out of range");
}

class Writer {
 public:
  std::vector<std::uint8_t>& data() { return out_; }
  void u8(std::uint8_t value) { out_.push_back(value); guard(); }
  void u16(std::uint16_t value) { u8(static_cast<std::uint8_t>(value)); u8(static_cast<std::uint8_t>(value >> 8)); }
  void u32(std::uint32_t value) { u16(static_cast<std::uint16_t>(value)); u16(static_cast<std::uint16_t>(value >> 16)); }
  // Bit pattern only. Negative int64 values are not safe integers when read as uint64.
  void raw64(std::uint64_t value) { u32(static_cast<std::uint32_t>(value)); u32(static_cast<std::uint32_t>(value >> 32)); }
  void u64(std::uint64_t value) { checkSafe(value); raw64(value); }
  void i32(std::int32_t value) { u32(static_cast<std::uint32_t>(value)); }
  void i64(std::int64_t value) { checkSafe(value); raw64(static_cast<std::uint64_t>(value)); }
  void f32(float value) {
    if (!std::isfinite(value)) value = 0.f;
    std::uint32_t bits = 0;
    std::memcpy(&bits, &value, sizeof bits);
    u32(bits);
  }
  void str(std::string_view value, std::size_t maximum, bool allowEmpty) {
    if (value.size() > maximum || value.size() > 65535 || (!allowEmpty && value.empty()) || value.find('\0') != std::string_view::npos || !validUtf8(value))
      throw std::runtime_error("Invalid snapshot string");
    u16(static_cast<std::uint16_t>(value.size()));
    out_.insert(out_.end(), reinterpret_cast<const std::uint8_t*>(value.data()), reinterpret_cast<const std::uint8_t*>(value.data()) + value.size());
    guard();
  }
  template <class Body> void section(std::uint8_t tag, Body body) {
    u8(tag);
    const auto patch = out_.size();
    u32(0);
    const auto begin = out_.size();
    body();
    const auto length = out_.size() - begin;
    out_[patch] = static_cast<std::uint8_t>(length);
    out_[patch + 1] = static_cast<std::uint8_t>(length >> 8);
    out_[patch + 2] = static_cast<std::uint8_t>(length >> 16);
    out_[patch + 3] = static_cast<std::uint8_t>(length >> 24);
  }
 private:
  void guard() { if (out_.size() > maxFrameBytes) throw std::runtime_error("Snapshot frame exceeds 1 MiB"); }
  std::vector<std::uint8_t> out_;
};

class Reader {
 public:
  Reader(const std::uint8_t* data, std::size_t size) : data_(data), size_(size) {}
  [[nodiscard]] bool done() const { return index_ == size_; }
  std::uint8_t u8() { need(1); return data_[index_++]; }
  std::uint16_t u16() {
    const auto lo = u8();
    const auto hi = u8();
    return static_cast<std::uint16_t>(lo | (std::uint16_t(hi) << 8));
  }
  std::uint32_t u32() {
    const auto lo = u16();
    const auto hi = u16();
    return std::uint32_t(lo) | (std::uint32_t(hi) << 16);
  }
  std::uint64_t raw64() {
    const auto lo = u32();
    const auto hi = u32();
    return std::uint64_t(lo) | (std::uint64_t(hi) << 32);
  }
  std::uint64_t u64() {
    const auto value = raw64();
    checkSafe(value);
    return value;
  }
  std::int32_t i32() { return static_cast<std::int32_t>(u32()); }
  std::int64_t i64() {
    const auto value = static_cast<std::int64_t>(raw64());
    checkSafe(value);
    return value;
  }
  float f32() {
    const auto bits = u32();
    float value = 0;
    std::memcpy(&value, &bits, sizeof value);
    if (!std::isfinite(value)) throw std::runtime_error("Snapshot float is not finite");
    return value;
  }
  std::string str(std::size_t maximum, bool allowEmpty) {
    const auto length = u16();
    if (length > maximum) throw std::runtime_error("Invalid snapshot string");
    need(length);
    std::string value(reinterpret_cast<const char*>(data_ + index_), length);
    index_ += length;
    if ((!allowEmpty && value.empty()) || value.find('\0') != std::string::npos || !validUtf8(value)) throw std::runtime_error("Invalid snapshot string");
    return value;
  }
  Reader take(std::size_t length) {
    need(length);
    Reader sub(data_ + index_, length);
    index_ += length;
    return sub;
  }
 private:
  void need(std::size_t count) const { if (count > size_ - index_) throw std::runtime_error("Snapshot frame truncated"); }
  const std::uint8_t* data_;
  std::size_t size_, index_ = 0;
};

inline void checkEngineIdle(const Snapshot& snapshot) {
  if (snapshot.revision || snapshot.commandOverflows || snapshot.voiceOverflows || snapshot.invalidSamples || snapshot.recordingStartFrame ||
      snapshot.recordedFrames || snapshot.recordingDroppedFrames || snapshot.latencyFrames || snapshot.workerThreads || snapshot.renderAheadTracks ||
      snapshot.renderAheadResyncs || snapshot.ready || snapshot.playing || snapshot.recording || snapshot.rustEngine || !snapshot.levels.empty() ||
      !snapshot.dynamics.empty() || !snapshot.tracksMissingInput.empty())
    throw std::runtime_error("Snapshot engine fields require an engine");
}

inline void writeDevice(Writer& out, const Device& device) {
  if (device.inputChannelList.size() > maxChannels || device.inputNames.size() > maxChannels || device.outputNames.size() > maxChannels)
    throw std::runtime_error("Snapshot device channel list is too long");
  std::uint32_t flags = 0;
  if (device.configured) flags |= 1u;
  if (device.running) flags |= 2u;
  if (device.needsReconfigure) flags |= 4u;
  if (device.resampling) flags |= 8u;
  if (device.bufferAdjusted) flags |= 16u;
  if (device.recovering) flags |= 32u;
  if (device.suspended) flags |= 64u;
  if (device.directMonitoring) flags |= 128u;
  if (device.inputLatencyFrames) flags |= 256u;
  if (device.outputLatencyFrames) flags |= 512u;
  if (!device.errorCode.empty()) flags |= 1024u;
  if (device.clockSource) flags |= 2048u;
  if (device.testClock) flags |= 4096u;
  out.u32(flags);
  out.u32(device.sampleRate); out.u32(device.bufferFrames); out.u32(device.inputChannels); out.u32(device.outputChannels);
  out.u32(device.inputChannelOffset); out.u32(device.outputChannelOffset);
  out.u32(device.inputDeviceSampleRate); out.u32(device.outputDeviceSampleRate);
  out.u32(device.inputLatencyFrames.value_or(0)); out.u32(device.outputLatencyFrames.value_or(0));
  out.u64(device.underruns); out.u64(device.overloads); out.f32(device.lastCallbackLoad); out.u64(device.recoveries);
  out.i32(device.clockSource.value_or(0));
  out.u16(static_cast<std::uint16_t>(device.inputChannelList.size()));
  out.u16(static_cast<std::uint16_t>(device.inputNames.size()));
  out.u16(static_cast<std::uint16_t>(device.outputNames.size()));
  out.u16(0);
  for (const auto channel : device.inputChannelList) out.u32(channel);
  out.str(device.backend, maxNameBytes, true); out.str(device.inputDeviceId, maxNameBytes, true); out.str(device.outputDeviceId, maxNameBytes, true);
  out.str(device.name, maxNameBytes, true); out.str(device.error, maxErrorBytes, true); out.str(device.errorCode, maxErrorBytes, true);
  for (const auto& name : device.inputNames) out.str(name, maxNameBytes, true);
  for (const auto& name : device.outputNames) out.str(name, maxNameBytes, true);
}

inline Device readDevice(Reader& payload) {
  const auto flags = payload.u32();
  if (flags & ~0x1FFFu) throw std::runtime_error("Snapshot device flags are not supported");
  Device device;
  device.configured = (flags & 1u) != 0; device.running = (flags & 2u) != 0; device.needsReconfigure = (flags & 4u) != 0; device.resampling = (flags & 8u) != 0;
  device.bufferAdjusted = (flags & 16u) != 0; device.recovering = (flags & 32u) != 0; device.suspended = (flags & 64u) != 0; device.directMonitoring = (flags & 128u) != 0;
  device.testClock = (flags & 4096u) != 0;
  device.sampleRate = payload.u32(); device.bufferFrames = payload.u32(); device.inputChannels = payload.u32(); device.outputChannels = payload.u32();
  device.inputChannelOffset = payload.u32(); device.outputChannelOffset = payload.u32();
  device.inputDeviceSampleRate = payload.u32(); device.outputDeviceSampleRate = payload.u32();
  const auto inputLatency = payload.u32(); const auto outputLatency = payload.u32();
  if (flags & 256u) device.inputLatencyFrames = inputLatency; else if (inputLatency) throw std::runtime_error("Snapshot latency flag does not match its value");
  if (flags & 512u) device.outputLatencyFrames = outputLatency; else if (outputLatency) throw std::runtime_error("Snapshot latency flag does not match its value");
  device.underruns = payload.u64(); device.overloads = payload.u64(); device.lastCallbackLoad = payload.f32(); device.recoveries = payload.u64();
  const auto clock = payload.i32();
  if (flags & 2048u) device.clockSource = clock; else if (clock) throw std::runtime_error("Snapshot clock flag does not match its value");
  const auto channels = payload.u16(); const auto inputNames = payload.u16(); const auto outputNames = payload.u16();
  if (payload.u16() != 0) throw std::runtime_error("Snapshot device header is not supported");
  if (channels > maxChannels || inputNames > maxChannels || outputNames > maxChannels) throw std::runtime_error("Snapshot device channel list is too long");
  device.inputChannelList.reserve(channels);
  for (std::uint16_t i = 0; i < channels; ++i) device.inputChannelList.push_back(payload.u32());
  device.backend = payload.str(maxNameBytes, true); device.inputDeviceId = payload.str(maxNameBytes, true); device.outputDeviceId = payload.str(maxNameBytes, true);
  device.name = payload.str(maxNameBytes, true); device.error = payload.str(maxErrorBytes, true); device.errorCode = payload.str(maxErrorBytes, true);
  if (static_cast<bool>(flags & 1024u) != !device.errorCode.empty()) throw std::runtime_error("Snapshot error code flag does not match its value");
  device.inputNames.reserve(inputNames); device.outputNames.reserve(outputNames);
  for (std::uint16_t i = 0; i < inputNames; ++i) device.inputNames.push_back(payload.str(maxNameBytes, true));
  for (std::uint16_t i = 0; i < outputNames; ++i) device.outputNames.push_back(payload.str(maxNameBytes, true));
  if (!payload.done()) throw std::runtime_error("Snapshot device section has trailing bytes");
  return device;
}

} // namespace detail

[[nodiscard]] inline std::vector<std::uint8_t> encode(const Snapshot& snapshot) {
  if (!snapshot.hasEngine) detail::checkEngineIdle(snapshot);
  if (snapshot.levels.size() > maxTracks || snapshot.dynamics.size() > maxDynamics || snapshot.midi.size() > maxMidi || snapshot.tracksMissingInput.size() > maxTracks)
    throw std::runtime_error("Snapshot count is too large");
  if (snapshot.error && snapshot.error->empty()) throw std::runtime_error("Invalid snapshot string");
  if (snapshot.processingThreads > 16) throw std::runtime_error("Snapshot processing thread count is out of range");
  std::uint16_t flags = 0;
  if (snapshot.ready) flags |= flagReady;
  if (snapshot.playing) flags |= flagPlaying;
  if (snapshot.recording) flags |= flagRecording;
  if (snapshot.testClock) flags |= flagTestClock;
  if (snapshot.rustEngine) flags |= flagRustEngine;
  if (snapshot.hasDevice) flags |= flagHasDevice;
  if (snapshot.error) flags |= flagHasError;
  if (snapshot.hasEngine) flags |= flagHasEngine;
  const auto ahead = static_cast<std::uint8_t>(snapshot.renderAhead);
  if (ahead > 2) throw std::runtime_error("Snapshot render-ahead mode is out of range");
  detail::Writer out;
  out.u32(magic); out.u16(version); out.u16(flags); out.u32(snapshot.sampleRate); out.i64(snapshot.frame); out.u64(snapshot.revision); out.f32(snapshot.masterLevel);
  out.u64(snapshot.commandOverflows); out.u64(snapshot.voiceOverflows); out.u64(snapshot.invalidSamples); out.i64(snapshot.recordingStartFrame);
  out.u64(snapshot.recordedFrames); out.u64(snapshot.recordingDroppedFrames); out.u32(snapshot.latencyFrames); out.u32(snapshot.workerThreads);
  out.u32(snapshot.renderAheadTracks); out.u64(snapshot.renderAheadResyncs); out.u64(snapshot.midiDropped);
  out.u8(snapshot.processingAuto ? processingAuto : static_cast<std::uint8_t>(snapshot.processingThreads));
  out.u8(ahead); out.u16(0);
  if (out.data().size() != headerBytes) throw std::runtime_error("Snapshot header layout changed");
  out.section(sectionLevels, [&] {
    out.u16(static_cast<std::uint16_t>(snapshot.levels.size()));
    for (const auto& level : snapshot.levels) { out.str(level.id, maxIdBytes, false); out.f32(level.peak); }
  });
  if (snapshot.hasEngine) out.section(sectionDynamics, [&] {
    out.u16(static_cast<std::uint16_t>(snapshot.dynamics.size()));
    for (const auto& item : snapshot.dynamics) { out.str(item.id, maxIdBytes, false); out.f32(item.input); out.f32(item.gain); }
  });
  out.section(sectionMidi, [&] {
    out.u16(static_cast<std::uint16_t>(snapshot.midi.size()));
    for (const auto& message : snapshot.midi) {
      out.str(message.source, maxIdBytes, false); out.u8(message.status); out.u8(message.data1); out.u8(message.data2);
      out.u8(message.hasFrame ? 1 : 0); out.i64(message.hasFrame ? message.frame : 0);
    }
  });
  if (snapshot.hasEngine) out.section(sectionMissing, [&] {
    out.u16(static_cast<std::uint16_t>(snapshot.tracksMissingInput.size()));
    for (const auto& id : snapshot.tracksMissingInput) out.str(id, maxIdBytes, false);
  });
  if (snapshot.error) out.section(sectionError, [&] { out.str(*snapshot.error, maxErrorBytes, false); });
  if (snapshot.hasDevice) out.section(sectionDevice, [&] { detail::writeDevice(out, snapshot.device); });
  return std::move(out.data());
}

[[nodiscard]] inline Snapshot decode(const std::uint8_t* data, std::size_t size) {
  if (!data || size < headerBytes || size > maxFrameBytes) throw std::runtime_error(size > maxFrameBytes ? "Snapshot frame exceeds 1 MiB" : "Snapshot frame truncated");
  detail::Reader reader(data, size);
  if (reader.u32() != magic) throw std::runtime_error("Invalid snapshot magic");
  if (reader.u16() != version) throw std::runtime_error("Unsupported snapshot version");
  const auto flags = reader.u16();
  if (flags & ~knownFlags) throw std::runtime_error("Snapshot flags are not supported");
  Snapshot snapshot;
  snapshot.ready = (flags & flagReady) != 0; snapshot.playing = (flags & flagPlaying) != 0; snapshot.recording = (flags & flagRecording) != 0;
  snapshot.testClock = (flags & flagTestClock) != 0; snapshot.rustEngine = (flags & flagRustEngine) != 0;
  snapshot.hasDevice = (flags & flagHasDevice) != 0; snapshot.hasEngine = (flags & flagHasEngine) != 0;
  const bool hasError = (flags & flagHasError) != 0;
  snapshot.sampleRate = reader.u32(); snapshot.frame = reader.i64(); snapshot.revision = reader.u64(); snapshot.masterLevel = reader.f32();
  snapshot.commandOverflows = reader.u64(); snapshot.voiceOverflows = reader.u64(); snapshot.invalidSamples = reader.u64();
  snapshot.recordingStartFrame = reader.i64(); snapshot.recordedFrames = reader.u64(); snapshot.recordingDroppedFrames = reader.u64();
  snapshot.latencyFrames = reader.u32(); snapshot.workerThreads = reader.u32(); snapshot.renderAheadTracks = reader.u32();
  snapshot.renderAheadResyncs = reader.u64(); snapshot.midiDropped = reader.u64();
  const auto processing = reader.u8(); const auto ahead = reader.u8();
  if (reader.u16() != 0) throw std::runtime_error("Snapshot header is not supported");
  if (processing == processingAuto) snapshot.processingAuto = true;
  else if (processing <= 16) { snapshot.processingAuto = false; snapshot.processingThreads = processing; }
  else throw std::runtime_error("Snapshot processing thread count is out of range");
  if (ahead > 2) throw std::runtime_error("Snapshot render-ahead mode is out of range");
  snapshot.renderAhead = static_cast<RenderAhead>(ahead);
  if (!snapshot.hasEngine) detail::checkEngineIdle(snapshot);
  bool seen[7] = {};
  while (!reader.done()) {
    const auto tag = reader.u8();
    if (tag < sectionLevels || tag > sectionDevice || seen[tag]) throw std::runtime_error("Snapshot section is invalid");
    seen[tag] = true;
    auto payload = reader.take(reader.u32());
    if (tag == sectionLevels) {
      const auto count = payload.u16();
      if (count > maxTracks) throw std::runtime_error("Snapshot track count is too large");
      snapshot.levels.reserve(count);
      for (std::uint16_t i = 0; i < count; ++i) snapshot.levels.push_back({payload.str(maxIdBytes, false), payload.f32()});
    } else if (tag == sectionDynamics) {
      const auto count = payload.u16();
      if (count > maxDynamics) throw std::runtime_error("Snapshot dynamics count is too large");
      snapshot.dynamics.reserve(count);
      for (std::uint16_t i = 0; i < count; ++i) snapshot.dynamics.push_back({payload.str(maxIdBytes, false), payload.f32(), payload.f32()});
    } else if (tag == sectionMidi) {
      const auto count = payload.u16();
      if (count > maxMidi) throw std::runtime_error("Snapshot MIDI count is too large");
      snapshot.midi.reserve(count);
      for (std::uint16_t i = 0; i < count; ++i) {
        MidiMessage message;
        message.source = payload.str(maxIdBytes, false); message.status = payload.u8(); message.data1 = payload.u8(); message.data2 = payload.u8();
        const auto mark = payload.u8();
        if (mark > 1) throw std::runtime_error("Snapshot MIDI flags are not supported");
        message.hasFrame = mark == 1; message.frame = payload.i64();
        if (!message.hasFrame && message.frame != 0) throw std::runtime_error("Snapshot MIDI frame does not match its flag");
        snapshot.midi.push_back(std::move(message));
      }
    } else if (tag == sectionMissing) {
      const auto count = payload.u16();
      if (count > maxTracks) throw std::runtime_error("Snapshot track count is too large");
      snapshot.tracksMissingInput.reserve(count);
      for (std::uint16_t i = 0; i < count; ++i) snapshot.tracksMissingInput.push_back(payload.str(maxIdBytes, false));
    } else if (tag == sectionError) snapshot.error = payload.str(maxErrorBytes, false);
    else snapshot.device = detail::readDevice(payload);
    if (!payload.done()) throw std::runtime_error("Snapshot section has trailing bytes");
  }
  if (!seen[sectionLevels] || !seen[sectionMidi]) throw std::runtime_error("Snapshot frame is missing a section");
  if (seen[sectionDynamics] != snapshot.hasEngine || seen[sectionMissing] != snapshot.hasEngine) throw std::runtime_error("Snapshot engine section does not match its flag");
  if (seen[sectionError] != hasError || seen[sectionDevice] != snapshot.hasDevice) throw std::runtime_error("Snapshot section does not match its flag");
  if (!snapshot.hasEngine) detail::checkEngineIdle(snapshot);
  return snapshot;
}

} // namespace garak::snapshot_frame
