#include "protocol.hpp"
#include "snapshot_frame.hpp"
#include "midi_input.hpp"
#include "midi_routing.hpp"
#include "garak/device.hpp"
#include "garak/vst3.hpp"
#include <cstdlib>
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <chrono>
#include <condition_variable>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <set>
#include <thread>
#if defined(_WIN32)
#include <windows.h>
#include <mmsystem.h>
#include <io.h>
#include <fcntl.h>
#else
#include <poll.h>
#include <unistd.h>
#endif

namespace {
using namespace garak;
using namespace garak::protocol;
using Clock = std::chrono::steady_clock;
constexpr std::size_t maxLine = 64 * 1024 * 1024;
constexpr std::uint32_t scratchFrames = 4096;
std::filesystem::path pathOf(const std::string& value) { return std::filesystem::u8path(value); }

void put16(std::ostream& out, std::uint16_t v) { const char b[]{char(v),char(v>>8)}; out.write(b,2); }
void put32(std::ostream& out, std::uint32_t v) { const char b[]{char(v),char(v>>8),char(v>>16),char(v>>24)}; out.write(b,4); }
void waveHeader(std::ostream& out, std::uint32_t rate, std::uint16_t channels, std::uint64_t frames, bool floating, unsigned bits = 0) {
  if (!bits) bits = floating ? 32 : 16;
  const unsigned width = bits / 8;
  const auto bytes = frames * channels * width;
  if (bytes > 0xffffffffu - 36) throw std::runtime_error("WAV exceeds RIFF capacity");
  out.seekp(0); out.write("RIFF",4); put32(out,static_cast<std::uint32_t>(bytes+36)); out.write("WAVEfmt ",8); put32(out,16);
  put16(out,floating ? 3 : 1); put16(out,channels); put32(out,rate); put32(out,rate*channels*width);
  put16(out,static_cast<std::uint16_t>(channels*width)); put16(out,static_cast<std::uint16_t>(bits)); out.write("data",4); put32(out,static_cast<std::uint32_t>(bytes));
}

/** One non-realtime consumer drains the shared capture ring into one WAV per
 * take. Files are created before the take starts (a disk error refuses the
 * take), and the thread starts only after the engine holds the new ring. */
class RecordingSession {
 public:
  struct Take { std::string trackId, takeId, path; std::uint16_t channels = 1; std::ofstream file; std::vector<float> pcm;
    // Per take: a physical input subtracts converter + plug-in latency, an internal route only what its tap carries.
    std::uint64_t compensation = 0; bool compensationKnown = false; bool routed = false; };
  RecordingSession(RenderEngine& engine, std::uint32_t rate, std::vector<Take> takes, bool legacy)
      : engine_(engine), rate_(rate), legacy_(legacy), takes_(std::move(takes)) {
    for (auto& take : takes_) {
      take.file.open(pathOf(take.path),std::ios::binary|std::ios::out|std::ios::trunc);
      if (!take.file) throw std::runtime_error("Cannot create recording file");
      waveHeader(take.file,rate_,take.channels,0,true); take.file.flush();
      take.pcm.resize(std::size_t(scratchFrames)*take.channels); channels_+=take.channels;
    }
    frame_.resize(std::size_t(scratchFrames)*channels_);
  }
  ~RecordingSession() { finish(); }
  void begin() { thread_ = std::thread([this] { run(); }); }
  void finish() noexcept { stopping_.store(true); if (thread_.joinable()) thread_.join(); }
  [[nodiscard]] std::uint64_t frames() const noexcept { return frames_.load(); }
  [[nodiscard]] bool failed() const noexcept { return failed_.load(); }
  [[nodiscard]] bool legacy() const noexcept { return legacy_; }
  [[nodiscard]] const std::vector<Take>& takes() const noexcept { return takes_; }
  // Control thread, before begin()'s writer reads anything but the file/pcm fields.
  [[nodiscard]] std::vector<Take>& mutableTakes() noexcept { return takes_; }
  std::int64_t rawStart = 0; std::uint64_t compensation = 0; bool compensationKnown = false;
 private:
  void header() { for (auto& take : takes_) { waveHeader(take.file,rate_,take.channels,frames_.load(),true); take.file.seekp(0,std::ios::end); take.file.flush(); } }
  void run() noexcept {
    try {
      if (engine_.recordingChannels()!=channels_) throw std::runtime_error("Recording layout differs from its files");
      auto checkpoint = Clock::now();
      for (;;) {
        const auto n = engine_.drainRecording(frame_.data(),scratchFrames);
        if (n) {
          std::uint32_t offset=0;
          for (auto& take : takes_) {
            for (std::uint32_t i=0;i<n;++i) for (std::uint32_t c=0;c<take.channels;++c) take.pcm[std::size_t(i)*take.channels+c]=frame_[std::size_t(i)*channels_+offset+c];
            take.file.write(reinterpret_cast<const char*>(take.pcm.data()),std::streamsize(n)*take.channels*sizeof(float));
            if (!take.file) throw std::runtime_error("Recording disk write failed");
            offset+=take.channels;
          }
          frames_.fetch_add(n);
        } else if (stopping_.load()) break;
        else std::this_thread::sleep_for(std::chrono::milliseconds(2));
        if (Clock::now()-checkpoint>std::chrono::seconds(1)) { header(); checkpoint=Clock::now(); }
      }
      for (auto& take : takes_) { waveHeader(take.file,rate_,take.channels,frames_.load(),true); take.file.flush(); take.file.close(); }
    } catch (...) { failed_.store(true); }
  }
  RenderEngine& engine_; std::uint32_t rate_; bool legacy_; std::vector<Take> takes_; std::uint32_t channels_=0; std::vector<float> frame_;
  std::thread thread_; std::atomic<bool> stopping_{false},failed_{false}; std::atomic<std::uint64_t> frames_{0};
};

template<class T> Json optionalJson(const std::optional<T>& value) { return value?Json(*value):Json(nullptr); }
/** latency.measure: preallocated before the callback sees it, never resized while
 * published. The callback only advances `position`; the control thread reads the
 * capture after observing the final position. */
struct LatencyProbe {
  std::vector<float> pulse, captured; std::vector<std::int64_t> emitted;
  std::int32_t inputIndex = -1; std::uint64_t spacing = 0, total = 0;
  std::atomic<std::uint64_t> position{0};
};

// Physical input channels the open device interleaves into the callback.
// Prefer the device's own list (docs/AUDIO_CORE_PLAN.md); older device layers
// only expose a contiguous range from an offset.
template<class State> std::vector<std::uint32_t> inputLayoutOf(const State& s) {
  if constexpr (requires { s.inputChannelList; }) {
    if (!s.inputChannelList.empty()) return std::vector<std::uint32_t>(s.inputChannelList.begin(),s.inputChannelList.end());
  }
  std::vector<std::uint32_t> layout;
  for (std::uint32_t c=0;c<s.inputChannels && s.inputChannelOffset+c<256 && layout.size()<maxInputLayout;++c) layout.push_back(s.inputChannelOffset+c);
  return layout;
}

Json deviceJson(const DeviceState& s) {
  return {{"configured",s.configured},{"running",s.running},{"backend",s.backend},{"inputDeviceId",s.inputDeviceId},{"outputDeviceId",s.outputDeviceId},
    {"inputName",s.name},{"outputName",s.name},{"sampleRate",s.sampleRate},{"bufferFrames",s.bufferFrames},{"inputChannels",s.inputChannels},{"outputChannels",s.outputChannels},
    {"inputChannelOffset",s.inputChannelOffset},{"outputChannelOffset",s.outputChannelOffset},
    {"inputDeviceSampleRate",s.inputDeviceSampleRate},{"outputDeviceSampleRate",s.outputDeviceSampleRate},{"inputLatencyFrames",optionalJson(s.inputLatencyFrames)},
    {"outputLatencyFrames",optionalJson(s.outputLatencyFrames)},{"underruns",s.discontinuities},{"needsReconfigure",s.needsReconfigure},{"resampling",s.resampling},{"error",s.error},
    {"errorCode",s.errorCode.empty()?Json(nullptr):Json(s.errorCode)},{"inputChannelList",s.inputChannelList},{"inputNames",s.inputNames},{"outputNames",s.outputNames},
    {"bufferAdjusted",s.bufferAdjusted},{"recovering",s.recovering},{"recoveries",s.recoveries},{"suspended",s.suspended},
    {"clockSource",optionalJson(s.clockSource)},{"directMonitoring",s.directMonitoring}};
}
Json bufferJson(const std::optional<BufferCaps>& caps,const std::vector<std::uint32_t>& sizes) {
  return {{"min",caps?Json(caps->minimum):Json(nullptr)},{"max",caps?Json(caps->maximum):Json(nullptr)},{"preferred",caps?Json(caps->preferred):Json(nullptr)},
    {"granularity",caps?Json(caps->granularity):Json(nullptr)},{"sizes",sizes},{"fixed",caps.has_value()&&sizes.size()==1}};
}
Json probeJson(const DeviceProbe& p) {
  Json inputs=Json::array(),outputs=Json::array(),clocks=Json::array();
  for(const auto& c:p.inputs) inputs.push_back({{"index",c.index},{"name",c.name}});
  for(const auto& c:p.outputs) outputs.push_back({{"index",c.index},{"name",c.name}});
  for(const auto& c:p.clockSources) clocks.push_back({{"index",c.index},{"name",c.name},{"current",c.current}});
  return {{"id",p.id},{"name",p.name},{"backend",p.backend},{"inputs",inputs},{"outputs",outputs},{"sampleRates",p.sampleRates},
    {"currentSampleRate",optionalJson(p.currentSampleRate)},{"buffer",bufferJson(p.buffer,p.bufferSizes)},{"clockSources",clocks},
    {"canDirectMonitor",p.canDirectMonitor},{"inputLatencyFrames",optionalJson(p.inputLatencyFrames)},{"outputLatencyFrames",optionalJson(p.outputLatencyFrames)}};
}
Json errorDetailsJson(const DeviceErrorDetails& d) {
  Json result=Json::object();
  if(!d.supportedSampleRates.empty()) result["supported"]=d.supportedSampleRates;
  if(d.buffer) result["buffer"]=bufferJson(d.buffer,device_logic::allowedBufferSizes(*d.buffer));
  if(d.availableInputs) result["availableInputs"]=*d.availableInputs;
  if(d.availableOutputs) result["availableOutputs"]=*d.availableOutputs;
  return result;
}
// The synthetic clock behaves like a fixed two-in/two-out interface so CI can
// exercise probing, buffer snapping, channel lists and suspend/resume.
constexpr BufferCaps testBufferCaps{16,4096,128,16};
Json descriptorJson(const PluginDescriptor& p) { return {{"classId",p.classId},{"name",p.name},{"vendor",p.vendor},{"version",p.version},{"category",p.category},{"isInstrument",p.isInstrument}}; }
float finite32(float value) { return std::isfinite(value) ? value : 0.f; }
const char* renderAheadName(snapshot_frame::RenderAhead mode) {
  return mode==snapshot_frame::RenderAhead::High ? "high" : mode==snapshot_frame::RenderAhead::Normal ? "normal" : "off";
}
// Transport replies still return this JSON object. The 40 ms poll encodes the same fields as a frame.
Json snapshotJson(const snapshot_frame::Snapshot& s) {
  const auto number=[](float value){ return Json(finite32(value)); };
  Json levels=Json::object();
  for (const auto& level : s.levels) levels[level.id]=number(level.peak);
  Json result={{"type","state"},{"ready",s.ready},{"playing",s.playing},{"frame",s.frame},{"sampleRate",s.sampleRate},{"masterLevel",number(s.masterLevel)},{"levels",std::move(levels)},{"testClock",s.testClock},
    {"processingThreads",s.processingAuto?Json("auto"):Json(s.processingThreads)},{"renderAhead",renderAheadName(s.renderAhead)}};
  if (s.hasDevice) {
    const auto& d=s.device;
    result["device"]={{"configured",d.configured},{"running",d.running},{"backend",d.backend},{"inputDeviceId",d.inputDeviceId},{"outputDeviceId",d.outputDeviceId},
      {"inputName",d.name},{"outputName",d.name},{"sampleRate",d.sampleRate},{"bufferFrames",d.bufferFrames},{"inputChannels",d.inputChannels},{"outputChannels",d.outputChannels},
      {"inputChannelOffset",d.inputChannelOffset},{"outputChannelOffset",d.outputChannelOffset},
      {"inputDeviceSampleRate",d.inputDeviceSampleRate},{"outputDeviceSampleRate",d.outputDeviceSampleRate},
      {"inputLatencyFrames",d.inputLatencyFrames?Json(*d.inputLatencyFrames):Json(nullptr)},{"outputLatencyFrames",d.outputLatencyFrames?Json(*d.outputLatencyFrames):Json(nullptr)},
      {"underruns",d.underruns},{"needsReconfigure",d.needsReconfigure},{"resampling",d.resampling},{"error",d.error},
      {"errorCode",d.errorCode.empty()?Json(nullptr):Json(d.errorCode)},{"inputChannelList",d.inputChannelList},{"inputNames",d.inputNames},{"outputNames",d.outputNames},
      {"bufferAdjusted",d.bufferAdjusted},{"recovering",d.recovering},{"recoveries",d.recoveries},{"suspended",d.suspended},
      {"clockSource",d.clockSource?Json(*d.clockSource):Json(nullptr)},{"directMonitoring",d.directMonitoring},
      {"testClock",d.testClock},{"overloads",d.overloads},{"lastCallbackLoad",number(d.lastCallbackLoad)}};
  }
  if (s.error) result["error"]=*s.error;
  if (s.hasEngine) {
    Json dynamics=Json::object();
    for (const auto& item : s.dynamics) dynamics[item.id]={{"input",number(item.input)},{"gain",number(item.gain)}};
    result.update({{"revision",s.revision},{"recording",s.recording},{"recordingStartFrame",s.recordingStartFrame},{"recordedFrames",s.recordedFrames},
      {"recordingDroppedFrames",s.recordingDroppedFrames},{"latencyFrames",s.latencyFrames},{"commandOverflows",s.commandOverflows},{"voiceOverflows",s.voiceOverflows},{"invalidSamples",s.invalidSamples},
      {"workerThreads",s.workerThreads},{"renderAheadTracks",s.renderAheadTracks},{"renderAheadResyncs",s.renderAheadResyncs},{"rustEngine",s.rustEngine}});
    result["dynamics"]=std::move(dynamics);
    result["tracksMissingInput"]=s.tracksMissingInput;
  }
  return result;
}

class Host {
 public:
  explicit Host(bool testClock):test_(testClock) {}
  // The protocol loop lives outside this class. Only the 40 ms poll reads a frame directly.
  std::vector<std::uint8_t> pollSnapshot() { return snapshotFrame(); }
  ~Host() { close(); }
  void service() {
    if (test_ && configured_ && engine_ && testState_.running) {
      const auto now=Clock::now(); int count=0;
      while (now>=nextTest_ && count++<8) {
        const auto frames=testState_.bufferFrames;
        if (testState_.inputChannels) {
          // A latency probe hears the previous callback's output: a loopback
          // cable with exactly one buffer of round trip on the synthetic clock.
          const bool loopback=probe_.load(std::memory_order_acquire)!=nullptr;
          for (std::uint32_t i=0;i<frames;++i) { const float v=loopback?testOutput_[i*2]:testTone_?float(.15*std::sin(testPhase_)):0; testPhase_+=6.283185307179586*220/testState_.sampleRate; for(std::uint32_t c=0;c<testState_.inputChannels;++c) testInput_[std::size_t(i)*testState_.inputChannels+c]=v; }
        }
        callback(this,testOutput_.data(),testState_.inputChannels?testInput_.data():nullptr,frames,testState_.inputChannels);
        nextTest_+=std::chrono::nanoseconds(std::int64_t(1e9*frames/testState_.sampleRate));
      }
      if (count>=8) nextTest_=now;
    }
    if (!test_) device_.service();
    if (engine_) engine_->collectRetired();
    const auto epoch=callbacks_.load();
    std::erase_if(retiredPreview_,[epoch](const auto& item){return epoch>=item.first;});
    std::erase_if(retiredRoutes_,[epoch](const auto& item){return epoch>=item.first;});
    for (auto& [id,p]:plugins_) {
      p.processor->service();
      const auto status=p.processor->status();
      if (status.faulted || status.restartFlags) {
        pluginError_="VST3 "+id+": "+(status.error.empty()?"플러그인 구성이 변경되었습니다. 재생을 멈추고 오디오 장치를 다시 연결해주세요.":status.error);
        if (!test_) device_.stop();
        else testState_.running=false;
        configured_=false;
      }
    }
    const auto epoch2=callbacks_.load();
    std::erase_if(retiredProbes_,[epoch2](const auto& item){return epoch2>=item.first;});
    if (recording_ && (recording_->failed() || (engine_ && engine_->snapshot().recordingDroppedFrames))) {
      if (!recordingError_) { recordingError_=true; (void)engine_->stopRecording(); }
    }
  }
  Json request(const std::string& method,const Json& a,std::string_view blob={}) {
    if (method=="hello") return {{"protocol",1},{"engine","garak-native"},{"testClock",test_},{"vst3",vst3Available()},{"midiInput",true},{"midiDevices",midi::MidiInputManager::supported()},{"backends",DeviceHost::availableBackends()},
      {"wavetable",{{"protocolVersion",1},{"schemaFingerprint",garak::wavetableSchemaFingerprint()},{"minimumSampleRate",22050},{"maximumSampleRate",192000}}},
      // 옥구슬 EP / 한밤 106 / 엠버 RB706 render in the Rust engine like every built-in instrument.
      {"vintage",{{"protocolVersion",1},{"available",true},{"instruments",Json::array({"okgu-ep","hanbam-106","ember-rb706"})}}},
      // Every graph renders in the unified Rust engine since 0.3.3 (docs/RUST_ENGINE.md 10); kept for diagnostics.
      {"rustEngine",{{"available",true},{"requested",true}}}};
    if (method.rfind("midi.",0)==0) return midiRequest(method,a);
    if (method=="devices.list") {
      Json result=Json::array();
      if (test_) return Json::array({{{"id","test-device"},{"name","Test clock (no audio hardware)"},{"backend","test"},{"inputChannels",2},{"outputChannels",2},{"isDefault",true}}});
      for(const auto& d:DeviceHost::enumerate(a.value("backend",std::string{}))) result.push_back({{"id",d.id},{"name",d.name},{"backend",d.backend},{"inputChannels",d.inputChannels},{"outputChannels",d.outputChannels},{"isDefault",d.isDefault},{"sampleRates",d.sampleRates},{"bufferSizes",d.bufferSizes}});
      return result;
    }
    if (method=="engine.configure") return configure(a);
    if (method=="engine.close") { close(); return Json::object(); }
    if (method=="test.fault") {
      if(!test_) throw std::runtime_error("Test fault injection is not enabled");
      requireEngine();
      // CLI smoke harness only: leave the capture ring intact while stopping
      // the synthetic callback, just as a failed device leaves a partial take.
      configured_=false; testState_.running=false; testState_.needsReconfigure=true;
      testState_.error="Injected test device failure";
      return snapshot();
    }
    if (method=="asset.load") return loadAsset(a);
    if (method=="samples.register") { auto set=sampleSet(a); for(const auto& z:set.zones) if(!assets_.contains(z.assetId)) throw std::runtime_error("Sample asset is missing"); for(const auto& z:set.releaseZones) if(!assets_.contains(z.assetId)) throw std::runtime_error("Release sample asset is missing"); sets_[set.id]=std::move(set); return Json::object(); }
    // project.set: a complete timeline; project.patch: the changed tracks only (docs/RENDER_DIFF_PROTOCOL.md).
    // Both reach the engine as RenderEngine::update(), which applies the smallest diff to the running graph.
    if (method=="project.set" || method=="project.patch") {
      if (method=="project.patch" && (!engine_ || project_.projectId.empty())) throw std::runtime_error("project.patch needs a project; send project.set first");
      auto project=method=="project.set"?timeline(a.at("timeline"),blob):patchTimeline(project_,a,blob);
      if (engine_ && configured_ && project.sampleRate!=engine_->snapshot().sampleRate) throw std::runtime_error("Project and device sample rates differ; configure the device first");
      if (!engine_) { engine_=std::make_unique<RenderEngine>(project.sampleRate,scratchFrames); engine_->setProcessing(processingOptions(true)); applyMetronome(); }
      if(a.value("awaitApplied",false))requireEngine();
      const auto began=Clock::now();
      const auto applied=engine_->update(project,assets_,sets_,resolver(false));
      const auto micros=std::chrono::duration_cast<std::chrono::microseconds>(Clock::now()-began).count();
      project_=std::move(project); prunePlugins(); publishMidiRoutes();
      if(a.value("awaitApplied",false))awaitApplied(applied.ticket);
      const char* kind=applied.kind==UpdateResult::Kind::Full?"full":applied.kind==UpdateResult::Kind::Tracks?"tracks":applied.kind==UpdateResult::Kind::Diff?"diff":"none";
      return {{"revision",project_.revision},{"applied",kind},{"replacedTracks",applied.replacedTracks},{"updateMicros",micros}};
    }
    if (method=="render.wav") return render(a);
    if (method=="render.tail") return render(a,true);
    if (method=="metronome.set") return setMetronome(a);
    if (method=="device.controlPanel" || method=="devices.controlPanel") { if(test_) return Json::object(); device_.showControlPanel(a.value("backend",std::string{}),a.value("deviceId",std::string{})); return Json::object(); }
    if (method=="devices.probe") return probeJson(test_?testProbe():device_.probe(string(a,"backend",32),a.value("deviceId",std::string{})));
    if (method.rfind("device.",0)==0) return deviceRequest(method,a);
    // Analysis taps for the open editors (EQ/filter spectrum, utility scope, guitar-rig tuner; docs/RUST_ENGINE.md
    // 5.7): `taps` [{trackId, deviceId, tuner}] in slot order (an unknown device is a silent slot), then
    // `analysis.read` returns each slot's latest garak::analysisFrames stereo frames, oldest first, as base64 float32.
    if (method=="analysis.set") {
      std::vector<AnalysisTap> taps;
      if (a.contains("taps")) {
        const auto& list=a.at("taps");
        if (!list.is_array() || list.size()>analysisSlots) throw std::runtime_error("Invalid analysis taps");
        for (const auto& item:list) {
          AnalysisTap tap; tap.tuner=item.value("tuner",false);
          const auto trackId=string(item,"trackId",200), deviceId=string(item,"deviceId",200);
          for (std::size_t i=0;i<project_.tracks.size()&&tap.track<0;++i) {
            if (project_.tracks[i].id!=trackId) continue;
            const auto& inserts=project_.tracks[i].inserts;
            for (std::size_t k=0;k<inserts.size();++k) if (inserts[k].id==deviceId) { tap.track=static_cast<std::int32_t>(i); tap.insert=static_cast<std::int32_t>(k); break; }
          }
          taps.push_back(tap);
        }
      }
      // Not awaited: the taps apply with the callback (none while the device is stopped, and nothing to show then).
      if (engine_) (void)engine_->setAnalysis(taps);
      return {{"slots",taps.size()}};
    }
    if (method=="analysis.read") {
      const auto count=static_cast<std::uint32_t>(integer(a,"slots",0,analysisSlots,0));
      Json data=Json::array(); std::uint64_t version=0;
      std::vector<float> slot(static_cast<std::size_t>(analysisFrames)*2);
      for (std::uint32_t k=0;k<count;++k) {
        const auto v=engine_?engine_->readAnalysis(k,slot):0;
        if (!v) { data.push_back(nullptr); continue; }
        version=std::max(version,v);
        std::vector<std::uint8_t> bytes(slot.size()*sizeof(float));
        std::memcpy(bytes.data(),slot.data(),bytes.size());
        data.push_back(base64(bytes));
      }
      return {{"version",version},{"frames",analysisFrames},{"data",data}};
    }
    // A device/plugin fault must not prevent a captured take being finalized.
    if(method!="record.stop") requireEngine();
    if (method=="transport.play") { awaitApplied(engine_->play(integer(a,"countInFrames",0,std::int64_t(engine_->snapshot().sampleRate)*60,0))); return snapshot(); }
    if (method=="transport.pause") { awaitApplied(engine_->pause()); return snapshot(); }
    if (method=="transport.stop") { awaitApplied(engine_->stop()); clearPreview(); return snapshot(); }
    if (method=="transport.seek") { awaitApplied(engine_->seek(integer(a,"frame",0,project_.lengthFrames,0))); return snapshot(); }
    if (method=="note.preview") {
      const auto pitch=static_cast<int>(integer(a,"pitch",0,127,60)); const auto velocity=static_cast<float>(number(a,"velocity",0,4,.8));
      const auto frames=std::uint32_t(number(a,"durationSeconds",.01,10,.5)*currentDevice().sampleRate);
      if (a.contains("trackId") && a.at("trackId").is_string() && !a.at("trackId").get<std::string>().empty()) { awaitApplied(engine_->previewNote(trackIndex(a.at("trackId").get<std::string>()),pitch,velocity,frames)); }
      else {
        auto audition=source(a.at("source"));
        if(audition.kind!=TrackSource::Kind::BuiltinSynth && audition.kind!=TrackSource::Kind::BuiltinSampled && audition.kind!=TrackSource::Kind::NativeWavetable) throw std::runtime_error("Standalone audition supports built-in instruments only");
        preview(std::move(audition),pitch,velocity,frames);
      }
      return Json::object();
    }
    if (method=="note.on" || method=="note.off") {
      const auto index=trackIndex(string(a,"trackId")); const auto pitch=static_cast<int>(integer(a,"pitch",0,127,60)); const auto id=static_cast<std::int32_t>(integer(a,"noteId",0,2000000000,0));
      awaitApplied(method=="note.on"?engine_->noteOn(index,pitch,static_cast<float>(number(a,"velocity",0,4,.8)),id):engine_->noteOff(index,pitch,id));
      return Json::object();
    }
    // Live MIDI controller (docs/MIDI_CONTROLLERS.md): 0..127 CC, 128 channel pressure, 129 pitch bend
    // (-8192..8191), 130 program change, 131 built-in pitch-bend range (0..48 semitones).
    if(method=="note.control") {
      const auto controller=static_cast<int>(integer(a,"controller",0,controllerCount-1,64)),value=static_cast<int>(integer(a,"value",-8192,8191,0));
      if(!validControllerValue(controller,value)) throw std::runtime_error("Invalid MIDI controller value");
      awaitApplied(engine_->controlChange(trackIndex(string(a,"trackId")),controller,value)); return Json::object();
    }
    if(method=="note.allOff") { awaitApplied(engine_->allNotesOff(trackIndex(string(a,"trackId")))); return Json::object(); }
    if (method=="latency.measure") return measureLatency(a);
    if (method=="monitor.set") {
      std::vector<std::uint32_t> tracks;
      if(a.value("enabled",false)) {
        const auto& ids=a.at("trackIds"); if(!ids.is_array() || ids.size()>256) throw std::runtime_error("Invalid monitor tracks");
        for(const auto& id:ids) tracks.push_back(trackIndex(id.get<std::string>()));
        // Tracks whose input is another track or the master monitor the graph, not the device input.
        const bool physical=std::any_of(tracks.begin(),tracks.end(),[&](std::uint32_t t){const auto& track=project_.tracks[t];return !(track.route&&track.source.kind==TrackSource::Kind::Audio);});
        if(physical && !currentDevice().inputChannels) throw std::runtime_error("Enable the native input device before monitoring");
      }
      awaitApplied(engine_->setMonitoring(tracks)); return Json::object();
    }
    if (method=="record.start") return startRecording(a);
    if (method=="record.stop") {
      if(!recording_ || !engine_) throw std::runtime_error("No active recording");
      const auto ticket=engine_->stopRecording();
      if(configured_ && currentDevice().running) awaitApplied(ticket);
      else {
        // The callback is joined/stopped before the control thread consumes its
        // final command. No synthetic input frames are added to the take.
        if(!test_) device_.stop();
        std::array<float,2> scratch{}; engine_->render(scratch.data(),nullptr,0,0);
        recordingError_=true;
      }
      const auto s=engine_->snapshot(); recording_->finish();
      const auto& r=*recording_; const bool failed=recordingError_ || r.failed() || s.recordingDroppedFrames;
      Json takes=Json::array();
      for(const auto& take:r.takes()) {
        Json item={{"trackId",take.trackId},{"takeId",take.takeId},{"path",take.path},{"startFrame",r.rawStart-std::int64_t(take.compensation)},{"rawStartFrame",r.rawStart},
          {"compensationFrames",take.compensation},{"compensationKnown",take.compensationKnown},{"frames",r.frames()},{"sampleRate",s.sampleRate},{"channels",take.channels}};
        if(failed) item["error"]="장치·플러그인 또는 녹음 오류로 중단되었습니다. 복구 폴더에 받은 오디오를 보관했습니다.";
        takes.push_back(std::move(item));
      }
      Json result={{"takes",takes},{"sampleRate",s.sampleRate}};
      // A single { trackId } start keeps its former flat response as well.
      if(r.legacy()) for(const auto& [key,value]:takes[0].items()) if(key!="trackId"&&key!="takeId") result[key]=value;
      recording_.reset(); return result;
    }
    if (method=="output.test") { toneRemaining_.store(a.value("active",true)?currentDevice().sampleRate*2:0); return Json::object(); }
    if (method=="test.input") { if(!test_) throw std::runtime_error("Test input is not enabled"); testTone_=a.value("active",true); return Json::object(); }
    if (method.rfind("plugins.",0)==0) return pluginRequest(method,a);
    throw std::runtime_error("Unknown native audio method: "+method);
  }
 private:
  struct PluginEntry { PluginSpec spec; std::shared_ptr<Vst3Processor> processor; };
  static bool sameModuleState(const PluginSpec& a,const PluginSpec& b) { return a.path==b.path && a.classId==b.classId && a.state==b.state && a.controllerState==b.controllerState && a.isInstrument==b.isInstrument; }
  PluginResolver resolver(bool offline,std::vector<std::shared_ptr<Vst3Processor>>* renderedPlugins=nullptr) {
    return [this,offline,renderedPlugins](const PluginSpec& spec,double rate,std::uint32_t block)->std::shared_ptr<PluginProcessor> {
      if(offline) {
        auto processor=std::make_shared<Vst3Processor>(spec,rate,block,true);
        if(renderedPlugins) renderedPlugins->push_back(processor);
        return processor;
      }
      auto found=plugins_.find(spec.instanceId);
      if(found!=plugins_.end() && sameModuleState(found->second.spec,spec)) {
        for(const auto& [id,value]:spec.parameters) if(!found->second.spec.parameters.contains(id)||found->second.spec.parameters[id]!=value) found->second.processor->setParameter(id,value);
        found->second.spec.parameters=spec.parameters; return found->second.processor;
      }
      auto processor=std::make_shared<Vst3Processor>(spec,rate,block,false);
      plugins_[spec.instanceId]={spec,processor}; return processor;
    };
  }
  void prunePlugins() {
    std::set<std::string> active;
    // Bypass must preserve the editor state until its serialized slot is removed.
    for(const auto& t:project_.tracks) { if(t.source.kind==TrackSource::Kind::Vst3) active.insert(t.source.plugin.instanceId); for(const auto& i:t.inserts) if(i.type=="vst3") active.insert(i.plugin.instanceId); }
    std::erase_if(plugins_,[&](const auto& entry){return !active.contains(entry.first);});
  }
  Json pluginRequest(const std::string& method,const Json& a) {
    const auto id=string(a,"instanceId"); const auto found=plugins_.find(id);
    if(found==plugins_.end()) {
      if(method=="plugins.state" && a.value("allowUnloaded",false)) {
        for(const auto& track:project_.tracks) {
          if(!track.enabled && track.source.kind==TrackSource::Kind::Vst3 && track.source.plugin.instanceId==id) return nullptr;
          for(const auto& insert:track.inserts)
            if(insert.type=="vst3" && (!insert.enabled || !track.enabled) && insert.plugin.instanceId==id) return nullptr;
        }
      }
      throw std::runtime_error("Plugin instance is not loaded");
    }
    auto& p=*found->second.processor;
    if(method=="plugins.parameters") { Json result=Json::array(); for(const auto& v:p.parameters()) result.push_back({{"id",std::to_string(v.id)},{"title",v.title},{"min",0},{"max",1},{"defaultValue",v.defaultValue},{"value",v.value},{"stepCount",v.stepCount},{"units",v.units},{"readOnly",v.readOnly},{"hidden",v.hidden}}); return result; }
    if(method=="plugins.parameter") {
      std::string key=a.at("id").is_string()?a.at("id").get<std::string>():a.at("id").dump(); std::uint32_t parameter=0; const auto parsed=std::from_chars(key.data(),key.data()+key.size(),parameter);
      if(parsed.ec!=std::errc{}||parsed.ptr!=key.data()+key.size()) throw std::runtime_error("Invalid plugin parameter ID");
      const auto value=number(a,"value",0,1,0); p.setParameter(parameter,value); found->second.spec.parameters[parameter]=value; return Json::object();
    }
    if(method=="plugins.editor") { if(a.value("open",true)) p.openEditor(); else p.closeEditor(); return Json::object(); }
    if(method=="plugins.state") {
      if(engine_->snapshot().playing || recording_) throw std::runtime_error("Pause playback before saving opaque plugin state");
      if(!test_) device_.stop();
      try { const auto state=p.saveState(); if(!test_) device_.start(); return {{"component",base64(state.component)},{"controller",base64(state.controller)}}; }
      catch(...) { if(!test_) device_.start(); throw; }
    }
    throw std::runtime_error("Unknown plugin operation");
  }
  [[nodiscard]] bool recordingActive() const { return recording_!=nullptr; }
  DeviceProbe testProbe() const {
    DeviceProbe p; p.id="test-device"; p.name="Test clock (no audio hardware)"; p.backend="test";
    p.inputs={{0,"Input 1"},{1,"Input 2"}}; p.outputs={{0,"Output 1"},{1,"Output 2"}};
    p.sampleRates.assign(std::begin(device_logic::kProbeSampleRates),std::end(device_logic::kProbeSampleRates));
    p.currentSampleRate=testState_.configured?testState_.sampleRate:48000;
    p.buffer=testBufferCaps; p.bufferSizes=device_logic::allowedBufferSizes(testBufferCaps);
    p.clockSources={{0,"Internal",true}};
    return p;
  }
  // device.clockSource/directMonitor/suspend/resume. Each answers the device state.
  Json deviceRequest(const std::string& method,const Json& a) {
    requireEngine();
    if(method=="device.clockSource") {
      const auto index=static_cast<std::int32_t>(integer(a,"index",0,255,0));
      if(test_) { if(index!=0) throw std::invalid_argument("The test clock has no clock source "+std::to_string(index)+"."); }
      else device_.setClockSource(index);
    } else if(method=="device.directMonitor") {
      if(!a.contains("enabled") || !a.at("enabled").is_boolean()) throw std::runtime_error("Missing boolean: enabled");
      if(test_) throw std::runtime_error("The test clock does not offer direct monitoring control.");
      device_.setDirectMonitoring(a.at("enabled").get<bool>());
    } else if(method=="device.suspend" || method=="device.resume") {
      if(recordingActive()) throw std::runtime_error("Stop recording before releasing or reopening the audio device");
      const bool suspend=method=="device.suspend";
      if(test_) {
        if(testState_.suspended!=suspend) { testState_.suspended=suspend; testState_.running=!suspend; nextTest_=Clock::now(); }
      } else if(suspend) device_.suspend();
      else device_.resume();
    } else throw std::runtime_error("Unknown native audio method: "+method);
    auto result=deviceJson(currentDevice()); result["testClock"]=test_; return result;
  }
  DeviceState currentDevice() const { return test_?testState_:device_.state(); }
  Json startRecording(const Json& a) {
    if(recording_) throw std::runtime_error("Recording is already active");
    const auto device=currentDevice();
    if(!engine_->snapshot().playing) throw std::runtime_error("Start transport playback before recording");
    // { trackId, path } is the former single take; { takes: [{ trackId, path, takeId? }] } records them all at once.
    const bool legacy=!a.contains("takes");
    std::vector<Json> requests;
    if(legacy) requests.push_back(a);
    else {
      const auto& list=a.at("takes");
      if(!list.is_array() || list.empty() || list.size()>maxRecordingTakes) throw std::runtime_error("Invalid recording takes");
      for(const auto& item:list) { if(!item.is_object()) throw std::runtime_error("Invalid recording take"); requests.push_back(item); }
    }
    std::vector<std::uint32_t> indices; std::set<std::string> paths; std::vector<RecordingSession::Take> takes;
    for(const auto& item:requests) {
      RecordingSession::Take take; take.trackId=string(item,"trackId"); take.path=string(item,"path",32768);
      if(item.contains("takeId")) take.takeId=string(item,"takeId",128);
      const auto index=trackIndex(take.trackId);
      if(std::find(indices.begin(),indices.end(),index)!=indices.end()) throw std::runtime_error("A track can record only one take at a time");
      if(project_.tracks[index].source.kind!=TrackSource::Kind::Audio) throw std::runtime_error("Recording requires an audio track");
      if(!paths.insert(take.path).second) throw std::runtime_error("Recording takes need separate files");
      indices.push_back(index); takes.push_back(std::move(take));
    }
    const auto plan=engine_->planRecording(indices);
    // Tracks whose input is another track or the master (docs/TRACK_INPUT_ROUTING.md) need no device input.
    if(!device.inputChannels && std::any_of(plan.begin(),plan.end(),[](const RecordingTake& take){return !take.routed;})) throw std::runtime_error("Native input is not configured");
    for(std::size_t i=0;i<plan.size();++i) {
      // Recording silence from an unopened channel would look like a successful take.
      if(!plan[i].routed && plan[i].route.missing) throw DeviceError(DeviceErrorCode::ChannelsUnavailable,"The input selected for track "+takes[i].trackId+" is not open on this audio device");
      takes[i].channels=std::uint16_t(plan[i].route.channels);takes[i].routed=plan[i].routed;
    }
    recordingError_=false;
    recording_=std::make_unique<RecordingSession>(*engine_,device.sampleRate,std::move(takes),legacy);
    try { awaitApplied(engine_->startRecording(plan)); recording_->begin(); } catch(...) { recording_.reset(); throw; }
    const auto s=engine_->snapshot(); auto& r=*recording_;
    r.rawStart=s.recordingStartFrame;
    r.compensation=std::uint64_t(device.inputLatencyFrames.value_or(0))+device.outputLatencyFrames.value_or(0)+s.latencyFrames;
    r.compensationKnown=device.inputLatencyFrames.has_value()&&device.outputLatencyFrames.has_value();
    // An internal route is captured on the callback frames its source renders: no converter latency, and
    // only the graph's plug-in delay when the tap sits after the inserts (post-FX, post-fader, master).
    for(std::size_t i=0;i<plan.size();++i) {
      auto& take=r.mutableTakes()[i];
      if(take.routed){take.compensation=!plan[i].routeDelayed?0:plan[i].routeMasterFeed?s.latencyFrames:s.senderLatencyFrames;take.compensationKnown=true;}
      else {take.compensation=r.compensation;take.compensationKnown=r.compensationKnown;}
    }
    Json list=Json::array();
    for(const auto& take:r.takes()) list.push_back({{"trackId",take.trackId},{"takeId",take.takeId},{"path",take.path},{"channels",take.channels},{"startFrame",r.rawStart-std::int64_t(take.compensation)},
      {"rawStartFrame",r.rawStart},{"compensationFrames",take.compensation},{"compensationKnown",take.compensationKnown}});
    Json result={{"takes",list},{"sampleRate",s.sampleRate}};
    const auto& first=r.takes()[0];
    if(legacy) result.update({{"startFrame",r.rawStart-std::int64_t(first.compensation)},{"rawStartFrame",r.rawStart},{"compensationFrames",first.compensation},
      {"compensationKnown",first.compensationKnown},{"channels",first.channels}});
    return result;
  }
  Json measureLatency(const Json& a) {
    const auto device=currentDevice();
    if(recording_ || engine_->snapshot().playing) throw std::runtime_error("Stop playback before measuring latency");
    if(!device.running) throw std::runtime_error("The audio device is not running");
    if(a.contains("outputChannelOffset") && std::uint32_t(integer(a,"outputChannelOffset",0,255,0))!=device.outputChannelOffset)
      throw std::runtime_error("Configure the audio device with this output pair before measuring");
    if(a.contains("sampleRate") && std::uint32_t(integer(a,"sampleRate",8000,192000,48000))!=device.sampleRate)
      throw std::runtime_error("Configure the audio device at this sample rate before measuring");
    const auto physical=std::uint32_t(integer(a,"inputChannel",0,255,0));
    if(!a.contains("inputChannel")) throw std::runtime_error("Missing number: inputChannel");
    const auto layout=inputLayoutOf(device); const auto found=std::find(layout.begin(),layout.end(),physical);
    if(found==layout.end() || std::uint32_t(found-layout.begin())>=device.inputChannels) throw std::runtime_error("The measured input channel is not open on this audio device");
    constexpr std::uint32_t attempts=5;
    auto probe=std::make_unique<LatencyProbe>(); probe->pulse=latencyPulse(device.sampleRate);
    const auto maxLag=std::int64_t(device.sampleRate)*35/100;
    probe->spacing=std::uint64_t(maxLag)+probe->pulse.size()+device.sampleRate/20; probe->total=probe->spacing*attempts;
    probe->captured.assign(probe->total,0.f); probe->inputIndex=std::int32_t(found-layout.begin());
    for(std::uint32_t k=0;k<attempts;++k) probe->emitted.push_back(std::int64_t(k*probe->spacing));
    auto* active=probe.get(); probe_.store(active,std::memory_order_release);
    const auto retire=[&]{ probe_.store(nullptr,std::memory_order_release); retiredProbes_.emplace_back(callbacks_.load()+2,std::move(probe)); };
    const auto until=Clock::now()+std::chrono::milliseconds(1000*active->total/device.sampleRate+3000);
    while(active->position.load(std::memory_order_acquire)<active->total) {
      service(); pumpNativeEvents();
      if(Clock::now()>until || !currentDevice().running) { retire(); throw std::runtime_error("The audio callback stopped during latency measurement"); }
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    const auto detection=detectLatency(active->captured,active->pulse,active->emitted,maxLag);
    retire();
    const auto reported=device.inputLatencyFrames&&device.outputLatencyFrames?Json(std::uint64_t(*device.inputLatencyFrames)+*device.outputLatencyFrames):Json(nullptr);
    Json result={{"roundTripFrames",detection.roundTripFrames?Json(*detection.roundTripFrames):Json(nullptr)},{"reportedFrames",reported},
      {"extraFrames",detection.roundTripFrames&&!reported.is_null()?Json(*detection.roundTripFrames-reported.get<std::int64_t>()):Json(nullptr)},
      {"confidence",detection.confidence},{"attempts",detection.attempts},{"detected",detection.detected},{"sampleRate",device.sampleRate}};
    if(!detection.roundTripFrames) result["message"]="측정 신호를 찾지 못했습니다. 선택한 출력과 입력을 케이블로 연결하고 입력 레벨을 확인해주세요.";
    return result;
  }
  // Tracks whose explicit input names a channel the open device does not deliver.
  std::vector<std::string> tracksMissingInput(const DeviceState& device) const {
    std::vector<std::string> missing;
    if(!device.configured || !device.inputChannels) return missing;
    std::vector<std::uint8_t> layout; for(const auto c:inputLayoutOf(device)) layout.push_back(std::uint8_t(c));
    for(const auto& t:project_.tracks)
      if(t.input && t.source.kind==TrackSource::Kind::Audio && routeInput(t.input,layout,device.inputChannels,0,-1).missing) missing.push_back(t.id);
    return missing;
  }
  void requireEngine() const { if(!engine_ || !configured_) throw std::runtime_error("Configure a native audio device first"); }
  std::uint32_t trackIndex(const std::string& id) const {
    const auto found=std::find_if(project_.tracks.begin(),project_.tracks.end(),[&](const auto& track){return track.id==id;});
    if(found==project_.tracks.end()) throw std::runtime_error("Track is missing");
    return static_cast<std::uint32_t>(std::distance(project_.tracks.begin(),found));
  }
  static DeviceConfig deviceConfig(const Json& a) {
    DeviceConfig config;
    config.backend=string(a,"backend",32); config.sampleRate=std::uint32_t(integer(a,"sampleRate",8000,192000,48000));
    if(a.contains("bufferFrames") && a.at("bufferFrames").is_string()) {
      if(a.at("bufferFrames").get<std::string>()!="driver") throw std::runtime_error("Invalid bufferFrames");
      config.bufferFrames=device_logic::kDriverBuffer;
    } else config.bufferFrames=std::uint32_t(integer(a,"bufferFrames",16,16384,128));
    config.inputDeviceId=a.value("inputDeviceId",std::string{}); config.outputDeviceId=a.value("outputDeviceId",std::string{});
    // inputChannelList wins over the legacy contiguous 0..2-channel selection.
    if(a.contains("inputChannelList") && !a.at("inputChannelList").is_null()) {
      const auto& list=a.at("inputChannelList");
      if(!list.is_array() || list.size()>device_logic::kMaxInputChannels) throw std::runtime_error("Invalid inputChannelList");
      for(const auto& item:list) {
        if(!item.is_number_integer() || item.get<std::int64_t>()<0 || item.get<std::int64_t>()>device_logic::kMaxPhysicalChannel) throw std::runtime_error("Invalid input channel index");
        config.inputChannelList.push_back(item.get<std::uint32_t>());
      }
      device_logic::validateInputList(config.inputChannelList);
      config.inputChannels=std::uint32_t(config.inputChannelList.size()); config.inputChannelOffset=config.inputChannelList.empty()?0:config.inputChannelList.front();
    } else {
      config.inputChannels=std::uint32_t(integer(a,"inputChannels",0,2,0)); config.inputChannelOffset=std::uint32_t(integer(a,"inputChannelOffset",0,255,0));
    }
    config.outputChannelOffset=std::uint32_t(integer(a,"outputChannelOffset",0,255,0)); config.lowLatencyMonitoring=a.value("lowLatencyMonitoring",true); config.exclusive=a.value("exclusive",false);
    if(a.contains("clockSource") && !a.at("clockSource").is_null()) config.clockSource=static_cast<std::int32_t>(integer(a,"clockSource",0,255,0));
    config.directMonitoring=a.value("directMonitoring",false);
    return config;
  }
  void configureTestClock(const DeviceConfig& config) {
    const auto probe=testProbe(); const auto inputs=resolvedInputList(config);
    device_logic::validateInputList(inputs);
    if(!device_logic::inputsAvailable(inputs,2) || !device_logic::outputPairAvailable(config.outputChannelOffset,2)) {
      DeviceErrorDetails details; details.availableInputs=2; details.availableOutputs=2;
      throw DeviceError(DeviceErrorCode::ChannelsUnavailable,"The test clock has two inputs and one stereo output pair.",details);
    }
    if(std::find(probe.sampleRates.begin(),probe.sampleRates.end(),config.sampleRate)==probe.sampleRates.end()) {
      DeviceErrorDetails details; details.supportedSampleRates=probe.sampleRates;
      throw DeviceError(DeviceErrorCode::SampleRateUnsupported,"The test clock cannot run at "+std::to_string(config.sampleRate)+" Hz.",details);
    }
    const auto buffer=device_logic::snapBufferSize(testBufferCaps,config.bufferFrames);
    testState_={}; testState_.configured=true; testState_.running=true; testState_.backend="test"; testState_.name=probe.name;
    testState_.sampleRate=config.sampleRate; testState_.bufferFrames=buffer.frames; testState_.bufferAdjusted=buffer.adjusted;
    testState_.inputChannelList=inputs; testState_.inputChannels=std::uint32_t(inputs.size()); testState_.inputChannelOffset=inputs.empty()?0:inputs.front();
    for(const auto c:inputs) testState_.inputNames.push_back(probe.inputs[c].name);
    testState_.outputNames={"Output 1","Output 2"}; testState_.outputChannels=2; testState_.inputDeviceId="test-device"; testState_.outputDeviceId="test-device";
    testState_.outputChannelOffset=config.outputChannelOffset; testState_.clockSource=0;
  }
  /** processingThreads: "auto" | 0..16; renderAhead: "off" | "normal" | "high". Absent keeps the current value. */
  void readProcessing(const Json& a) {
    if(a.contains("processingThreads") && !a.at("processingThreads").is_null()) {
      const auto& value=a.at("processingThreads");
      if(value.is_string()) {
        if(value.get<std::string>()!="auto") throw std::runtime_error("Invalid processingThreads");
        processingThreads_.reset();
      } else processingThreads_=std::uint32_t(integer(a,"processingThreads",0,maxProcessingThreads,0));
    }
    if(a.contains("renderAhead") && !a.at("renderAhead").is_null()) {
      const auto mode=string(a,"renderAhead",16);
      if(mode=="off") renderAhead_=RenderAhead::Off;
      else if(mode=="normal") renderAhead_=RenderAhead::Normal;
      else if(mode=="high") renderAhead_=RenderAhead::High;
      else throw std::runtime_error("Invalid renderAhead");
    }
  }
  std::uint32_t resolvedThreads() const { return processingThreads_ ? *processingThreads_ : autoProcessingThreads(); }
  /** Device engines render ahead and run workers at real-time priority; WAV export does neither. */
  ProcessingOptions processingOptions(bool device) const {
    ProcessingOptions options; options.threads=resolvedThreads();
    if(!device) return options;
    const auto state=currentDevice();
    options.renderAhead=renderAhead_; options.deviceBlockFrames=state.bufferFrames;
    if(state.configured && state.sampleRate && state.bufferFrames) {
      const auto rate=state.sampleRate,frames=state.bufferFrames;
      options.onWorkerThread=[rate,frames](bool started){ promoteAudioWorkerThread(started,rate,frames); };
    }
    return options;
  }
  Json configure(const Json& a) {
    if(recording_) throw std::runtime_error("Stop recording before changing the audio device");
    const auto oldFrame=engine_?engine_->snapshot().frame:0;
    readProcessing(a);
    closeDevice(); pluginError_.clear(); recordingError_=false;
    const auto config=deviceConfig(a);
    if(test_) configureTestClock(config);
    else device_.configure(config,callback,this);
    const auto state=currentDevice();
    if(!state.sampleRate || !state.bufferFrames) { device_.close(); throw std::runtime_error("Audio driver did not report a usable configuration"); }
    // The previous engine and its workers are destroyed here, after the device closed.
    engine_.reset(); engine_=std::make_unique<RenderEngine>(state.sampleRate,scratchFrames); plugins_.clear();
    engine_->setProcessing(processingOptions(true)); applyMetronome();
    project_.lowLatencyMonitoring=config.lowLatencyMonitoring;
    if(project_.projectId.empty()) { project_.projectId="empty"; project_.sampleRate=state.sampleRate; project_.lengthFrames=state.sampleRate; }
    if(project_.sampleRate!=state.sampleRate) { project_={}; project_.projectId="empty"; project_.sampleRate=state.sampleRate; project_.lengthFrames=state.sampleRate; }
    auto prepared=engine_->prepare(project_,assets_,sets_,resolver(false)); engine_->submit(std::move(prepared));
    (void)engine_->setInputChannels(0,state.inputChannels>1?1:-1); (void)engine_->setInputLayout(inputLayoutOf(state)); (void)engine_->seek(std::min(oldFrame,project_.lengthFrames));
    load_.reset(); callbackRate_.store(state.sampleRate,std::memory_order_relaxed);
    midiOutputLatency_.store(state.outputLatencyFrames.value_or(0),std::memory_order_relaxed); midiPanic_.store(true,std::memory_order_release);
    configured_=true; nextTest_=Clock::now();
    try { if(!test_) device_.start(); } catch(...) { configured_=false; device_.close(); throw; }
    auto result=deviceJson(currentDevice()); result["testClock"]=test_; return result;
  }
  Json loadAsset(const Json& a) {
    auto asset=std::make_shared<PcmAsset>(); asset->id=string(a,"id"); asset->sampleRate=std::uint32_t(integer(a,"sampleRate",8000,192000,48000)); asset->channels=std::uint32_t(integer(a,"channels",1,32,2));
    const auto frames=integer(a,"frames",1,536870912/(asset->channels*4),1); const auto bytes=std::uint64_t(frames)*asset->channels*4;
    const auto path=pathOf(string(a,"path",32768));
    if(std::filesystem::file_size(path)!=bytes) throw std::runtime_error("PCM file length does not match metadata");
    std::uint64_t total=bytes; for(const auto& [id,other]:assets_) if(id!=asset->id) total+=other->samples.size()*sizeof(float);
    if(total>std::uint64_t(2)*1024*1024*1024) throw std::runtime_error("Native PCM cache exceeds 2 GiB");
    asset->samples.resize(static_cast<std::size_t>(bytes/4)); std::ifstream file(path,std::ios::binary); file.read(reinterpret_cast<char*>(asset->samples.data()),static_cast<std::streamsize>(bytes));
    if(!file || !std::all_of(asset->samples.begin(),asset->samples.end(),[](float v){return std::isfinite(v);})) throw std::runtime_error("Invalid PCM file");
    assets_[asset->id]=asset; return {{"id",asset->id},{"sampleRate",asset->sampleRate},{"channels",asset->channels},{"frames",frames}};
  }
  void awaitApplied(std::uint64_t ticket) {
    if(!ticket) throw std::runtime_error("Audio control queue is full");
    const auto until=Clock::now()+std::chrono::seconds(2);
    while(engine_->snapshot().lastAppliedCommand<ticket) {
      service(); pumpNativeEvents();
      if(Clock::now()>until || (!test_ && !device_.state().running)) throw std::runtime_error("Audio callback did not acknowledge the command");
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
  }
  void preview(TrackSource source,int pitch,float velocity,std::uint32_t duration) {
    auto next=std::make_unique<RenderEngine>(currentDevice().sampleRate,scratchFrames);
    ProjectTimeline project; project.projectId="audition"; project.sampleRate=currentDevice().sampleRate; project.lengthFrames=duration+project.sampleRate*2; project.masterGain=project_.masterGain;
    TrackTimeline track; track.id="audition"; track.source=std::move(source); track.gain=.7f; track.notes.push_back({0,0,duration,project.lengthFrames,pitch,velocity}); project.tracks.push_back(std::move(track));
    next->submit(next->prepare(project,assets_,sets_,resolver(true))); (void)next->play();
    auto previous=std::move(previewOwned_); previewOwned_=std::move(next); preview_.store(previewOwned_.get(),std::memory_order_release);
    if(previous) retiredPreview_.emplace_back(callbacks_.load()+2,std::move(previous));
  }
  void clearPreview() { preview_.store(nullptr,std::memory_order_release); if(previewOwned_) retiredPreview_.emplace_back(callbacks_.load()+2,std::move(previewOwned_)); }
  static void callback(void* context,float* output,const float* input,std::uint32_t frames,std::uint32_t channels) noexcept {
    auto& host=*static_cast<Host*>(context);
    const auto began=Clock::now();
    if(host.engine_) { const auto drained=host.routeMidi(frames,began); host.engine_->render(output,input,frames,channels); host.observeMidi(drained,frames); } else std::fill_n(output,std::size_t(frames)*2,0.f);
    auto* audition=host.preview_.load(std::memory_order_acquire);
    if(audition) for(std::uint32_t offset=0;offset<frames;offset+=scratchFrames) {
      const auto count=std::min(scratchFrames,frames-offset); audition->render(host.previewScratch_.data(),nullptr,count,0);
      for(std::uint32_t i=0;i<count*2;++i) output[offset*2+i]+=host.previewScratch_[i];
    }
    auto remaining=host.toneRemaining_.load(); const auto originalRemaining=remaining;
    if(remaining) {
      const auto rate=host.engine_?host.engine_->snapshot().sampleRate:48000;
      for(std::uint32_t i=0;i<frames && remaining;++i,--remaining) {
        const auto edge=std::min({1.0,double(remaining)/128,double(rate*2-remaining)/128});
        const float v=float(.06*edge*std::sin(host.outputPhase_)); host.outputPhase_+=6.283185307179586*440/rate;
        output[i*2]+=v; output[i*2+1]+=v;
      }
      // Do not overwrite an output-test stop/restart that arrived during render.
      auto expected=originalRemaining;
      host.toneRemaining_.compare_exchange_strong(expected,remaining);
    }
    if(auto* probe=host.probe_.load(std::memory_order_acquire)) {
      // Only the pulses reach the output, so monitoring cannot feed the loopback.
      const auto position=probe->position.load(std::memory_order_relaxed);
      const auto count=std::uint32_t(std::min<std::uint64_t>(frames,probe->total-std::min(position,probe->total)));
      std::fill_n(output,std::size_t(frames)*2,0.f);
      for(std::uint32_t i=0;i<count;++i) {
        const auto frame=position+i,offset=frame%probe->spacing;
        const float v=offset<probe->pulse.size()?probe->pulse[offset]:0.f; output[i*2]=v; output[i*2+1]=v;
        const auto index=probe->inputIndex;
        const float heard=input&&index>=0&&std::uint32_t(index)<channels?input[std::size_t(i)*channels+std::uint32_t(index)]:0.f;
        probe->captured[frame]=std::isfinite(heard)?heard:0.f;
      }
      if(count) probe->position.store(position+count,std::memory_order_release);
    }
    for(std::uint32_t i=0;i<frames*2;++i) output[i]=std::isfinite(output[i])?std::clamp(output[i],-1.f,1.f):0.f;
    if(const auto rate=host.callbackRate_.load(std::memory_order_relaxed); rate && frames)
      host.load_.record(std::chrono::duration<double>(Clock::now()-began).count(),double(frames)/rate);
    host.callbacks_.fetch_add(1,std::memory_order_release);
  }
  Json render(const Json& a,bool tailOnly=false) {
    if(recording_) throw std::runtime_error("Stop recording before exporting");
    if(configured_ && engine_ && engine_->snapshot().playing) awaitApplied(engine_->pause());
    const bool restart=!test_ && device_.state().running;
    if(restart) device_.stop();
    try {
      auto result=tailOnly?renderTail(a):renderStopped(a);
      if(restart) device_.start();
      return result;
    } catch(...) {
      if(restart) {
        try { device_.start(); }
        catch(const std::exception& error) { configured_=false; pluginError_=std::string("WAV 출력 후 장치를 다시 열지 못했습니다: ")+error.what(); }
      }
      throw;
    }
  }
  // render.tail: the tails render.wav would use for this timeline, without rendering (stems share the mix's tail).
  Json renderTail(const Json& a) {
    auto project=timeline(a.at("timeline")); project.cycle.reset();
    RenderEngine offline(project.sampleRate,scratchFrames); offline.setOffline(true);
    const auto prepared=offline.prepare(project,assets_,sets_,resolver(true));
    return {{"tailSeconds",std::min(30.0,prepared->tailSeconds())},{"trackTailSeconds",prepared->trackTailSeconds()},{"latencyFrames",prepared->latencyFrames()}};
  }
  // render.wav options (docs/BOUNCE_FREEZE_STEMS.md): bitDepth 16 | 24 | 32 (IEEE float, unclipped), tailSeconds
  // (replaces the graph's tail, for stems that must share one length), preMaster (no master gain/processor) and
  // startFrame (frames dropped from the start, after plug-in delay compensation). Defaults are the mix export.
  Json renderStopped(const Json& a) {
    auto project=timeline(a.at("timeline")); project.cycle.reset();
    const auto bitDepth=static_cast<unsigned>(integer(a,"bitDepth",16,32,16));
    if(bitDepth!=16&&bitDepth!=24&&bitDepth!=32) throw std::runtime_error("Invalid WAV bit depth");
    const bool preMaster=a.value("preMaster",false);
    const auto startFrame=std::uint64_t(integer(a,"startFrame",0,project.lengthFrames,0));
    RenderEngine offline(project.sampleRate,scratchFrames); offline.setOffline(true); offline.setMasterBypass(preMaster); offline.setProcessing(processingOptions(false));
    std::vector<std::shared_ptr<Vst3Processor>> renderedPlugins;
    auto prepared=offline.prepare(project,assets_,sets_,resolver(true,&renderedPlugins));
    const bool fixedTail=a.contains("tailSeconds")&&!a.at("tailSeconds").is_null();
    const auto tail=std::min(30.0,fixedTail?number(a,"tailSeconds",0,30,0):prepared->tailSeconds());
    const std::uint64_t latency=prepared->latencyFrames(); const double trackTail=prepared->trackTailSeconds();
    const auto rendered=std::uint64_t(project.lengthFrames)+std::uint64_t(std::ceil(tail*project.sampleRate));
    const auto total=rendered-startFrame;
    const unsigned width=bitDepth/8;
    if(total*2*width>512ull*1024*1024) throw std::runtime_error("WAV export exceeds 512 MiB");
    const auto path=string(a,"path",32768); std::ofstream file(pathOf(path),std::ios::binary|std::ios::out|std::ios::trunc); if(!file) throw std::runtime_error("Cannot create WAV export");
    waveHeader(file,project.sampleRate,2,total,bitDepth==32,bitDepth); offline.submit(std::move(prepared)); (void)offline.play();
    std::array<float,scratchFrames*2> pcm{}; std::array<char,scratchFrames*8> bytes{};
    // Remove the common PDC delay (and the requested start) from the file, rendering those extra frames
    // at the end so the first clip and the complete release tail stay aligned.
    const auto skipped=latency+startFrame;
    for(std::uint64_t done=0;done<rendered+latency;) {
      const auto frames=std::uint32_t(std::min<std::uint64_t>(scratchFrames,rendered+latency-done)); offline.render(pcm.data(),nullptr,frames,0);
      for(const auto& processor:renderedPlugins) {
        processor->service(); const auto status=processor->status();
        if(status.faulted || status.restartFlags) throw std::runtime_error("VST3 export failed: "+(status.error.empty()?std::string("plugin processing configuration changed"):status.error));
      }
      const auto skip=std::uint32_t(std::min<std::uint64_t>(frames,done<skipped?skipped-done:0));
      const auto written=frames-skip;
      for(std::uint32_t i=0;i<written*2;++i) {
        const float sample=pcm[skip*2+i];
        if(bitDepth==32) { std::uint32_t bits; const float value=std::isfinite(sample)?sample:0.f; std::memcpy(&bits,&value,4); for(unsigned b=0;b<4;++b) bytes[i*4+b]=char((bits>>(8*b))&0xff); continue; }
        const float x=std::clamp(sample,-1.f,1.f);
        if(bitDepth==24) { const auto v=std::int32_t(std::lround(double(x)*(x<0?8388608.0:8388607.0))); for(unsigned b=0;b<3;++b) bytes[i*3+b]=char((std::uint32_t(v)>>(8*b))&0xff); continue; }
        const auto v=std::int16_t(std::lround(x*(x<0?32768:32767))); bytes[i*2]=char(v); bytes[i*2+1]=char(std::uint16_t(v)>>8);
      }
      file.write(bytes.data(),std::streamsize(written)*2*width); if(!file) throw std::runtime_error("WAV export write failed"); done+=frames;
      if(done%(scratchFrames*32)==0) pumpNativeEvents();
    }
    file.flush(); if(!file) throw std::runtime_error("WAV export flush failed");
    // rustEngine: the render went through the Rust graph (always since 0.3.3; diagnostics).
    return {{"path",path},{"sampleRate",project.sampleRate},{"frames",total},{"channels",2},{"bitDepth",bitDepth},{"tailSeconds",tail},{"trackTailSeconds",trackTail},
      {"rustEngine",offline.snapshot().rustEngine}};
  }
  Json snapshot() const {
    snapshot_frame::Snapshot collected;
    collectSnapshot(collected);
    return snapshotJson(collected);
  }
  // 40 ms poll. No JSON document: the desktop decodes this frame back into snapshotJson's object.
  std::vector<std::uint8_t> snapshotFrame() {
    snapshot_frame::Snapshot collected;
    collectSnapshot(collected);
    drainMidi(collected);
    return snapshot_frame::encode(collected);
  }
  void collectSnapshot(snapshot_frame::Snapshot& out) const {
    const auto device=currentDevice();
    out.testClock=test_;
    out.sampleRate=48000;
    out.processingAuto=!processingThreads_.has_value();
    out.processingThreads=processingThreads_.value_or(0);
    out.renderAhead=renderAhead_==RenderAhead::High?snapshot_frame::RenderAhead::High:renderAhead_==RenderAhead::Normal?snapshot_frame::RenderAhead::Normal:snapshot_frame::RenderAhead::Off;
    if(device.configured) {
      out.hasDevice=true;
      auto& d=out.device;
      d.configured=device.configured; d.running=device.running; d.needsReconfigure=device.needsReconfigure; d.resampling=device.resampling;
      d.bufferAdjusted=device.bufferAdjusted; d.recovering=device.recovering; d.suspended=device.suspended; d.directMonitoring=device.directMonitoring;
      d.testClock=test_;
      d.backend=device.backend; d.inputDeviceId=device.inputDeviceId; d.outputDeviceId=device.outputDeviceId; d.name=device.name; d.error=device.error; d.errorCode=device.errorCode;
      d.sampleRate=device.sampleRate; d.bufferFrames=device.bufferFrames; d.inputChannels=device.inputChannels; d.outputChannels=device.outputChannels;
      d.inputChannelOffset=device.inputChannelOffset; d.outputChannelOffset=device.outputChannelOffset;
      d.inputDeviceSampleRate=device.inputDeviceSampleRate; d.outputDeviceSampleRate=device.outputDeviceSampleRate;
      d.inputLatencyFrames=device.inputLatencyFrames; d.outputLatencyFrames=device.outputLatencyFrames;
      d.underruns=device.discontinuities; d.overloads=load_.overloads()+device.discontinuities; d.lastCallbackLoad=finite32(load_.lastLoad()); d.recoveries=device.recoveries;
      d.clockSource=device.clockSource; d.inputChannelList=device.inputChannelList; d.inputNames=device.inputNames; d.outputNames=device.outputNames;
    }
    if(!device.error.empty()) out.error=device.error;
    if(engine_) {
      out.hasEngine=true;
      const auto s=engine_->snapshot();
      out.revision=s.revision; out.ready=configured_&&s.ready&&device.running; out.playing=s.playing&&device.running; out.frame=s.frame; out.sampleRate=s.sampleRate; out.masterLevel=finite32(s.masterPeak);
      out.recording=s.recording; out.recordingStartFrame=s.recordingStartFrame; out.recordedFrames=s.recordedFrames; out.recordingDroppedFrames=s.recordingDroppedFrames;
      out.latencyFrames=s.latencyFrames; out.commandOverflows=s.commandOverflows; out.voiceOverflows=s.voiceOverflows; out.invalidSamples=s.invalidSamples;
      out.workerThreads=s.workerThreads; out.renderAheadTracks=s.renderAheadTracks; out.renderAheadResyncs=s.renderAheadResyncs;
      // Whether the Rust render engine has rendered the graph (docs/RUST_ENGINE.md 10; diagnostics).
      out.rustEngine=s.rustEngine;
      const auto tracks=std::min(project_.tracks.size(),std::size_t(std::min<std::uint32_t>(s.trackCount,256)));
      out.levels.reserve(tracks);
      for(std::size_t i=0;i<tracks;++i) out.levels.push_back({project_.tracks[i].id,finite32(s.trackPeaks[i])});
      // Per-insert dynamics meters for the compressor/limiter/gate views, keyed by device id.
      for(std::uint32_t i=0;i<s.dynamicsCount;++i) {
        const auto& reading=s.dynamics[i];
        if(reading.track<project_.tracks.size()&&reading.insert<project_.tracks[reading.track].inserts.size())
          out.dynamics.push_back({project_.tracks[reading.track].inserts[reading.insert].id,finite32(reading.input),finite32(reading.gain)});
      }
      out.tracksMissingInput=tracksMissingInput(device);
      if(recordingError_) out.error="녹음 데이터가 손실되었습니다. 녹음을 중지하고 복구 파일을 확인해주세요.";
    }
    if(!pluginError_.empty()) out.error=pluginError_;
  }
  void closeDevice() {
    if(!test_) device_.close(); configured_=false; testState_={};
    preview_.store(nullptr); previewOwned_.reset(); retiredPreview_.clear(); toneRemaining_.store(0);
    probe_.store(nullptr); retiredProbes_.clear(); callbackRate_.store(0); midiOutputLatency_.store(0);
  }
  void close() noexcept {
    try { closeDevice(); if(recording_) recording_->finish(); recording_.reset(); engine_.reset(); plugins_.clear(); assets_.clear(); sets_.clear(); project_={}; pluginError_.clear(); recordingError_=false; } catch(...) {}
  }
  bool test_=false,configured_=false,testTone_=false,recordingError_=false;
  std::optional<std::uint32_t> processingThreads_; // Empty: 'auto'.
  RenderAhead renderAhead_=RenderAhead::Off;
  std::string pluginError_;
  DeviceHost device_; DeviceState testState_; std::unique_ptr<RenderEngine> engine_; ProjectTimeline project_;
  AssetStore assets_; SampleSetStore sets_; std::map<std::string,PluginEntry> plugins_;
  std::unique_ptr<RecordingSession> recording_; Clock::time_point nextTest_{};
  // Heap-allocated: up to 32 interleaved test inputs would crowd the main stack.
  std::vector<float> testInput_=std::vector<float>(std::size_t(scratchFrames)*device_logic::kMaxInputChannels);
  std::array<float,scratchFrames*2> testOutput_{},previewScratch_{};
  double testPhase_=0,outputPhase_=0; std::atomic<std::uint32_t> toneRemaining_{0};
  std::atomic<std::uint64_t> callbacks_{0}; std::atomic<RenderEngine*> preview_{nullptr}; std::unique_ptr<RenderEngine> previewOwned_;
  std::vector<std::pair<std::uint64_t,std::unique_ptr<RenderEngine>>> retiredPreview_;
  std::atomic<LatencyProbe*> probe_{nullptr}; std::vector<std::pair<std::uint64_t,std::unique_ptr<LatencyProbe>>> retiredProbes_;
  LoadMeter load_; std::atomic<std::uint32_t> callbackRate_{0};
  // Metronome settings outlive engine re-creation (device configure); see applyMetronome.
  std::shared_ptr<const MetronomeClicks> metronomeClicks_; bool metronomeOn_=false; float metronomeVolume_=0;
  // ---- Live MIDI (docs/MIDI_RECORDING.md) ---------------------------------
  // Device threads -> midiQueue_ (MPSC) -> callback: routes to tracks with sample
  // offsets, then stamps every message with its transport frame -> midiObserved_
  // (SPSC) -> engine.snapshot "midi". Route tables are immutable and published by
  // atomic pointer like preview_; the callback owns midiRouter_ (sounding notes).
  struct MidiRouteSpec { std::string trackId; std::optional<std::string> device; midi::MidiRoute route; };
  midi::InputQueue midiQueue_;
  midi::SpscRing<midi::ObservedMidi,2048> midiObserved_;
  std::vector<std::string> midiSources_; // control thread: index -> device id / virtual source name
  std::unique_ptr<midi::MidiInputManager> midiInputs_;
  std::vector<MidiRouteSpec> midiRouteSpecs_;
  std::atomic<const midi::MidiRouteTable*> midiRoutes_{nullptr}; std::unique_ptr<midi::MidiRouteTable> midiRoutesOwned_;
  std::vector<std::pair<std::uint64_t,std::unique_ptr<midi::MidiRouteTable>>> retiredRoutes_;
  std::atomic<bool> midiPanic_{false}; std::atomic<std::uint32_t> midiOutputLatency_{0};
  // Callback-owned.
  static constexpr std::size_t midiBlockMessages=256;
  midi::NoteRouter midiRouter_; const midi::MidiRouteTable* midiSeenRoutes_=nullptr;
  std::array<midi::RawMidi,midiBlockMessages> midiDrained_{}; std::array<std::uint32_t,midiBlockMessages> midiOffsets_{};
  std::array<LiveMidiEvent,midiBlockMessages*2> midiEvents_{}; std::size_t midiEventCount_=0;
  Clock::time_point midiPreviousCallback_{};
  std::uint16_t midiSource(const std::string& id) {
    const auto found=std::find(midiSources_.begin(),midiSources_.end(),id);
    if(found!=midiSources_.end()) return std::uint16_t(std::distance(midiSources_.begin(),found));
    if(midiSources_.size()>=4096) throw std::runtime_error("Too many MIDI sources");
    midiSources_.push_back(id); return std::uint16_t(midiSources_.size()-1);
  }
  midi::MidiInputManager& midiInputs() { if(!midiInputs_) midiInputs_=std::make_unique<midi::MidiInputManager>(midiQueue_,[this](const std::string& id){return midiSource(id);}); return *midiInputs_; }
  static Json midiDevicesJson(const std::vector<midi::MidiDeviceInfo>& devices) {
    Json list=Json::array(); for(const auto& d:devices) list.push_back({{"id",d.id},{"name",d.name},{"enabled",d.enabled},{"open",d.open}});
    return {{"supported",midi::MidiInputManager::supported()},{"devices",list}};
  }
  void publishMidiRoutes() {
    auto table=std::make_unique<midi::MidiRouteTable>();
    for(const auto& spec:midiRouteSpecs_) {
      const auto found=std::find_if(project_.tracks.begin(),project_.tracks.end(),[&](const auto& t){return t.id==spec.trackId;});
      if(found==project_.tracks.end()) continue; // unknown or deleted track: skipped
      auto route=spec.route; route.track=std::uint32_t(std::distance(project_.tracks.begin(),found));
      route.source=spec.device?int(midiSource(*spec.device)):midi::anySource; table->routes.push_back(route);
    }
    auto previous=std::move(midiRoutesOwned_); midiRoutesOwned_=std::move(table); midiRoutes_.store(midiRoutesOwned_.get(),std::memory_order_release);
    if(previous) retiredRoutes_.emplace_back(callbacks_.load()+2,std::move(previous));
  }
  bool callbackRunning() const { return configured_ && engine_ && currentDevice().running; }
  Json midiRequest(const std::string& method,const Json& a) {
    if(method=="midi.devices") return midiDevicesJson(midiInputs().list());
    if(method=="midi.enable") {
      const auto& ids=a.at("ids"); if(!ids.is_array()||ids.size()>256) throw std::runtime_error("Invalid MIDI device ids");
      std::vector<std::string> list; for(const auto& id:ids) { if(!id.is_string()||id.get<std::string>().size()>512) throw std::runtime_error("Invalid MIDI device id"); list.push_back(id.get<std::string>()); }
      return midiDevicesJson(midiInputs().enable(list));
    }
    if(method=="midi.routes") {
      const auto& routes=a.at("routes"); if(!routes.is_array()||routes.size()>1024) throw std::runtime_error("Invalid MIDI routes");
      std::vector<MidiRouteSpec> specs;
      for(const auto& r:routes) {
        MidiRouteSpec spec; spec.trackId=string(r,"trackId");
        if(r.contains("device")&&!r.at("device").is_null()) spec.device=string(r,"device");
        auto& route=spec.route;
        route.channel=std::uint8_t(integer(r,"channel",0,16,0)); route.transpose=int(integer(r,"transpose",-127,127,0)); route.velocityOffset=int(integer(r,"velocityOffset",-127,127,0));
        route.keyLow=std::uint8_t(integer(r,"keyLow",0,127,0)); route.keyHigh=std::uint8_t(integer(r,"keyHigh",0,127,127));
        route.velocityLow=std::uint8_t(integer(r,"velocityLow",1,127,1)); route.velocityHigh=std::uint8_t(integer(r,"velocityHigh",1,127,127));
        specs.push_back(std::move(spec));
      }
      midiRouteSpecs_=std::move(specs); publishMidiRoutes(); return Json::object();
    }
    if(method=="midi.inject") {
      const auto& messages=a.at("messages"); if(!messages.is_array()||messages.size()>64) throw std::runtime_error("Invalid MIDI messages");
      const auto now=std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch()).count();
      std::vector<midi::RawMidi> parsed;
      for(const auto& m:messages) {
        const auto source=midiSource(string(m,"source",128)); const auto& data=m.at("data");
        if(!data.is_array()||data.empty()||data.size()>3) throw std::runtime_error("Invalid MIDI message");
        std::array<std::uint8_t,3> bytes{};
        for(std::size_t i=0;i<data.size();++i) { if(!data[i].is_number_integer()) throw std::runtime_error("Invalid MIDI byte"); const auto v=data[i].get<int>(); if(v<0||v>(i?127:255)) throw std::runtime_error("Invalid MIDI byte"); bytes[i]=std::uint8_t(v); }
        if(bytes[0]<0x80||bytes[0]>=0xF0) throw std::runtime_error("Only MIDI channel messages can be injected");
        parsed.push_back({source,bytes[0],bytes[1],bytes[2],now});
      }
      for(const auto& raw:parsed) (void)midiQueue_.push(raw);
      return Json::object();
    }
    if(method=="midi.panic") {
      midiPanic_.store(true,std::memory_order_release);
      if(engine_) for(std::uint32_t i=0;i<project_.tracks.size()&&i<256;++i) (void)engine_->allNotesOff(i);
      return Json::object();
    }
    throw std::runtime_error("Unknown native audio method: "+method);
  }
  /** Callback, before render: drain input, route note events at sample offsets. Returns messages drained. */
  std::size_t routeMidi(std::uint32_t frames,Clock::time_point began) noexcept {
    midiEventCount_=0;
    const auto emit=[this](const LiveMidiEvent& e){ if(midiEventCount_<midiEvents_.size()) midiEvents_[midiEventCount_++]=e; };
    if(midiPanic_.exchange(false,std::memory_order_acq_rel)) midiRouter_.releaseAll(0,emit);
    const auto* routes=midiRoutes_.load(std::memory_order_acquire);
    if(routes!=midiSeenRoutes_) { midiRouter_.retarget(routes,0,emit); midiSeenRoutes_=routes; }
    const auto rate=double(std::max<std::uint32_t>(1,callbackRate_.load(std::memory_order_relaxed)));
    // Constant one-callback delay: an event that arrived t after the previous
    // callback started plays t into this one, so live timing has no block jitter.
    const auto previous=midiPreviousCallback_.time_since_epoch().count()?midiPreviousCallback_:began;
    const auto previousNanos=std::chrono::duration_cast<std::chrono::nanoseconds>(previous.time_since_epoch()).count();
    std::size_t count=0; midi::RawMidi raw;
    while(count<midiBlockMessages && midiQueue_.pop(raw)) {
      const auto offset=std::uint32_t(std::clamp<double>(std::floor(double(raw.nanos-previousNanos)*1e-9*rate),0.0,double(frames?frames-1:0)));
      midiDrained_[count]=raw; midiOffsets_[count]=offset; ++count;
      midiRouter_.handle(raw.source,raw.status,raw.data1,raw.data2,routes,offset,emit);
    }
    midiPreviousCallback_=began;
    if(midiEventCount_) (void)engine_->queueLiveMidi(std::span<const LiveMidiEvent>(midiEvents_.data(),midiEventCount_));
    return count;
  }
  /** Callback, after render: stamp each drained message for recording/capture.
   * frame = transport frame it was rendered at - (one callback of scheduling
   * delay + the device's reported output latency): the frame the player was
   * hearing when the key was struck. Plug-in delay compensation is not removed. */
  void observeMidi(std::size_t count,std::uint32_t frames) noexcept {
    const auto compensation=std::int64_t(frames)+std::int64_t(midiOutputLatency_.load(std::memory_order_relaxed));
    for(std::size_t i=0;i<count;++i) {
      const auto& raw=midiDrained_[i]; const auto rendered=engine_->renderedTransportFrame(midiOffsets_[i]);
      const bool playing=rendered!=notRenderedFrame;
      (void)midiObserved_.push({raw.source,raw.status,raw.data1,raw.data2,playing,playing?rendered-compensation:0});
    }
  }
  /** engine.snapshot: observed MIDI since the last poll (raw input when no callback runs). */
  void drainMidi(snapshot_frame::Snapshot& result) {
    midi::ObservedMidi seen; std::size_t taken=0;
    const auto name=[this](std::uint16_t source){return source<midiSources_.size()?midiSources_[source]:std::string("unknown");};
    while(taken<512 && midiObserved_.pop(seen)) { result.midi.push_back({name(seen.source),seen.status,seen.data1,seen.data2,seen.playing,seen.playing?seen.frame:0}); ++taken; }
    if(!callbackRunning()) { midi::RawMidi raw; while(taken<512 && midiQueue_.pop(raw)) { result.midi.push_back({name(raw.source),raw.status,raw.data1,raw.data2,false,0}); ++taken; } }
    if(const auto dropped=midiObserved_.takeDropped()) result.midiDropped=dropped;
  }
  void applyMetronome() {
    if(!engine_) return;
    const bool usable=metronomeClicks_ && metronomeClicks_->sampleRate==engine_->snapshot().sampleRate;
    (void)engine_->setMetronome(usable?metronomeClicks_:nullptr,metronomeOn_,metronomeVolume_);
  }
  Json setMetronome(const Json& a) {
    // Validate everything before changing state: a rejected request keeps the previous metronome.
    const bool enabled=a.value("enabled",false); const auto volume=static_cast<float>(number(a,"volume",0,1,.7));
    if(a.contains("strokes")) {
      const auto& strokes=a.at("strokes");
      if(!strokes.is_array() || strokes.size()!=3) throw std::runtime_error("Metronome needs three strokes");
      auto clicks=std::make_shared<MetronomeClicks>(); clicks->sampleRate=static_cast<std::uint32_t>(integer(a,"sampleRate",8000,192000,48000));
      for(std::size_t level=0;level<3;++level) {
        const auto& pcm=strokes[level];
        if(!pcm.is_array() || pcm.size()>std::size_t(clicks->sampleRate)*2) throw std::runtime_error("Invalid metronome stroke");
        clicks->levels[level].reserve(pcm.size());
        for(const auto& v:pcm) { if(!v.is_number()) throw std::runtime_error("Invalid metronome sample"); const auto x=v.get<double>(); if(!std::isfinite(x)||std::abs(x)>4) throw std::runtime_error("Invalid metronome sample"); clicks->levels[level].push_back(static_cast<float>(x)); }
      }
      metronomeClicks_=std::move(clicks);
    }
    metronomeOn_=enabled; metronomeVolume_=volume;
    applyMetronome();
    return Json::object();
  }
};

// One request: its JSON line and the binary frame sent just before it, if any. A frame is announced by a line
// "#<byte length>" followed by exactly that many raw bytes (docs/RENDER_DIFF_PROTOCOL.md); JSON never starts with '#'.
struct InputLine { std::string line, blob; };
struct InputQueue { std::mutex mutex; std::condition_variable changed; std::deque<InputLine> lines; bool done=false; std::string error; };
/** Bounded, interruptible stdin reader. A GUI/plugin failure cannot leave a
 * joinable thread blocked forever in getline during stack unwinding. */
class InputReader {
 public:
  explicit InputReader(InputQueue& queue):queue_(queue),thread_([this]{read();}) {}
  ~InputReader() { stop_.store(true); if(thread_.joinable()) thread_.join(); }
 private:
  void read() noexcept {
#if defined(_WIN32)
    // The pipe is polled: a 1 ms system timer keeps a request's pickup latency near 1 ms instead of one
    // default 15.6 ms tick (a fader tick or note edit would otherwise wait that long before parsing).
    timeBeginPeriod(1);
    struct TimerPeriod { ~TimerPeriod() { timeEndPeriod(1); } } restore;
#endif
    try {
      std::string line, blob; line.reserve(4096); std::array<char,8192> buffer{};
      std::size_t blobRemaining=0; bool haveBlob=false;
      while(!stop_.load()) {
        std::size_t length=0;
#if defined(_WIN32)
        const auto input=GetStdHandle(STD_INPUT_HANDLE);
        DWORD available=0, received=0;
        if(GetFileType(input)==FILE_TYPE_PIPE) {
          if(!PeekNamedPipe(input,nullptr,0,nullptr,&available,nullptr)) {
            if(GetLastError()==ERROR_BROKEN_PIPE) break;
            throw std::runtime_error("Cannot inspect the audio control pipe");
          }
          if(!available) { std::this_thread::sleep_for(std::chrono::milliseconds(1)); continue; }
        } else if(GetFileType(input)!=FILE_TYPE_DISK) throw std::runtime_error("The audio protocol requires piped stdin");
        if(!ReadFile(input,buffer.data(),DWORD(buffer.size()),&received,nullptr)) {
          if(GetLastError()==ERROR_BROKEN_PIPE) break;
          throw std::runtime_error("Cannot read the audio control pipe");
        }
        length=received;
#else
        pollfd input{STDIN_FILENO,POLLIN,0};
        const auto ready=poll(&input,1,20);
        if(ready<0) { if(errno==EINTR) continue; throw std::runtime_error("Cannot poll the audio control pipe"); }
        if(!ready) continue;
        const auto received=::read(STDIN_FILENO,buffer.data(),buffer.size());
        if(received<0) { if(errno==EINTR) continue; throw std::runtime_error("Cannot read the audio control pipe"); }
        length=static_cast<std::size_t>(received);
#endif
        if(!length) break;
        for(std::size_t i=0;i<length;++i) {
          if(blobRemaining) {
            const auto take=std::min(blobRemaining,length-i);
            blob.append(buffer.data()+i,take); blobRemaining-=take; i+=take-1;
            continue;
          }
          if(buffer[i]=='\n') {
            if(!line.empty()&&line[0]=='#') {
              // A binary frame for the next request.
              std::size_t size=0; const auto parsed=std::from_chars(line.data()+1,line.data()+line.size(),size);
              if(parsed.ec!=std::errc{}||parsed.ptr!=line.data()+line.size()||size>maxLine||haveBlob) throw std::runtime_error("Invalid binary request frame");
              blob.clear(); blob.reserve(size); blobRemaining=size; haveBlob=true; line.clear();
              continue;
            }
            std::lock_guard lock(queue_.mutex);
            if(queue_.lines.size()>=64) throw std::runtime_error("Native command queue overflow");
            queue_.lines.push_back({std::move(line),haveBlob?std::move(blob):std::string()}); line.clear(); line.reserve(4096); blob.clear(); haveBlob=false; queue_.changed.notify_one();
          } else { line.push_back(buffer[i]); if(line.size()>maxLine) throw std::runtime_error("Native request exceeds 64 MiB"); }
        }
      }
    } catch(const std::exception& error) { std::lock_guard lock(queue_.mutex); queue_.error=error.what(); }
    { std::lock_guard lock(queue_.mutex); queue_.done=true; }
    queue_.changed.notify_one();
  }
  InputQueue& queue_; std::atomic<bool> stop_{false}; std::thread thread_;
};
FILE* protocolOutput() {
#if defined(_WIN32)
  const int descriptor=_dup(_fileno(stdout)); _dup2(_fileno(stderr),_fileno(stdout)); _setmode(descriptor,_O_BINARY); return _fdopen(descriptor,"wb");
#else
  const int descriptor=dup(STDOUT_FILENO); dup2(STDERR_FILENO,STDOUT_FILENO); return fdopen(descriptor,"w");
#endif
}
void emit(FILE* output,const Json& value) { const auto line=value.dump()+"\n"; if(std::fwrite(line.data(),1,line.size(),output)!=line.size() || std::fflush(output)!=0) throw std::runtime_error("Control pipe closed"); }
// Snapshot poll reply: 0x1E, int64 id, uint32 length, then the frame. JSON replies still start with '{'.
void emitSnapshot(FILE* output,std::int64_t id,const std::vector<std::uint8_t>& frame) {
  if(id<0 || frame.size()<snapshot_frame::headerBytes || frame.size()>snapshot_frame::maxFrameBytes) throw std::runtime_error("Invalid snapshot frame");
  std::uint8_t header[snapshot_frame::responseHeaderBytes];
  header[0]=snapshot_frame::responseMark;
  const auto ident=static_cast<std::uint64_t>(id);
  for(int i=0;i<8;++i) header[1+i]=static_cast<std::uint8_t>(ident>>(8*i));
  const auto size=static_cast<std::uint32_t>(frame.size());
  for(int i=0;i<4;++i) header[9+i]=static_cast<std::uint8_t>(size>>(8*i));
  if(std::fwrite(header,1,sizeof header,output)!=sizeof header || std::fwrite(frame.data(),1,frame.size(),output)!=frame.size() || std::fflush(output)!=0) throw std::runtime_error("Control pipe closed");
}
int run(const std::vector<std::string>& args) {
  static_assert(std::endian::native==std::endian::little,"PCM protocol requires little endian");
#if !defined(_WIN32)
  std::signal(SIGPIPE,SIG_IGN);
#endif
  FILE* output=protocolOutput(); if(!output) return 1;
  try {
    initializeNativeEvents();
    if(args.size()==3 && args[1]=="--scan-plugin") { Json found=Json::array(); for(const auto& p:scanVst3(args[2])) found.push_back(descriptorJson(p)); emit(output,{{"plugins",found}}); return 0; }
    if(args.size()<2 || args[1]!="--protocol") throw std::runtime_error("Usage: garak-audio-host --protocol [--test-clock] | --scan-plugin PATH");
    const bool test=std::find(args.begin(),args.end(),"--test-clock")!=args.end();
    Host host(test); InputQueue queue; InputReader reader(queue);
    bool failed=false;
    for(;;) {
      std::string line,blob; bool finished=false;
      { std::unique_lock lock(queue.mutex); if(queue.lines.empty()&&!queue.done) queue.changed.wait_for(lock,std::chrono::milliseconds(2)); if(!queue.lines.empty()) {line=std::move(queue.lines.front().line);blob=std::move(queue.lines.front().blob);queue.lines.pop_front();} finished=queue.done&&queue.lines.empty()&&line.empty(); if(!queue.error.empty()) failed=true; }
      if(finished) break;
      pumpNativeEvents(); host.service();
      if(line.empty()) continue;
      Json id=nullptr;
      try {
        // The desktop poll is exactly `{"id":N,"method":"engine.snapshot","params":{}}`. Skip the JSON parser on that line.
        if(blob.empty()) if(const auto snapId=snapshot_frame::snapshotPollId(line)) { id=*snapId; emitSnapshot(output,*snapId,host.pollSnapshot()); continue; }
        const auto received=Clock::now();
        const auto request=Json::parse(line); id=request.at("id"); if(!id.is_number_unsigned()&&!id.is_number_integer()) throw std::runtime_error("Invalid request ID"); const auto method=string(request,"method",128); static const Json noParams=Json::object(); const Json& params=request.contains("params")?request.at("params"):noParams; if(!params.is_object()) throw std::runtime_error("Invalid params");
        if(method=="engine.snapshot") { if(!blob.empty()) throw std::runtime_error("engine.snapshot does not take a binary frame"); emitSnapshot(output,id.get<std::int64_t>(),host.pollSnapshot()); continue; }
        auto result=host.request(method,params,blob);
        // Project updates report their whole host-side cost: JSON parse, binary decode, merge and engine update.
        if(result.is_object()&&result.contains("updateMicros"))result["hostMicros"]=std::chrono::duration_cast<std::chrono::microseconds>(Clock::now()-received).count();
        emit(output,{{"id",id},{"ok",true},{"result",std::move(result)}});
      }
      catch(const DeviceError& error) {
        // Classified device failures carry `code` (and `details`) both at the top
        // level (docs/AUDIO_CORE_PLAN.md) and inside the existing error object.
        const std::string code=deviceErrorCodeName(error.code()); const auto details=errorDetailsJson(error.details());
        Json problem={{"code",code.empty()?std::string("NATIVE_AUDIO_ERROR"):code},{"message",error.what()}};
        Json response={{"id",id},{"ok",false},{"error",problem}};
        if(!code.empty()) response["code"]=code;
        if(!details.empty()) { response["error"]["details"]=details; response["details"]=details; }
        emit(output,response);
      }
      catch(const std::exception& error) { emit(output,{{"id",id},{"ok",false},{"error",{{"code","NATIVE_AUDIO_ERROR"},{"message",error.what()}}}}); }
    }
    if(failed) { std::cerr<<queue.error<<"\n"; return 1; }
    return 0;
  } catch(const std::exception& error) { std::cerr<<error.what()<<"\n"; return 1; }
}
} // namespace

#if defined(_WIN32)
int wmain(int argc,wchar_t** argv) {
  std::vector<std::string> args;
  for(int i=0;i<argc;++i) { const auto length=WideCharToMultiByte(CP_UTF8,0,argv[i],-1,nullptr,0,nullptr,nullptr); std::string text(length,'\0'); WideCharToMultiByte(CP_UTF8,0,argv[i],-1,text.data(),length,nullptr,nullptr); if(!text.empty()) text.pop_back(); args.push_back(std::move(text)); }
  return run(args);
}
#else
int main(int argc,char** argv) { std::vector<std::string> args(argv,argv+argc); return run(args); }
#endif
