#include "snapshot_frame.hpp"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <iostream>
#include <limits>
#include <string>
#include <vector>

using garak::snapshot_frame::Snapshot;
using garak::snapshot_frame::decode;
using garak::snapshot_frame::encode;
using garak::snapshot_frame::headerBytes;
using garak::snapshot_frame::maxSafeInteger;

void check(bool ok, const std::string& message) { if (!ok) throw std::runtime_error(message); }
template <class F> bool throws(F&& fn) { try { fn(); } catch (const std::runtime_error&) { return true; } return false; }

Snapshot idle() { return {}; }

Snapshot rich() {
  Snapshot s;
  s.hasEngine = true; s.ready = true; s.playing = true; s.testClock = true; s.rustEngine = true;
  s.sampleRate = 44100; s.frame = -2; s.revision = static_cast<std::uint64_t>(maxSafeInteger); s.masterLevel = 0.5f;
  s.commandOverflows = 1; s.voiceOverflows = 2; s.invalidSamples = 3; s.recordingStartFrame = 10;
  s.recordedFrames = 11; s.recordingDroppedFrames = 12; s.latencyFrames = 13; s.workerThreads = 2;
  s.renderAheadTracks = 4; s.renderAheadResyncs = 5; s.midiDropped = 6;
  s.processingAuto = false; s.processingThreads = 4; s.renderAhead = garak::snapshot_frame::RenderAhead::High;
  s.levels.push_back({"drums", 0.5f});
  s.dynamics.push_back({"comp", 0.25f, 1.f});
  s.midi.push_back({"keys", 0x90, 60, 100, true, -3});
  s.midi.push_back({"keys", 0x80, 60, 0, false, 99});
  s.tracksMissingInput.push_back("mic");
  s.error = "오류";
  s.hasDevice = true;
  auto& d = s.device;
  d.configured = true; d.running = true; d.resampling = true; d.testClock = true; d.bufferAdjusted = true; d.directMonitoring = true;
  d.backend = "coreaudio"; d.inputDeviceId = "in"; d.outputDeviceId = "out"; d.name = "인터페이스"; d.errorCode = "DEVICE_LOST";
  d.sampleRate = 48000; d.bufferFrames = 128; d.inputChannels = 2; d.outputChannels = 2; d.outputChannelOffset = 2;
  d.inputDeviceSampleRate = 48000; d.outputDeviceSampleRate = 44100;
  d.inputLatencyFrames = 0; d.underruns = 3; d.overloads = 4; d.lastCallbackLoad = 0.25f; d.recoveries = 1; d.clockSource = 0;
  d.inputChannelList = {0, 2}; d.inputNames = {"Mic", "Hi-Z"}; d.outputNames = {"L", "R"};
  return s;
}

void expectSame(const Snapshot& a, const Snapshot& b) {
  check(a.ready == b.ready && a.playing == b.playing && a.recording == b.recording && a.testClock == b.testClock && a.rustEngine == b.rustEngine, "flags");
  check(a.hasEngine == b.hasEngine && a.hasDevice == b.hasDevice && a.error == b.error, "presence");
  check(a.sampleRate == b.sampleRate && a.frame == b.frame && a.revision == b.revision && a.masterLevel == b.masterLevel, "clock");
  check(a.commandOverflows == b.commandOverflows && a.voiceOverflows == b.voiceOverflows && a.invalidSamples == b.invalidSamples, "overflows");
  check(a.recordingStartFrame == b.recordingStartFrame && a.recordedFrames == b.recordedFrames && a.recordingDroppedFrames == b.recordingDroppedFrames, "recording");
  check(a.latencyFrames == b.latencyFrames && a.workerThreads == b.workerThreads && a.renderAheadTracks == b.renderAheadTracks && a.renderAheadResyncs == b.renderAheadResyncs, "workers");
  check(a.midiDropped == b.midiDropped && a.processingAuto == b.processingAuto && a.processingThreads == b.processingThreads && a.renderAhead == b.renderAhead, "settings");
  check(a.levels.size() == b.levels.size() && a.dynamics.size() == b.dynamics.size() && a.midi.size() == b.midi.size() && a.tracksMissingInput == b.tracksMissingInput, "counts");
  for (std::size_t i = 0; i < a.levels.size(); ++i) check(a.levels[i].id == b.levels[i].id && a.levels[i].peak == b.levels[i].peak, "level");
  for (std::size_t i = 0; i < a.dynamics.size(); ++i) check(a.dynamics[i].id == b.dynamics[i].id && a.dynamics[i].input == b.dynamics[i].input && a.dynamics[i].gain == b.dynamics[i].gain, "dynamics");
  for (std::size_t i = 0; i < a.midi.size(); ++i) {
    check(a.midi[i].source == b.midi[i].source && a.midi[i].status == b.midi[i].status && a.midi[i].data1 == b.midi[i].data1 && a.midi[i].data2 == b.midi[i].data2, "midi bytes");
    check(a.midi[i].hasFrame == b.midi[i].hasFrame && a.midi[i].frame == b.midi[i].frame, "midi frame");
  }
  const auto& x = a.device; const auto& y = b.device;
  check(x.configured == y.configured && x.running == y.running && x.resampling == y.resampling && x.testClock == y.testClock, "device flags");
  check(x.bufferAdjusted == y.bufferAdjusted && x.directMonitoring == y.directMonitoring && x.needsReconfigure == y.needsReconfigure, "device flags 2");
  check(x.backend == y.backend && x.inputDeviceId == y.inputDeviceId && x.outputDeviceId == y.outputDeviceId && x.name == y.name && x.error == y.error && x.errorCode == y.errorCode, "device strings");
  check(x.sampleRate == y.sampleRate && x.bufferFrames == y.bufferFrames && x.inputChannels == y.inputChannels && x.outputChannels == y.outputChannels, "device rates");
  check(x.outputChannelOffset == y.outputChannelOffset && x.inputDeviceSampleRate == y.inputDeviceSampleRate && x.outputDeviceSampleRate == y.outputDeviceSampleRate, "device offsets");
  check(x.inputLatencyFrames == y.inputLatencyFrames && x.outputLatencyFrames == y.outputLatencyFrames && x.clockSource == y.clockSource, "device optionals");
  check(x.underruns == y.underruns && x.overloads == y.overloads && x.lastCallbackLoad == y.lastCallbackLoad && x.recoveries == y.recoveries, "device counters");
  check(x.inputChannelList == y.inputChannelList && x.inputNames == y.inputNames && x.outputNames == y.outputNames, "device lists");
}

void idleBytes() {
  const auto frame = encode(idle());
  check(frame.size() == 126, "idle frame size");
  check(frame[0] == 'G' && frame[1] == 'S' && frame[2] == 'N' && frame[3] == 'P', "magic");
  check(frame[4] == 1 && frame[5] == 0 && frame[6] == 0 && frame[7] == 0, "version and flags");
  check(frame[8] == 0x80 && frame[9] == 0xBB && frame[10] == 0 && frame[11] == 0, "48000 Hz");
  for (std::size_t i = 12; i < 108; ++i) check(frame[i] == 0, "idle header is zero");
  check(frame[108] == 0xFF && frame[109] == 0 && frame[110] == 0 && frame[111] == 0, "auto processing, render-ahead off");
  const std::uint8_t tail[] = {1, 2, 0, 0, 0, 0, 0, 3, 2, 0, 0, 0, 0, 0};
  check(std::equal(frame.begin() + static_cast<std::ptrdiff_t>(headerBytes), frame.end(), std::begin(tail)), "idle sections");
  const auto back = decode(frame.data(), frame.size());
  check(!back.hasEngine && !back.hasDevice && !back.error && back.processingAuto && back.sampleRate == 48000 && back.midi.empty() && back.levels.empty(), "idle decode");
}

void roundTrip() {
  auto original = rich();
  // A null MIDI frame is stored as "no frame", whatever leftover integer was there.
  original.midi[1].hasFrame = false;
  const auto frame = encode(original);
  std::vector<std::uint8_t> padded(frame.size() + 1, 0xA5);
  std::memcpy(padded.data() + 1, frame.data(), frame.size());
  auto aligned = decode(frame.data(), frame.size());
  auto shifted = decode(padded.data() + 1, frame.size());
  original.midi[1].frame = 0;
  expectSame(original, aligned);
  expectSame(original, shifted);
  check(throws([&] { (void)decode(frame.data(), frame.size() - 1); }), "truncated frame");
  auto extra = frame; extra.push_back(0);
  check(throws([&] { (void)decode(extra.data(), extra.size()); }), "trailing byte");
  auto bad = frame; bad[0] = 0;
  check(throws([&] { (void)decode(bad.data(), bad.size()); }), "bad magic");
  bad = frame; bad[4] = 2;
  check(throws([&] { (void)decode(bad.data(), bad.size()); }), "bad version");
  bad = frame; bad[6] = static_cast<std::uint8_t>(bad[6] & ~0x20);
  check(throws([&] { (void)decode(bad.data(), bad.size()); }), "device flag cleared");
}

void rejects() {
  auto tooMany = rich();
  tooMany.levels.clear();
  for (int i = 0; i < 257; ++i) tooMany.levels.push_back({std::to_string(i), 0});
  check(throws([&] { (void)encode(tooMany); }), "257 tracks");
  auto nul = idle(); nul.hasEngine = true; nul.levels.push_back({std::string("a\0b", 3), 0});
  check(throws([&] { (void)encode(nul); }), "NUL in an id");
  auto huge = rich(); huge.revision = static_cast<std::uint64_t>(maxSafeInteger) + 1;
  check(throws([&] { (void)encode(huge); }), "integer above 2^53-1");
  auto nan = idle(); nan.masterLevel = std::numeric_limits<float>::quiet_NaN();
  check(decode(encode(nan).data(), encode(nan).size()).masterLevel == 0.f, "non-finite master becomes 0");
  auto text = idle(); text.error = "abc";
  auto frame = encode(text);
  const std::uint8_t abc[] = {'a', 'b', 'c'};
  const auto at = std::search(frame.begin(), frame.end(), std::begin(abc), std::end(abc));
  check(at != frame.end(), "error text is on the wire");
  *at = 0xFF;
  check(throws([&] { (void)decode(frame.data(), frame.size()); }), "invalid UTF-8");
  Snapshot engineLess;
  engineLess.levels.push_back({"t", 0});
  check(throws([&] { (void)encode(engineLess); }), "levels without an engine");
}

void pollLine() {
  using garak::snapshot_frame::snapshotPollId;
  check(snapshotPollId(R"({"id":12,"method":"engine.snapshot","params":{}})") == 12, "poll id");
  check(snapshotPollId(R"({"id":0,"method":"engine.snapshot","params":{}})") == 0, "poll id zero");
  check(!snapshotPollId(R"({"id":012,"method":"engine.snapshot","params":{}})"), "leading zero");
  check(!snapshotPollId(R"({"id":12,"method":"engine.snapshot","params":{"x":1}})"), "extra params");
  check(!snapshotPollId(R"({"method":"engine.snapshot","id":1,"params":{}})"), "different key order");
  check(!snapshotPollId(R"({"id":3,"method":"transport.play","params":{}})"), "other method");
}

std::string hexOf(const std::vector<std::uint8_t>& frame) {
  std::string out(frame.size() * 2, '0');
  static constexpr char digits[] = "0123456789abcdef";
  for (std::size_t i = 0; i < frame.size(); ++i) { out[i * 2] = digits[frame[i] >> 4]; out[i * 2 + 1] = digits[frame[i] & 0xf]; }
  return out;
}

void canonicalBytes() {
  // Shared with desktop/snapshotFrame.test.ts. A change on either side has to update both.
  const std::string expected =
    "47534e500100fb0044ac0000feffffffffffffffffffffffffff1f000000003f0100000000000000020000000000000003000000000000000a000000000000000b000000000000000c000000000000000d00000002000000040000000500000000000000060000000000000004020000010d000000010005006472756d730000003f021000000001000400636f6d700000803e0000803f0326000000020004006b657973903c6401fdffffffffffffff04006b657973803c000000000000000000000407000000010003006d696305080000000600ec98a4eba59806a10000009b1d000080bb0000800000000200000002000000000000000200000080bb000044ac00000000000000000000030000000000000004000000000000000000803e010000000000000000000000020002000200000000000000020000000900636f7265617564696f0200696e03006f75740f00ec9db8ed84b0ed8e98ec9db4ec8aa400000b004445564943455f4c4f535403004d6963040048692d5a01004c010052";
  check(hexOf(encode(rich())) == expected, "rich frame bytes drifted from the desktop codec");
}

int main() {
  try {
    idleBytes(); roundTrip(); rejects(); pollLine(); canonicalBytes();
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
  return 0;
}
