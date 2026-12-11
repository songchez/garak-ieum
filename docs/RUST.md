# Rust 오디오 코어

> **상태:** 0.3.2부터 **데스크톱과 웹 모두 트랙·악기·시김새·기타 랙·믹스를 통합 Rust 엔진(`rust/garak-engine`) 하나로 렌더링합니다**([RUST_ENGINE.md](RUST_ENGINE.md)). 0.3.3에서 데스크톱의 C++ 트랙 경로와 C++ 이펙트 DSP(`dsp.cpp`, `sigimsae_effects.inc`, `eq_effects.inc`, C++ 기타 랙, `rust_effects.inc`)를 지웠습니다: 모든 네이티브 빌드가 `garak-ffi`를 필수로 링크하고, 스위치(`GARAK_RUST`, `GARAK_RUST_EFFECTS`, `GARAK_RUST_ENGINE`)는 없습니다. C++ 커널과의 패리티는 지운 코드의 출력을 한 번 기록한 골든 레퍼런스로 검사합니다([테스트·패리티 전략](#테스트패리티-전략)). 웹은 0.3.3부터 이 엔진이 유일한 렌더러입니다: Web Audio 그래프·TS 커널·웹용 `garak-dsp.wasm`(`rust/garak-wasm`)과 `garak.rustEngine`/`garak.rustDsp` 스위치는 삭제됐고, `garak-engine.wasm`을 불러오지 못하면 대체 없이 오류를 보여 줍니다. 아래는 단계별 기록이며, C++ 커널·웹 TS 커널·Web Audio 노드·`garak-dsp.wasm`을 말하는 부분은 0.3.3 이전 상태입니다. 0.3.0부터 **데스크톱 앱은 모든 내장 이펙트를 Rust로 처리합니다**(기타 랙은 [2단계](#2단계-기타-랙)부터). Windows·macOS 배포 워크플로가 고정 툴체인을 설치합니다. **3단계(웹)부터 웹도 같은 Rust 커널이 기본입니다**: 시김새 10종에 더해 EQ·필터·컴프레서·드라이브·리버브와 기타 랙도 Web Audio 내장 노드 대신 Rust 워크릿으로 돌아 웹과 데스크톱 소리가 같습니다([3단계(웹)](#3단계웹-rust-wasm이-웹-기본-경로)). (당시에는 모듈이 없거나 실패하면 TS 커널·내장 노드로 조용히 돌아갔고 `garak.rustDsp`/`VITE_GARAK_RUST_DSP`로 끌 수 있었지만, 0.3.3에서 둘 다 삭제됐습니다.) 패리티 하네스가 C++·TS 커널과의 차이를 -90 dBFS 이하로 묶습니다([1단계 결과](#1단계-결과-패리티벤치마크크기)).
>
> **4단계(렌더 엔진):** 타임라인부터 마스터까지를 Rust로 옮기는 작업은 [RUST_ENGINE.md](RUST_ENGINE.md)에 있습니다(`rust/garak-engine`, 0.3.2부터 두 호스트의 기본 렌더러, 0.3.3부터 유일한 렌더러).

## 왜 Rust인가

지금은 같은 DSP를 두 번 씁니다. 브라우저용 `src/devices/effects/kernels.ts`와 데스크톱용 `native/src/*.cpp`가 "한 줄씩 같게" 유지되어야 하고, 어긋나면 웹과 데스크톱 소리가 달라집니다. Rust 코어 하나를

- **WASM**으로 컴파일해 브라우저 AudioWorklet에서,
- **정적 라이브러리**로 컴파일해 기존 C++ 호스트(`garak-audio-host`)에 링크해서

쓰면 커널이 한 벌이 됩니다. 덤으로 `no_std`·린트로 "오디오 스레드에서 할당·패닉 금지"를 컴파일러가 강제합니다. 한 번에 갈아엎지 않고 커널 단위로 옮깁니다(아래 [단계별 이전](#단계별-이전-계획)).

## 구조

```
rust/
  rust-toolchain.toml    고정 툴체인(1.100.0, minimal + rustfmt/clippy + wasm32)
  Cargo.toml             워크스페이스, 린트, 빌드 프로필
  .cargo/config.toml     wasm32 플래그(simd128 등, 스택 64 KiB)
  garak-dsp/             커널 본체. #![no_std], alloc 없음, 의존성은 libm 하나(wasm32용)
    src/math.rs          초월 함수의 출처: 네이티브는 플랫폼 C libm(`platform-math`), wasm32는 libm 크레이트
    src/biquad.rs        dsp.cpp Biquad::configure/sample, eqModel.ts sectionCoefficients
    src/gain.rs          dbToGain, 등전력 모노 팬·스테레오 밸런스(engine.cpp 트랙 믹스 루프), ChannelStrip
    src/utility.rs       sigimsae_effects.inc UtilityFx = kernels.ts UtilityKernel
    src/smooth.rs        12 ms 파라미터 글라이드(settled: 목표에 닿은 글라이드는 블록 단위로 건너뜀)
    src/params.rs        이펙트 종류(EffectKind)와 파라미터 카탈로그(dsp.cpp effectDefs와 같은 id·순서·범위)
    src/lines.rs         호출자 저장 공간 위의 Ring / DelayLine(O(1) reset) / Carver
    src/fx/mod.rs        Kernel 트레이트, Fx(모든 이펙트를 하나로 감싼 타입)
    src/fx/modulation.rs Chorus, Flanger, Phaser, Tremolo(오토팬·템포 싱크)
    src/fx/dynamics.rs   Compressor(dsp.cpp), Limiter, Gate + 다이내믹스 미터 탭
    src/fx/color.rs      Tape, Bitcrusher, Drive(2배 오버샘플 Saturator)
    src/fx/delay.rs      StudioDelay(핑퐁·싱크·테이프 에이지·필터·dry)
    src/fx/eq.rs         BiquadChain: 8밴드 파라메트릭 EQ(eq_effects.inc), 스윕 필터
    src/fx/reverb.rs     IR 합성(impulse), FFT, 분할 컨볼루션, Reverb (+ 기타 랙 플레이트용 StereoConvolver)
    src/fx/guitar/      기타 랙(2단계): catalog.rs(파라미터 154개), modules.rs(모듈 11종), mod.rs(GuitarRig, 18자리 사전 할당)
  garak-ffi/             C ABI staticlib (#![no_std]) + include/garak_rust.h (손으로 작성)
    src/fx.rs            garak_rs_fx_* / garak_rs_reverb_*
    src/rig.rs           garak_rs_rig_* (기타 랙)
  garak-wasm/            워크릿용 cdylib: 원시 extern "C" 내보내기, 정적 메모리 (0.3.3에서 삭제)
    src/fx.rs            garak_fx_* (슬롯 모델), garak_reverb_build / garak_fx_create_reverb (메인 스레드에서 만든 리버브 커널)
    src/rig.rs           garak_rig_* (기타 랙, 튜너 탭 버퍼, 메인 스레드에서 만든 플레이트 커널)
    src/arena.rs         이펙트 버퍼용 영역 할당(생성 시에만 memory.grow)
native/cmake/GarakRust.cmake      cargo로 garak-ffi 빌드, garak_core에 링크(항상)
native/cmake/GarakRustTests.cmake 골든 레퍼런스 테스트(커널·엔진·셸·악기)
native/tests/rust_fx.hpp          테스트 전용: Rust 커널을 이전 makeEffect()/EffectControl 인터페이스로(카탈로그·검증·자동화·인계)
native/tests/rust_parity_test.cpp Rust 커널 ↔ 0.3.2 C++ 커널 골든 레퍼런스(모든 이펙트, 기타 랙 포함)
native/tests/golden.hpp, golden/  골든 레퍼런스 형식과 파일(아래 테스트·패리티 전략)
# 아래 웹 파일들(garakWasm.ts ~ bench.test.ts)은 0.3.3에서 삭제됐습니다. 지금 웹은 garak-engine.wasm(RUST_ENGINE.md 5장)
src/audio/rust/garakWasm.ts       워크릿에서도 쓸 수 있는 WASM 로더(createEffect, buildReverbKernels, Math 임포트)
src/audio/rust/sigimsaeRust.ts    워크릿 어댑터: Rust 이펙트를 SigimsaeKernel로(인스턴스 공유, 재구성)
src/audio/rust/flag.ts            스위치(기본 켜짐, '0'으로 끔)
src/audio/rust/parity.test.ts     Rust(WASM) ↔ 기존 TS 커널 비교
src/audio/rust/effectsParity.test.ts  Rust(WASM) EQ·필터·컴프·드라이브·리버브 ↔ C++ 기준(TS로 옮긴 참조)
src/audio/rust/guitarRigRust.ts   기타 랙 워크릿 어댑터(인스턴스 공유, 구조 편집 = 새 랙 + takeStateFrom)
src/audio/rust/guitarRig.test.ts  기타 랙 WASM ↔ 네이티브 Rust 장면, 워크릿 프로세서, 웹 그래프
src/devices/guitar-rig/rustRig.ts 웹 기타 랙: Rust 워크릿 노드(garak-guitar-rig-v1) + 튜너 탭, 실패 시 Web Audio 랙
src/devices/effects/sigimsae.ts   웹 경로 선택, 워크릿 그래프(createWorkletGraph), 리버브 IR 캐시 (지금은 카탈로그 정의만)
scripts/rust-dsp-smoke.mjs        브라우저 확인: 앱 로드 → 이펙트 7개 트랙 → 재생·내보내기, Rust 경로·레벨 확인
src/audio/rust/bench.test.ts      워크릿 CPU 기준선(TS 커널 vs Rust WASM, 기본 건너뜀)
scripts/setup-rust.ps1 / .sh      한 번에 설치
scripts/rust.mjs                  pnpm rust:* 명령
.github/workflows/rust.yml        CI
```

## 한 번에 설치

```powershell
# Windows (관리자 권한·Visual Studio 필요 없음)
powershell -ExecutionPolicy Bypass -File scripts/setup-rust.ps1
```

```sh
# macOS / Linux
sh scripts/setup-rust.sh
```

스크립트가 하는 일:

1. rustup이 없으면 rust-lang 공식 설치 파일(`static.rust-lang.org`의 `rustup-init.exe`, `sh.rustup.rs`)로 설치합니다. 기본 툴체인은 깔지 않고 `--profile minimal`만 씁니다.
2. **Windows에 Visual Studio C++ 도구가 없으면** rustup 기본 호스트를 `x86_64-pc-windows-gnu`로 바꿉니다. Rust의 GNU 툴체인은 자체 MinGW 링커(`rust-mingw`)를 함께 받으므로 **수 GB짜리 VS Build Tools를 깔 필요가 없습니다.** (되돌리기: `rustup set default-host x86_64-pc-windows-msvc`. 호스트를 적지 않은 툴체인 이름에만 영향이 있습니다.) VS가 있으면 MSVC를 그대로 씁니다.
3. `rust/rust-toolchain.toml`에 고정된 툴체인을 설치하고(`rustup toolchain install`), `cargo test --workspace`로 확인합니다. `-SkipVerify` / `--skip-verify`로 확인을 건너뜁니다.

다시 실행해도 안전합니다. 이미 설치된 rustup이 있으면 고정 버전만 추가합니다. `rust/` 안에서 cargo를 부르면 rustup이 항상 고정 버전을 고르므로 "내 컴퓨터에선 됐는데" 문제가 없습니다.

## 매일 쓰는 명령

| 명령 | 하는 일 |
|---|---|
| `pnpm rust:test` | `cargo test --workspace` (커널 단위 테스트, FFI 헤더 누락 검사) |
| `pnpm rust:check` | `cargo fmt --check` + clippy(호스트, wasm32) `-D warnings` |
| `pnpm rust:wasm` | `garak-engine-wasm`을 빌드해 `public/wasm/garak-engine.wasm`에 복사, 크기 예산(580 KiB, gzip 227 KB) 확인. `pnpm build`도 먼저 실행 |
| `pnpm rust:build` | 네이티브 `garak-ffi` 정적 라이브러리(release) |
| `pnpm exec vitest run src/audio/rust` | 엔진 WASM 테스트(WASM ↔ 네이티브 Rust, 웹 경로 A/B, 내장 이펙트·카탈로그 전부 `effects.test.ts`) |
| CMake 후 `ctest -R native-rust-parity` | Rust 커널 ↔ 골든 레퍼런스(표 출력). 인자로 이펙트 하나만: `garak-rust-parity-test delay` |
| `garak-rust-engine-host-test --bench` | 셸 CPU(1스레드 ↔ N워커) |
| `pnpm rust:engine-smoke` | 브라우저(Playwright)에서 웹 엔진 확인: A/B 고정 프로젝트·내장 이펙트 전부 내보내기, 실시간 재생·탐색, 샘플 킷, CPU, 웹 호스트 경로([RUST_ENGINE 5장](RUST_ENGINE.md#5-wasm-호스트-audioworklet--5단계-웹-호스트)) |
| `pnpm vintage:smoke` | 브라우저(Playwright)에서 옥구슬 EP·한밤 106 확인: `garak-engine.wasm`을 불러오면 쓸 수 있는지(회색 아님), 엔진으로 내보내기·실시간 재생이 들리는지. `GARAK_CHROMIUM_EXECUTABLE` 선택 |
| `node scripts/rust.mjs web-build` | `pnpm build`가 부르는 단계(아래 [빌드](#빌드와-rust-없는-개발)) |

`cargo`를 직접 쓰려면 `rust/`에서 실행하세요. 추가 인자는 그대로 넘어갑니다: `pnpm rust:test -- biquad`.

커널 골든 테스트(코어만, 장치·VST3 없이):

```sh
cmake -S native -B build/native-rust -DGARAK_ENABLE_DEVICES=OFF -DGARAK_ENABLE_ASIO=OFF -DGARAK_ENABLE_VST3=OFF
cmake --build build/native-rust --config Release --target garak-rust-parity-test
ctest --test-dir build/native-rust -C Release -R native-rust-parity --output-on-failure
```

로컬 MinGW 빌드는 MinGW `bin`을 PATH에 두고 `-G Ninja`로 구성하면 됩니다(기존 `build/native-mingw`와 같은 방식). 이미 받은 의존성 원본이 있으면 `-DGARAK_DEPENDENCY_CACHE=<...>/build/native-deps/archives`로 다시 받지 않습니다.

## 빌드와 Rust 없는 개발

- WASM 결과물은 **커밋하지 않습니다**(`/public/wasm/`는 gitignore). 대신 **`pnpm build`가 Vite 전에 `node scripts/rust.mjs web-build`로 `public/wasm/garak-engine.wasm` 하나를 만듭니다**(웹 배포·데스크톱 번들 모두 `pnpm build`를 거치므로 항상 포함). 웹 앱은 이 모듈로만 소리를 내므로 끄는 옵션은 없습니다(0.3.3에서 `GARAK_RUST_DSP=0`·`VITE_GARAK_RUST_DSP` 삭제). 규칙:
  - Rust가 있으면 빌드하고, 실패하거나 크기 예산(580 KiB raw / 227 KB gzip)을 넘으면 빌드가 실패합니다.
  - CI(`CI` 환경 변수)인데 Rust가 없으면(macOS·Linux) `scripts/setup-rust.sh --skip-verify`로 고정 툴체인을 설치한 뒤 빌드합니다. GitHub 워크플로(`checks.yml`, `desktop.yml`, `macos.yml`, `rust.yml`)는 먼저 설치하므로 이 경로는 툴체인을 직접 깔지 않는 Cloudflare Workers Builds([DEPLOYMENT](DEPLOYMENT.md))를 위한 것입니다. 설치도 실패하거나 그래도 Rust가 없으면 빌드 실패입니다(모듈 없는 배포는 소리를 낼 수 없음).
  - 기여자 컴퓨터에 Rust가 없으면 경고를 출력하고 모듈 없이 계속합니다. 그 빌드는 엔진 로드 오류를 보여 주며 배포하면 안 됩니다.
- **웹 작업에도 Rust가 필요합니다.** `pnpm rust:wasm`으로 한 번 만든 뒤 `pnpm dev`를 씁니다. 모듈이 없거나 깨졌으면 콘솔에 안내(`garak-engine.wasm이 없거나 불러오지 못했습니다. 개발 중이면 pnpm rust:wasm으로 만드세요`)를 남기고, 오디오 설정이 "가락이음 오디오 엔진(garak-engine.wasm)을 불러오지 못해 소리를 낼 수 없습니다. …" 오류로 실패합니다. 만든 뒤 새로고침하면 됩니다.
- `pnpm test`의 엔진 WASM 묶음(`engine.test.ts`, `engineAB.test.ts`, `effects.test.ts` 등)은 결과물이 없으면 건너뜁니다. `checks.yml`은 `pnpm rust:wasm` 후 `pnpm test`라 CI에서는 항상 돕니다.

## 툴체인·타깃 표

| 환경 | Rust 호스트/타깃 | C++ 컴파일러 | 비고 |
|---|---|---|---|
| 로컬 Windows (VS 없음) | `x86_64-pc-windows-gnu` (기본 호스트로 설정) | MinGW-w64 (UCRT) | rust-mingw 자체 링커 사용. 고정 파일에는 넣지 않음 |
| 로컬 Windows (VS 있음) | `x86_64-pc-windows-msvc` | MSVC | 설정 변경 없음 |
| CI Windows | `x86_64-pc-windows-msvc` | MSVC (windows-latest) | `rust.yml` native-parity |
| CI·로컬 macOS | `aarch64-apple-darwin` | AppleClang arm64 | `rust.yml` native-parity |
| CI Linux | `x86_64-unknown-linux-gnu` | — | fmt·clippy·test·WASM |
| 브라우저 | `wasm32-unknown-unknown` | — | 고정 파일의 `targets`에 있는 유일한 추가 타깃 |

CMake(`GarakRust.cmake`)는 컴파일러로 타깃을 고릅니다: MSVC → `*-pc-windows-msvc`, MinGW → `*-pc-windows-gnu`, Apple → `CMAKE_OSX_ARCHITECTURES`에 맞는 `*-apple-darwin`. `-DGARAK_RUST_TARGET=`으로 덮어쓸 수 있습니다. C++ ABI(MSVC ↔ GNU)가 섞이면 링크가 안 되므로 이 짝이 중요합니다.

`garak-ffi`는 `#![no_std]`라서 Rust 표준 라이브러리 런타임(`ws2_32`, `userenv`, `msvcrt` 등)을 끌고 오지 않습니다. 그래서 msvcrt 기반 Rust GNU 타깃을 UCRT MinGW C++과 문제없이 섞을 수 있고, CMake에 플랫폼별 시스템 라이브러리 목록이 필요 없습니다. 쓰는 libc 심볼은 패닉 처리기의 `abort`와 C 수학 함수(`exp`·`pow`·`sin`·`tanh` 등, 아래 [결정성](#실시간-규칙))뿐이고, 둘 다 C++ 호스트가 이미 링크하는 CRT(UCRT·MinGW CRT·libSystem)에서 풀립니다.

## 실시간 규칙

오디오 콜백 안에서 도는 코드(`process`, `sample`, FFI/WASM 진입점)는:

- **할당 금지.** `garak-dsp`는 `#![no_std]`이고 `alloc` 크레이트를 쓰지 않으므로 할당이 *구조적으로* 불가능합니다. 딜레이 라인·리버브 상태처럼 크기가 샘플레이트에 따라 정해지는 버퍼는 생성 시(제어 스레드) 호출자가 넘긴 `&mut [f32]`를 빌려 씁니다(`Fx::storage_len`으로 크기 조회). FFI는 호출자가 저장 공간을 소유하고(C++ 어댑터의 `std::vector`), WASM은 고정 슬롯 풀과 정적 버퍼, 그리고 이펙트 버퍼용 영역 할당기(`arena.rs`)를 씁니다. WASM 메모리는 **이펙트를 만들 때만** 자라고(`process`에서는 절대 안 자람), 로더가 그 뒤 뷰를 다시 만듭니다.
- **락·I/O 금지.** `no_std`에는 둘 다 없습니다.
- **패닉 금지.** 워크스페이스 린트로 `clippy::{unwrap_used, expect_used, panic, todo, unimplemented, unreachable, indexing_slicing}`을 `deny`합니다(테스트 코드는 `clippy.toml`로 허용). 범위를 벗어난 입력은 거절하지 않고 잘라 냅니다(NaN 포함). 모든 프로필이 `panic = "abort"`이고, 그래도 버그로 패닉이 나면 staticlib은 `abort()`, WASM은 `unreachable` 트랩으로 끝납니다(풀린 스택이 C++ 프레임을 넘지 않음).
- **결정성.** 삼각·지수 함수는 `garak-dsp/src/math.rs` 한 곳을 거칩니다. 네이티브(`garak-ffi`가 켜는 `platform-math` 기능)는 플랫폼 C 라이브러리의 `exp`/`log`/`pow`/`sin`/`tanh`…를 `extern "C"`로 직접 부릅니다. C++ 커널이 `std::exp` 등으로 같은 바이너리 안에서 부르는 바로 그 함수라 Rust와 C++의 결과가 같고(아래 표: 세 플랫폼 모두 대부분 비트 동일), 플랫폼에 최적화된 구현을 씁니다. `no_std`는 그대로입니다(함수는 직접 선언, 링크는 호스트의 CRT). C 라이브러리가 없는 wasm32는 `tan`/`exp`/`log`/`pow`를 **호스트의 `Math.*`에서 임포트**하고(`"math"` 모듈, `garakWasm.ts`의 `MATH_IMPORTS`; 엔진이 임포트된 `Math` 내장 함수를 네이티브 구현으로 직접 부르므로 wasm으로 컴파일한 musl보다 빠르고 TS 커널의 `Math.*`와 같은 값), `sin`/`cos`/`tanh`/`log10` 등은 순수 Rust `libm`(인라인되는 `sin`은 임포트 호출보다 빨랐음), `floor`/`ceil`/`sqrt`는 wasm 명령입니다(어느 쪽이든 정확한 연산). 그래서 네이티브와 웹의 결과는 비트 단위로 같지 않을 수 있지만 둘 다 각자의 기준(C++, TS)과 -90 dBFS 안에서 묶입니다(아래 표: EQ·필터·컴프·드라이브는 웹에서도 C++ 기준과 비트 동일).
- `unsafe`는 FFI/WASM 경계에만 있고 모두 `// SAFETY:` 주석이 있습니다(`unsafe_op_in_unsafe_fn = deny`).

## 1단계: 내장 이펙트 커널

### 범위

`makeEffect()`가 만드는 모든 내장 이펙트 중 기타 랙(2단계)을 뺀 15종입니다.

| 종류 | C++ 원본 | TS 원본 | Rust |
|---|---|---|---|
| delay(핑퐁·싱크·테이프 에이지·하이/로우컷·dry), chorus, phaser, flanger, tremolo(오토팬·싱크), limiter, gate, tape, bitcrusher, utility | `sigimsae_effects.inc` | `kernels.ts` | `fx/{delay,modulation,dynamics,color}.rs`, `utility.rs` |
| eq(8밴드, 밴드당 최대 4단), filter(스윕) | `eq_effects.inc` | (내장 노드) | `fx/eq.rs` |
| compressor, drive(17탭 하프밴드 2배 오버샘플, 지연 8프레임) | `dsp.cpp` | (내장 노드) | `fx/dynamics.rs`, `fx/color.rs` |
| reverb(IR 합성 + Gardner 128…4096 비균일 분할 컨볼루션, 프리딜레이, dry) | `dsp.cpp` | `reverb.ts`(IR만) | `fx/reverb.rs`, `fx/nupc.rs` |

C++ 클래스 구조를 그대로 옮겼습니다: 같은 상태, 같은 연산 순서, 같은 float 반올림 지점(`static_cast<float>` 위치), `std::max/min/clamp`의 비교 방향까지. 단순화한 곳은 Rust가 허용하는 범위입니다:

- 블록마다 다시 계산하던 값(`step = 2π·rate/sr`)은 값이 바뀔 때 미리 계산합니다(같은 식이라 결과 동일).
- `DelayLine`의 세대 도장(O(1) reset)은 `u64` 대신 같은 `f32` 저장 공간에 정수로 넣습니다(2^24에서 한 번 지우고 처음부터).
- 리버브의 복소수는 `[f32; 2]`, 비트 반전은 `reverse_bits()`로 즉석 계산합니다.

### 공통 인터페이스

```rust
pub trait Kernel {                      // fx/mod.rs
    fn automate(&mut self, p: &ParamSet);   // C++ StereoProcessor::automate (제자리, 글라이드)
    fn set_tempo(&mut self, bpm: f64) {}    // 템포 맵(딜레이·트레몰로 싱크)
    fn frame(&mut self, l: f32, r: f32) -> (f32, f32);
    fn reset(&mut self);
    fn latency_frames(&self) -> u32 { 0 }   // drive: 8
    fn tail_seconds(&self) -> f64 { 0.0 }
    fn take_meter(&mut self) -> Option<(f32, f32)> { None } // 컴프·리미터·게이트
    fn process_interleaved(..); fn process_planar(..);      // 기본은 frame 반복, EQ는 필터 단위
}
```

`Fx<'a>`가 15종을 하나로 감싸고(`Fx::new(kind, sr, bpm, params, storage, kernels, ir_len)`), 파라미터는 C++ `effectDefs()`와 같은 id·순서의 `ParamSet`(범위 밖은 잘라 내고 NaN은 무시)으로 받습니다. `set_param` + `commit`(EffectControl처럼 바뀐 값이 있을 때만 automate), `automate(전체 값)`, `take_state_from`(C++ `takeStateFrom`: 오디오 기록과 글라이드 현재값 인계)을 제공합니다.

**리버브 IR.** `reverb::generate_ir`가 dsp.cpp `impulse()`와 같은 IR을 만들고, `reverb::prepare_kernels`가 *어떤* IR이든(직접 합성한 것이든 캐시에서 가져온 것이든) FFT 분할 커널로 만듭니다. 커널 저장 공간은 생성 후 읽기 전용이라 같은 IR을 쓰는 리버브끼리 공유할 수 있고, 상태 저장 공간만 리버브마다 따로 둡니다. 다른 브랜치의 IR 캐시가 들어오면 `prepare_kernels`에 캐시된 IR(또는 미리 만든 커널)을 넘기면 됩니다.

### C++: 이전 어댑터와 이펙트별 스위치 (0.3.2까지, 0.3.3에서 삭제)

0.3.3부터 내장 이펙트는 Rust 엔진 그래프 안에서만 돌고, 아래 C++ 어댑터·스위치는 없습니다. 테스트는 `native/tests/rust_fx.hpp`가 같은 호출 순서로 `garak_rs_fx_*`/`garak_rs_rig_*`를 직접 부릅니다. 0.3.2까지의 구조:

- `GarakRust.cmake`가 `garak_core`에 `garak_rust`를 링크하고 `GARAK_RUST=1`로 `dsp.cpp`를 컴파일했습니다. `native/src/rust_effects.inc`의 `RustEffect`가 `StereoProcessor`를 구현해 `garak_rs_fx_*`를 부릅니다: 생성 시 C++과 같은 `Reader` 검증(같은 예외), C++·Rust 카탈로그 id·순서 대조(다르면 `logic_error`), `automate(Reader)`, `setTempo`, `dynamics()` 탭, `latencyFrames`/`tailSeconds`, `takeStateFrom`(Rust가 두 상태 저장 공간을 통째로 맞바꿨으면 소유한 `std::vector`도 맞바꿈, O(1)).
- **plain CMake 빌드의 기본값은 C++입니다**(데스크톱 배포 빌드는 `all`). `none`/`cpp`는 목록을 비웁니다(왼쪽부터 적용). Rust로 돌릴 이펙트는
  - 빌드 시: `-DGARAK_RUST_EFFECTS="chorus;delay"` 또는 `all`
  - 시작 시: 환경 변수 `GARAK_RUST_EFFECTS=all` (청취 비교용)
  - 실행 중: `garak::dsp::setEffectBackend("delay", EffectBackend::Rust)`, 명시적으로는 `makeEffect(type, params, sr, bpm, EffectBackend::Rust)` (패리티 하네스)
- `GARAK_RUST=OFF`(기본) 빌드는 `rust_effects.inc`를 아예 포함하지 않고, `EffectBackend::Rust`를 요청하면 예외를 던집니다.

### C ABI (`garak_rust.h`, ABI 2)

불투명 상태(`garak_rs_fx_size/align`) + 상태 저장 공간(`garak_rs_fx_storage_len`) + 리버브 커널(`garak_rs_reverb_ir_len/generate_ir/kernel_len/prepare_kernels`)을 호출자가 할당하고 `garak_rs_fx_init`으로 만듭니다. 오디오 스레드: `process`, `process_planar`, `automate`, `set_param`/`commit`, `set_tempo`, `reset`, `meter`, `take_state`. 언제든: `latency`, `tail`, `param`, 카탈로그 조회(`param_count/param_id/param_range`). Rust 소멸자가 없으므로(컴파일 시 `!needs_drop` 확인) C++은 메모리만 해제합니다.

### WASM과 워크릿 어댑터

> 0.3.3에서 삭제된 경로입니다(`rust/garak-wasm`, `garakWasm.ts`, `sigimsaeRust.ts`, 이펙트 워크릿). 지금 웹 이펙트는 통합 엔진(`garak-engine.wasm`) 안에서 돌고, EQ/필터 스펙트럼·유틸리티 고니오미터 탭은 엔진이 아직 보내지 않아 비어 있습니다. 아래는 기록입니다.

- `garak_fx_create(kind, sr, bpm, count)`가 슬롯 번호를 돌려줍니다(정적 `f64` 파라미터 버퍼로 값 전달, 카탈로그 순서). 나머지(`automate`, `set_param`/`commit`, `set_tempo`, `process`, `reset`, `latency`, `tail`, `meter`, `take_state`, `free`)는 기존 바이쿼드·Utility와 같은 슬롯 모델입니다. 리버브는 모듈 안에서 IR을 합성합니다.
- 딜레이 라인·리버브 버퍼는 `arena.rs`(최적 맞춤 재사용 + 이웃 병합, 모자라면 `memory.grow`)에서 받습니다. 생성·해제는 제어 경로(워크릿 생성자, 모드 변경)에서만 일어납니다.
- `GarakWasm.createEffect()`(TS)는 kernels.ts `configure()`와 같은 의미입니다: 빠진 파라미터는 기본값, 범위 밖은 잘라 냄, 템포 먼저 적용, 이후 글라이드.
- `sigimsaeRust.ts`의 `createRustKernel()`이 이를 `SigimsaeKernel`로 감쌉니다. 딜레이의 스테레오/핑퐁 모드는 (네이티브처럼) Rust 이펙트마다 고정이라, 모드가 바뀌면 새 이펙트를 만들어 이전 이펙트의 기록을 넘겨받습니다(`takeStateFrom`). 결과는 TS 커널의 즉시 전환과 같은 소리입니다(패리티 테스트에 포함).
- 한 오디오 컨텍스트의 워크릿 노드들은 **WASM 인스턴스를 공유**합니다(같은 오디오 스레드에서 차례로 돌므로 안전). 빈 슬롯(종류마다 32개)이 없거나 메모리를 못 늘리면 새 인스턴스를 만듭니다. 노드를 지우면(`dispose`) 슬롯을 돌려줍니다.
- **리버브 IR은 메인 스레드에서 만듭니다.** IR 합성 + FFT 분할 커널 준비는 홀 기준 10~20 ms(Node 측정)라 워크릿 생성자(오디오 스레드)에서 하면 모든 트랙이 끊깁니다. 그래서 메인 스레드의 별도 인스턴스가 `garak_reverb_build`로 커널을 만들고(같은 (샘플레이트, 공간, 크기)는 최근 4개 캐시), 워크릿은 `garak_region_alloc`에 복사한 뒤 `garak_fx_create_reverb`로 만듭니다(복사만, 1~2 ms 이하). `garak_fx_create`(모듈 안에서 직접 합성)와 출력이 비트 동일함을 Rust·TS 테스트가 확인합니다.
- **생성 시 고정되는 파라미터.** 네이티브처럼 파라미터 편집은 "새 이펙트 + `takeStateFrom`", 자동화는 `automate`(제자리 글라이드)입니다. 웹 워크릿에서 이 구분이 필요한 것은 딜레이 모드(어댑터가 `configure` 안에서 재구성)와 리버브의 공간·크기·프리딜레이(IR과 프리딜레이 길이)입니다. 리버브는 직접 편집(`update`)일 때만 메인 스레드가 새 커널을 만들어 `rebuild` 메시지로 보내고(노브를 돌리는 동안은 80 ms에 한 번), 예약된 자동화(`schedule`)로는 재구성하지 않습니다. 데스크톱 자동화 레인도 이 세 값은 바꾸지 않으므로 같은 동작입니다.
- EQ·필터는 출력에 스펙트럼 분석 탭, 유틸리티는 고니오미터 탭, 컴프·리미터·게이트는 워크릿 미터(검출 레벨, 최저 게인) ~30 Hz를 그대로 씁니다. 자동화는 시김새와 같은 `schedule` 메시지(블록 단위, 12 ms 글라이드)입니다.
- **지연.** 드라이브는 2배 오버샘플러 때문에 8프레임 늦습니다. 데스크톱은 PDC로 보정하지만 웹 그래프에는 PDC가 없어 그대로입니다(이전 `WaveShaperNode`의 `oversample='2x'`도 브라우저 구현의 지연이 보정 없이 있었습니다). 워크릿은 생성 시 `{ type: 'backend', rust, latency }`를 메인 스레드로 보내므로 나중에 웹 PDC를 넣을 때 쓸 수 있습니다.

## 테스트·패리티 전략

0.3.2까지는 **같은 입력을 기존 C++ 커널과 Rust 커널에 넣고 허용 오차로 비교**했습니다. 0.3.3에서 C++ 커널을 지우면서 그 출력을 **골든 레퍼런스**로 한 번 기록했습니다(`native/tests/golden/rust-kernels.golden`, 1113개 렌더, 약 370 KB; 기록 당시 MinGW에서 모두 비트 동일). 형식은 `native/tests/golden.hpp`: 렌더 전체의 FNV-1a 64 해시(Windows x64에서 비트 동일 요구), 그리고 모든 플랫폼에서 같은 -90 dBFS 게이트로 저장한 표본·구간 RMS·피크·RMS 비교(|rms(a)−rms(b)| ≤ max|a−b|이므로 모든 샘플을 같은 기준으로 묶음, 기존 게이트보다 느슨하지 않음). 지연·꼬리·미터 값도 예전 허용 오차로 함께 저장합니다. 웹 쪽 TS 패리티는 그대로 허용 오차 비교입니다.

| 테스트 | 비교 대상 | 내용 | 허용 오차 |
|---|---|---|---|
| `cargo test` (garak-dsp) | 이론값 | 차단 주파수 -3 dB, 피크·셸프 이득, 노치 깊이, 등전력 팬, 글라이드 수렴, 이상 입력, FFT 왕복, **분할 컨볼루션 = 직접 컨볼루션**, IR RMS 정규화, 모든 이펙트 생성·처리·미터·지연·꼬리, 저장 공간 부족·잘못된 샘플레이트 거절 | 식별 |
| `cargo test` (garak-ffi) | 헤더 | 내보낸 모든 `garak_rs_*`가 `garak_rust.h`에 선언됐는지, `GARAK_RS_FX_*` 번호, ABI 버전, C ABI 왕복 | — |
| `cargo test` (garak-wasm, 0.3.3에서 크레이트 삭제) | — | 슬롯 상한·재사용, 모든 이펙트 생성·처리·해제 후 힙 원상복구, `take_state` 소유권 교환, 영역 할당기 병합 | — |
| `native-rust-parity` | Rust 커널(`rust_fx.hpp`) vs 0.3.2 C++ 커널의 골든 레퍼런스, 바이쿼드, 팬 법칙 | 이펙트마다: 기본값 + 무작위 템포 변경, 파라미터마다 최솟값·최댓값으로 생성, 파라미터마다 `EffectControl` 자동화 스윕(범위 밖 값 포함), 무작위 파라미터 세트 + 블록마다 무작위 자동화 + 템포 변경 + `reset` + `takeStateFrom` 인계, 44.1/96 kHz. 블록 크기는 1~37프레임과 64~512프레임 혼합 | Windows x64 **비트 동일**, 그 밖 잔차 **≤ -90 dBFS**, 지연·꼬리 **동일**(1e-9 s), 미터 1e-5 |
| `native-engine` | 엔진 회귀 테스트 전체 | Rust 엔진으로(자동화·템포 맵·send/return·PDC…), 이펙트 단위 검사는 `rust_fx.hpp` | 기존 기준 |
| `effectsParity.test.ts` (0.3.3에서 삭제) | C++ `Compressor`·`Saturator`/`Drive`·`BiquadChain`(EQ·필터)·`impulse()`를 TS로 그대로 옮긴 참조 vs WASM | EQ 4설정(8밴드·기울기·셸프·노치·컷), 필터 4설정(모드·기울기·공진), 컴프 3설정(미터 포함), 드라이브 3설정(지연 8), 리버브 4공간의 임펄스 응답(reverb.ts `reverbImpulse` + 정규화 + 톤 필터), 메인 스레드 커널 경로 = 자체 합성, 재구성 후 꼬리 유지 | 잔차 **≤ -90 dBFS**(리버브는 신호 대비) |
| `parity.test.ts` (0.3.3에서 삭제) | TS `sectionCoefficients`, `Biquad`, `UtilityKernel`, **kernels.ts 10종** vs WASM | 계수 격자, 글라이드, 커널마다 무작위 파라미터 4세트 × `configure()` 변경(빠진 값 = 기본값, 딜레이 모드 전환 포함) + 템포 변경 + `reset` + 홀수 블록, 미터, 생성 시 꼬리(`kernelTailSeconds`), 15종 모두 생성·처리·해제(힙 원상복구) | 잔차 **≤ -90 dBFS**, 미터 1e-5, 꼬리 1e-9 |

검증: 코러스 지연 상수 14 ms → 14.1 ms, 딜레이 드라이브 2 → 2.01로 일부러 바꾸면 C++ 하네스에서 해당 이펙트의 렌더가 모두 실패하는 것(잔차 +2 dBFS 수준)을 확인했습니다. (기반 단계에서는 글라이드 상수 12 → 13 ms로 같은 확인.)

엔진 팬 법칙은 이전 C++ 믹스 루프의 식을 C++ 테스트에 참조본으로 옮겨 두었고, `gain.rs`가 그 식을 지켜야 합니다.

## 1단계 결과: 패리티·벤치마크·크기

### Rust ↔ C++ (`garak-rust-parity-test`)

이펙트별 최대 잔차(모든 렌더 중 최악). -400은 비트 단위로 같다는 뜻입니다. 지연·꼬리는 모든 렌더에서 같은 값, 다이내믹스 미터도 일치했습니다. 괄호는 CPU 작업(플랫폼 libm) 전 값입니다.

| 이펙트 | 렌더 수 | Windows MinGW (로컬) | Windows MSVC (CI) | macOS arm64 (CI) |
|---|---:|---:|---:|---:|
| chorus | 18 | -400 (비트 동일) | -400 | -400 |
| flanger | 21 | -400 | -400 | -400 (-144.5) |
| phaser | 21 | -400 | -400 | -400 |
| tremolo | 24 | -400 | -400 | -400 |
| limiter | 18 | -400 | -400 | -400 |
| gate | 21 | -400 | -400 | -400 |
| tape | 21 | -400 | -400 | -150.5 |
| bitcrusher | 18 | -400 | -400 | -400 |
| utility | 24 | -400 | -400 | -400 |
| delay | 39 | -400 | -400 | -400 (-162.6) |
| eq | 156 | -400 (-210.7) | -400 (-210.7) | -132.5 |
| filter | 21 | -400 | -400 | -373.3 |
| compressor | 24 | -400 | -400 | -222.8 |
| drive | 21 | -400 | -400 | -400 |
| reverb | 24 | -400 (-138.5) | -400 (-138.5) | -138.5 |

Windows는 두 툴체인 모두 15종 전부 비트 동일입니다. Rust가 C++과 **같은 바이너리 안의 같은 C 수학 함수**(`exp`, `pow`, `tanh`, 리버브 FFT의 `cosf`/`sinf`…)를 부르게 되면서(`platform-math`) 남아 있던 EQ·리버브 차이도 사라졌습니다. macOS arm64에서 남은 차이는 AppleClang의 FMA 축약(`-ffp-contract=on`) 때문입니다. C++ 소스에서 `a * b + c` 꼴인 곳 중 핫 루프에 있는 것(글라이드 `Smooth::next`, 링 버퍼 보간, dry/wet 믹스, 플랜저 피드백·스윕, 리미터 릴리스)은 Rust도 `math::mul_add`로 같은 fused 연산을 써서(Apple arm64에서만, 아래) flanger·delay가 비트 동일이 됐습니다. 바이쿼드와 테이프 자체 식은 fused 형태(인라인 asm `fmadd`)가 더 느려서 일부러 두 번 반올림을 유지합니다. 차이는 모두 float 반올림 수준이고 게이트(-90 dBFS)에 한참 못 미칩니다.

### Rust(WASM) ↔ TypeScript (`parity.test.ts`, Node 24)

> 기록: TS 커널과 `parity.test.ts`는 0.3.3에서 삭제됐습니다.

| 커널 | 최대 잔차 |
|---|---:|
| delay | -144.5 dBFS |
| chorus | -138.5 dBFS |
| flanger | -138.5 dBFS |
| tape | -138.5 dBFS |
| phaser, tremolo, limiter, gate, bitcrusher, utility | 비트 동일 |

TS 커널은 바이쿼드 출력을 float로 반올림하지 않고 f64로 다음 단에 넘기므로(C++·Rust는 float) 필터가 있는 커널에서 float 한 비트 정도 차이가 납니다. wasm32는 계속 `libm` 크레이트를 쓰므로(CPU 작업 전과 같은 수학) 이 표는 바뀌지 않았습니다.

### CPU 기준선 (`garak-rust-bench 5`)

> 0.3.2 측정 기록입니다. 비교 대상인 C++ 커널과 벤치(`garak-rust-bench`)는 0.3.3에서 삭제했습니다.

48 kHz 스테레오, 128프레임 블록, 바쁜 파라미터 세트(EQ 8밴드 모두 켬, 딜레이 핑퐁+에이지+로우컷 등). 이펙트마다 C++과 Rust를 번갈아 5라운드 돌려 각자 최고값을 씁니다(공유 CI 러너의 클럭 변동 상쇄). **automated** 열은 글라이드가 있는 이펙트에서 파라미터 하나를 매 블록 `EffectControl`로 바꿔 글라이드가 멈추지 않게 한 경우입니다(Rust는 멈춘 글라이드를 블록 단위로 건너뛰므로, 정지 파라미터 수치만 보면 과대평가됩니다). 비율은 Rust 처리량 / C++ 처리량이고 **게이트는 0.87 이상(Rust 시간 ≤ C++의 1.15배)** 입니다.

2026-11-16, Windows 11 노트북, MinGW-w64 GCC 16.2 `-O3` vs Rust 1.100.0 `opt-level=3`, thin LTO, 둘 다 기본 x86-64(SSE2). MSVC·macOS는 같은 커밋의 CI 러너(각 3초, best of 5):

| 이펙트 | MinGW C++ (Mframes/s) | MinGW Rust | MinGW 비율 | MinGW automated | MSVC 비율 | MSVC automated | macOS arm64 비율 | macOS automated | 이전 비율 (MinGW / MSVC / macOS) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| chorus | 81.29 | 77.73 | 0.96 | 0.88 | 1.13 | 1.09 | 1.04 | 0.99 | 0.72 / 0.90 / 0.73 |
| flanger | 47.34 | 48.17 | 1.02 | 0.95 | 1.10 | 1.05 | 1.09 | 0.96 | 0.80 / 0.89 / 0.65 |
| phaser | 12.52 | 17.26 | 1.38 | 1.39 | 1.11 | 1.11 | 1.17 | 1.15 | 0.58 / 0.60 / 0.47 |
| tremolo | 39.43 | 51.01 | 1.29 | 1.28 | 1.31 | 1.32 | 1.16 | 1.15 | 0.82 / 0.75 / 0.53 |
| limiter | 214.86 | 236.92 | 1.10 | 0.95 | 1.39 | 1.16 | **0.82** | **0.77** | 0.74 / 0.93 / 0.72 |
| gate | 495.36 | 486.32 | 0.98 | — | 1.85 | — | 0.90 | — | 1.05 / 1.85 / 0.97 |
| tape | 25.05 | 28.57 | 1.14 | 1.14 | 1.14 | 1.15 | 0.97 | 0.95 | 0.48 / 0.49 / 0.38 |
| bitcrusher | 258.48 | 620.96 | 2.40 | 1.67 | 2.71 | 1.66 | 1.88 | 0.93 | 1.29 / 1.25 / 0.76 |
| utility | 390.88 | 1256.54 | 3.21 | 1.01 | 5.61 | 1.52 | 3.56 | 1.00 | 0.85 / 1.28 / 0.78 |
| delay | 23.33 | 22.86 | 0.98 | 0.98 | 1.06 | 1.08 | 0.89 | 0.86 | 0.76 / 0.82 / 1.00 |
| eq | 24.33 | 27.67 | 1.14 | — | 1.19 | — | 1.09 | — | 1.13 / 1.29 / 1.21 |
| filter | 67.51 | 74.86 | 1.11 | — | 1.19 | — | 0.91 | — | 1.10 / 1.29 / 1.02 |
| compressor | 52.92 | 54.73 | 1.03 | — | 1.00 | — | 0.90 | — | 0.43 / 0.40 / 0.19 |
| drive | 6.09 | 7.12 | 1.17 | — | 1.61 | — | 0.95 | — | 1.06 / 1.29 / 0.77 |
| reverb | 1.01 | 2.84 | 2.80 | — | 1.24 | — | 1.33 | — | 2.40 / 1.43 / 1.40 |

무엇을 고쳤나(모두 정확한 변환: 모든 float 반올림 지점에서 같은 값, 패리티 표가 증명):

- **플랫폼 libm (`platform-math`).** 원인이던 순수 Rust `libm`(musl 이식)을 네이티브에서 빼고 C 라이브러리 함수를 직접 선언해 부릅니다(`garak-dsp/src/math.rs`, `garak-ffi`가 켬). tape·compressor·phaser가 0.2~0.6배에서 1배 이상이 됐고, 패리티는 오히려 좋아졌습니다(위 표).
- **커널마다 블록 루프 하나.** `Kernel::process_*` 기본 구현이 `Fx`의 15갈래 `match` 안에 인라인되면서 LLVM이 `frame`을 인라인하지 않아 프레임마다 호출 + 상태 재적재가 있었습니다. 블록 루프를 `#[inline(never)]`(C++의 가상 `process`와 같은 모양), `frame`·`Ring::read/push`·`Smooth::next`를 `#[inline(always)]`로.
- **분기 없는 clamp.** `std_clamp`를 x86 `maxsd`/`minsd`가 정확히 구현하는 두 select로 다시 써서(GCC가 `std::clamp`에 내는 코드) 리미터의 데이터 의존 분기 예측 실패를 없앴습니다.
- **딜레이 라인 읽기 위치를 `i64`로 변환.** `usize` ↔ `f64`는 x86-64에서 여러 명령이라 매 읽기의 임계 경로에 있었습니다(값은 같은 범위에서 동일).
- **멈춘 글라이드 건너뛰기.** `Smooth::settled`(값 == 목표, -0.0 제외)이면 `value + 0 * k == value`이므로 chorus·flanger·limiter·bitcrusher·utility가 블록마다 한 번 확인하고 갱신 없는 루프를 돕니다. 리미터는 그 블록의 미터를 `max(peak) / pre` 한 번으로 계산합니다(양수 상수 나눗셈은 반올림 아래에서도 단조라 프레임별 `max(peak / pre)`와 같음). utility는 밸런스 분기도 블록 단위로 고정합니다. `Smooth::next` 안에서 프레임마다 확인하는 방식은 LLVM 코드가 오히려 느려져 쓰지 않았습니다.
- **값이 바뀔 때만 계산.** bitcrusher의 `floor(hold * levels + 0.5) / levels`는 새 샘플을 잡거나 `bits`가 바뀔 때만, tremolo의 `tanh(k)` 정규화는 `shape`가 움직일 때만 계산합니다.
- **Apple arm64의 FMA.** 위 패리티 절의 `math::mul_add`. 글라이드의 루프 전달 의존 사슬이 `fsub+fmul+fadd`에서 `fsub+fmadd`로 짧아져 macOS의 automated bitcrusher 0.73 → 0.93, utility 0.76 → 1.00. 안정 Rust의 `no_std`에는 `f64::mul_add`가 없어 `libm::fma`(`arch` 기능 → 인라인 `fmadd`)를 쓰는데, 불투명한 asm이라 바이쿼드·테이프에서는 오히려 느려져 거기는 빼고, 리미터에서는 asm이 분기 안으로 가라앉지 않게 `core::hint::select_unpredictable`로 고정했습니다.

**게이트 결과.** Windows MinGW와 MSVC는 15종 모두 정지·automated 둘 다 0.87 이상입니다(최저 MinGW chorus automated 0.88, MSVC compressor 1.00). macOS arm64는 chorus·flanger·phaser·tremolo·tape·bitcrusher·utility·eq·gate·filter·compressor·drive·reverb가 통과하고, 남은 것은:

- **limiter 0.82 (automated 0.77).** Rust 루프는 이미 분기 없는 스칼라 코드(`fcsel`·`fmadd`, 정지 블록은 프레임당 나눗셈 1회)인데도 AppleClang C++보다 느립니다. C++ 쪽은 정지 블록에서도 프레임당 나눗셈이 2회라, 차이는 나눗셈이 아니라 AppleClang이 좌우 채널 연산(입력 게인, 절댓값, clamp)을 NEON 2레인으로 묶는 것으로 추정합니다. 확인하려면 Apple 하드웨어에서 C++ 쪽 어셈블리를 봐야 하고, Rust에서 같은 묶음을 강제하려면 `core::arch::aarch64` 인트린식(`unsafe`)이 필요해 이번 범위에서 뺐습니다. 절대값으로는 Rust도 실시간의 4,400배입니다.
- **delay automated 0.86, 정지 0.89.** 이전 실행들에서 0.88~0.97 사이로 흔들려 경계값입니다(같은 실행 안에서도 정지 < automated인 경우가 있을 만큼 러너 잡음이 큼). 커널 자체는 Windows에서 0.98~1.08입니다.

CI 러너 수치는 공유 머신이라 실행마다 ±10% 정도 움직입니다. 매 실행의 Step Summary에 전체 표가 남습니다.

### 워크릿 CPU: TS 커널 vs Rust WASM (`bench.test.ts`)

> 기록: TS 커널과 `bench.test.ts`는 0.3.3에서 삭제됐습니다. 지금 웹 CPU는 `pnpm rust:engine-smoke`의 엔진 측정([RUST_ENGINE 5.4](RUST_ENGINE.md#54-ab와-cpu-이-pc-chrome-windows-x64))을 봅니다.

브라우저 워크릿이 부르는 방식 그대로(평면 128프레임 블록, 48 kHz, 위와 같은 바쁜 설정) TS 커널과 `garak-dsp.wasm`의 같은 이펙트를 번갈아 5라운드. Node 24.21(V8), 같은 노트북, 각 20초:

| 커널 | TS (Mframes/s) | Rust WASM (Mframes/s) | WASM / TS | CPU 작업 전 WASM / TS |
|---|---:|---:|---:|---:|
| delay | 9.40 | 14.06 | 1.50 | 1.40 |
| chorus | 47.30 | 51.95 | 1.10 | 0.73 |
| phaser | 8.96 | 6.69 | **0.75** | 0.70 |
| flanger | 28.72 | 32.03 | 1.12 | 0.96 |
| tremolo | 25.10 | 31.61 | 1.26 | 0.88 |
| limiter | 85.34 | 97.53 | 1.14 | 1.04 |
| gate | 100.61 | 123.26 | 1.23 | 1.22 |
| tape | 9.58 | 12.27 | 1.28 | 1.30 |
| bitcrusher | 224.35 | 332.70 | 1.48 | 0.49 |
| utility | 191.85 | 368.88 | 1.92 | 1.13 |

3단계(웹)에서 다시 잰 값(같은 노트북, Node 24.21, 각 20초, `tan`/`exp`/`log`/`pow` 호스트 임포트 후):

| 커널 | TS (Mframes/s) | Rust WASM (Mframes/s) | WASM / TS |
|---|---:|---:|---:|
| delay | 9.05 | 13.18 | 1.46 |
| chorus | 45.60 | 50.10 | 1.10 |
| phaser | 8.47 | 10.67 | **1.26** (이전 0.75) |
| flanger | 28.06 | 31.50 | 1.12 |
| tremolo | 23.50 | 29.92 | 1.27 |
| limiter | 82.48 | 92.90 | 1.13 |
| gate | 97.17 | 119.05 | 1.23 |
| tape | 9.19 | 11.60 | 1.26 |
| bitcrusher | 222.74 | 334.15 | 1.50 |
| utility | 193.28 | 366.27 | 1.90 |
| eq (8밴드 모두, 기울기 최대) | (내장 노드) | 32.35 | — |
| filter (48 dB/oct) | (내장 노드) | 60.37 | — |
| compressor | (내장 노드) | 33.01 | — |
| drive | (내장 노드) | 5.14 | — |
| reverb (크기 1, 로우컷) | (내장 노드) | 2.34 | — |

EQ 등 5종은 비교 대상이던 Web Audio 내장 노드가 브라우저 네이티브 코드라 Node에서 잴 수 없어 절대값만 적었습니다. 가장 무거운 리버브도 48 kHz 실시간의 약 49배입니다. phaser는 프레임·채널마다 `pow`·`tan`을 부르는데, 이를 호스트 `Math`에서 임포트하자 0.75 → 1.26배가 됐고 TS 커널과는 여전히 비트 동일입니다. `sin`/`cos`까지 임포트하면 chorus·flanger가 오히려 느려져(1.17 → 0.97) 둘은 `libm`에 남겼습니다.

WASM 쪽 개선(1단계)은 위의 구조 변경(블록 루프, settled, 캐시) 덕분이고, 추가로 `floor`/`ceil`/`sqrt`를 `libm`의 정수 비트 조작 대신 wasm 명령으로 바꿨습니다(`libm`은 nightly 전용 스위치 뒤에서만 씀). 남은 phaser는 프레임·채널마다 `sin`·`pow`·`tan`을 부르는데, TS의 `Math.*`는 V8 안의 네이티브 C++(fdlibm) 코드이고 WASM은 같은 계열 알고리즘(musl)을 wasm 코드로 돌리기 때문입니다. (3단계에서 `Math` 임포트로 해결, 위 표.)

### 크기

> 기록: `garak-dsp.wasm`은 0.3.3에서 삭제됐습니다. 지금 웹 모듈은 `garak-engine.wasm` 하나(예산 580 KiB / 227 KB gzip)입니다.

| 산출물 | 크기 | 예산 |
|---|---|---|
| `garak-dsp.wasm` 3단계(웹) | **107,779 바이트 (105.3 KiB)**, gzip 37,869 바이트 (`tan`/`exp`/`log`/`pow`를 임포트해 `libm` 코드가 빠지고, 리버브 커널 내보내기가 더해짐) | 128 KiB / gzip 80 KB |
| `garak-dsp.wasm` 1단계 (opt-level 3, fat LTO) | 112,429 바이트 (109.8 KiB), gzip 40,343 바이트 (CPU 작업 전 103,835 / 37,159: 커널별 블록 루프와 settled 루프 특수화로 +8.4 KiB) | 128 KiB / gzip 80 KB (아키텍처 검토의 1단계 예산) |
| 같은 모듈 opt-level `"s"` | 83,820 바이트, gzip 30,346 바이트 | (참고: 워크릿은 CPU가 병목이라 3 유지) |

예산을 96 KiB에서 128 KiB로 올리고 gzip 80 KB 검사를 추가했습니다(`scripts/rust.mjs`, CI가 둘 다 확인). 코드 85 KB 중 대부분은 15종 커널과 `libm` 함수입니다.

## 2단계: 기타 랙

`makeEffect("guitar-rig")`(dsp.cpp `GuitarRig`, 0.3.3에서 삭제)를 `garak-dsp`로 옮겼습니다. 데스크톱(Rust 렌더 엔진)과 웹이 모두 같은 Rust 랙을 씁니다.

### 범위와 구조

| 모듈 (코드) | C++ 원본 | Rust (`rust/garak-dsp/src/fx/guitar/`) |
|---|---|---|
| 컴프 (1) | `RigComp` + `Compressor` | `modules.rs` `Comp` (dynamics.rs `Compressor`를 Sustain에서 유도한 설정으로) |
| 드라이브 (2) · 퍼즈 (7) | `RigDrive` · `RigFuzz` + `Saturator` | `Clipper` (입력 하이패스, 17탭 2배 오버샘플 tanh, 톤 로우패스, DC 차단; 켜져 있으면 8프레임 지연) |
| 앰프 (3), 모델 5종 | `RigAmp` | `Amp` (프리앰프 셰이퍼, 인터스테이지 로우패스, 파워 셰이퍼, 톤 스택 4밴드; 켜져 있으면 16프레임 지연) |
| 캐비닛 + 마이크 (4), 캐비닛 5 × 마이크 5 | `RigCabinet` | `Cabinet` (IIR 7단: 하이패스, 공진, 미드, 프레즌스, 셸프, 로우패스 2개. IR 파일·지연 없음) |
| 코러스 (5) · 딜레이 (6) | `RigChorus` · `RigDelay` + `Chorus` · `Delay` | `RigChorus` · `RigDelay` (딜레이 라인은 호출자 저장 공간) |
| 페이저 (8) · 트레몰로 (9) | `RigPhaser` · `RigTremolo` + `Phaser` · `Tremolo` | `RigPhaser` · `RigTremolo` (스위치 12 ms 페이드) |
| 리버브 (10) | `RigReverb` (`blendedKernel`) | `RigReverb` (리버브의 홀 IR을 Decay로 섞은 것, reverb.rs `StereoConvolver`) |
| 튜너 (11) | `RigTuner` | 켜면 음소거. 평면 처리에서는 튜너 위치의 신호(모노 `(l + r) / 2`)를 탭으로 내보냄 |

- `catalog.rs`: `guitarRigDefs()`와 같은 순서의 파라미터 154개(기본 46 + 사본 `_2`/`_3` 90 + `rackSlot0..17`). 모듈 사본의 카탈로그 인덱스는 컴파일 시 표(`INDEX`)로 만듭니다. C++ 어댑터가 생성 시 두 카탈로그를 id 단위로 대조합니다.
- `mod.rs` `GuitarRig`: 랙 자리 18개를 **구조체 안에 미리 할당**합니다(자리마다 가장 큰 모듈인 앰프 크기, 약 40 KiB). 어떤 배치도 구조체가 가진 것 이상의 메모리를 요구하지 않고, 처리는 할당·패닉 없이 모듈 순서대로 블록 단위입니다. 빈·알 수 없는·한도 초과·중복 자리는 C++처럼 건너뜁니다.
- **저장 공간 배치는 랙 순서가 아니라 (코드, 사본) 순서**입니다(코러스 → 딜레이 → 리버브). 그래서 랙 순서만 바꾼 재구성은 저장 공간을 통째로 맞바꾸는 O(1) 인계가 되고(C++ `takeStateFrom`과 같은 결과), 모듈을 더하거나 빼면 겹치는 모듈의 딜레이 라인·리버브 상태를 복사합니다.
- **구조 파라미터.** `rackSlot*`, 각 리버브의 `reverbDecay*`·`reverbEnabled*`는 C++ `liveEffectParameter`처럼 재구성 대상입니다(새 랙 + `take_state_from`, 모듈 코드·사본으로 짝지음). 나머지는 `automate` / `set_param` + `commit`으로 제자리에서 글라이드합니다.
- **리버브 IR.** 켜진 리버브 사본마다 커널이 필요합니다(`reverb_decays`가 알려 줌). 커널은 리버브와 같은 방식으로 제어 스레드에서 만듭니다: `generate_reverb_ir`(= `reverb::generate_ir(sr, 홀, decay)`) + `reverb::prepare_kernels`. 같은 크기의 홀 리버브와 IR이 같아 엔진·C++ 어댑터·웹이 캐시를 공유합니다.
- `GuitarRig::empty` + `build`: 40 KiB 구조체를 제자리에서 만드는 두 단계 생성자(64 KiB 스택의 WASM 워크릿용). `new`는 둘을 합친 것입니다.

### 경계: C ABI, C++, 엔진, WASM

- **C ABI** (`garak-ffi/src/rig.rs`, `garak_rust.h`에 추가, ABI 버전은 그대로 2): `garak_rs_rig_size/align`, 카탈로그(`param_count/param_id/param_range`), `reverb_ir_len/scratch_len/generate_ir`, `reverb_decays`, `storage_len`, `init`(커널 포인터 3개), `process`/`process_planar`, `automate`, `set_param`/`commit`/`param`, `reset`, `latency`, `tail`, `take_state`. 커널 길이·준비는 기존 `garak_rs_reverb_kernel_len/prepare_kernels`를 씁니다.
- **C++** (0.3.2까지, `rust_effects.inc` `RustGuitarRig`, 0.3.3에서 삭제): C++과 같은 `Reader` 검증, 카탈로그 대조, (샘플레이트, float Decay)별 플레이트 커널 캐시(`blendedKernel`처럼 쓰는 동안 + 최근 4개), `sharedResources`로 커널 메모리 보고. 리그는 `garak_rs_fx` 종류가 아니어서 선택 배열의 마지막 칸(`GARAK_RS_FX_COUNT`)을 씁니다. `GARAK_RUST_EFFECTS=all`(데스크톱 기본)과 `setEffectBackend("guitar-rig", …)`가 리그를 포함하고, `none`이면 C++ 랙입니다.
- **엔진** (`garak-engine/src/insert.rs`): `guitar-rig` 인서트를 받습니다(거부 제거). 라이브 노브는 Param diff, 구조 파라미터는 그 트랙만 재준비(상태 인계), 플레이트 커널은 리버브 캐시에서 공유, 렌더 중 힙 사용 0(`tests/guitar_rig.rs`).
- **WASM** (`garak-wasm/src/rig.rs`, 0.3.3에서 삭제. 지금 웹은 엔진의 인서트): `garak_rig_*` 슬롯 모델(인스턴스당 16개), 전용 파라미터 버퍼(154개), 튜너 탭 버퍼, `garak_rig_create_prepared`(메인 스레드가 `garak_reverb_build(rate, 0, decay)`로 만든 커널을 복사만). 리그 상태·저장 공간·커널은 이펙트 영역 할당기에 있습니다.

### 웹: Rust 워크릿이 기본, Web Audio 랙은 대체 경로

> 0.3.3 기준: 아래의 기타 랙 워크릿(`garak-guitar-rig-v1`, `rustRig.ts`, `guitarRigRust.ts`)과 Web Audio 랙은 모두 삭제됐습니다. 지금 웹의 기타 랙은 통합 엔진(`garak-engine.wasm`)의 `guitar-rig` 인서트로만 렌더하고 대체 경로가 없습니다. 튜너 표시는 엔진이 아직 분석 데이터를 보내지 않아 웹에서도 비어 있습니다(데스크톱과 같음). 0.3.2에서는 엔진 안에서 랙 인서트를 지을 때 64 KiB wasm 스택이 넘쳐 트랩했고 웹이 조용히 Web Audio 랙으로 대체됐습니다. 0.3.3에서 wasm32 스택을 256 KiB로 올렸습니다([RUST_ENGINE 5.5](RUST_ENGINE.md#55-크기)).

이전 웹 랙은 C++과 다른 구현이었습니다(`WaveShaperNode` 커브 + 브라우저 오버샘플링, Web Audio 딜레이·컨볼버 두 개, 노드 그래프). 이제 `prepareGuitarRig`가 페이지의 `garak-dsp.wasm`을 받아 두고, 리그 내보내기가 있으면 `createRig`가 **워크릿 노드 하나**(`garak-guitar-rig-v1`, `src/devices/guitar-rig/rustRig.ts` + `src/audio/rust/guitarRigRust.ts`)로 데스크톱과 같은 Rust 랙을 돌립니다.

- 출력 0은 랙(스테레오), 출력 1은 튜너 위치의 모노 신호로 튜너의 `AnalyserNode`에 들어갑니다(튜너 화면 그대로 동작).
- 노브는 `params`(시각 `at`에 적용), 자동화는 `schedule`(제자리 글라이드, 재구성 없음 = 데스크톱 자동화 레인과 같음), 구조 편집은 메인 스레드가 플레이트 커널을 만들어 `rebuild`로 보냅니다(노브를 돌리는 동안 80 ms에 한 번, 최근 6개 캐시). 워크릿은 같은 인스턴스 안에서 새 랙을 만들어 `takeStateFrom`합니다.
- **대체 경로.** 모듈이 없거나 `garak.rustDsp=0`이면 기존 Web Audio 랙(`buildRig`). 워크릿이 Rust 랙을 만들지 못하면(슬롯·메모리 부족) `{ type: 'backend', rust: false }`를 보내고, 메인 스레드가 같은 입·출력 사이에 Web Audio 랙을 끼워 넣습니다(튜너 탭도 이어 줌). 진단: `globalThis.__garakGuitarRig = { rust, webAudio }`.
- 내보내기 꼬리(`tailSeconds`)의 딜레이 항을 네이티브 식(`min(30, 시간 × (반복 + 1) + 0.85)`, 피드백 > 0.01)으로 맞춰 웹 내보내기 길이가 데스크톱과 같습니다.
- 웹의 지연: 랙은 앰프 16 + 드라이브/퍼즈 8프레임 지연을 그대로 냅니다(웹 그래프에는 PDC가 없음, 이전 `WaveShaperNode` 오버샘플링도 보정 없이 지연이 있었음). 워크릿이 `backend` 메시지에 `latency`를 담아 보냅니다.

### 결과

**Rust ↔ C++** (`garak-rust-parity-test guitar-rig`, `compare()`와 같은 하네스: 같은 입력·블록·`EffectControl` 자동화·`takeStateFrom`, 지연·꼬리 매 블록 비교):

| 묶음 | 렌더 | 내용 | Windows MinGW (로컬) | Windows MSVC (CI) | macOS arm64 (CI) |
|---|---:|---|---:|---:|---:|
| 기본 랙 | 2 | 기본값(템포 변경 포함), 빈 랙 | 비트 동일 | 비트 동일 | -198.7 |
| 앰프 모델 | 50 | 모델 5종 × (기본, 최대 게인, 노브 8개 스윕) | 비트 동일 | 비트 동일 | -162.6 |
| 캐비닛 × 마이크 | 30 | 5 × 5 조합(위치·거리 변화), 노브 5개 스윕 | 비트 동일 | 비트 동일 | 비트 동일 |
| 페달 | 108 | 페달 9종 단독: 파라미터마다 최소·최대 생성, 자동화 스윕(범위 밖 포함), 스위치 토글 | 비트 동일 | 비트 동일 | -144.5 |
| 전체 랙 | 427 | 모든 모듈 + 사본 5종이 켜진 18자리 랙: 파라미터 154개 전부 최소·최대 생성과 자동화 스윕 | 비트 동일 | 비트 동일 | -121.1 |
| 재배치·사본·인계 | 2 | 랙 순서 바꿈(O(1) 인계), 사본 추가, 바이패스, 제거, 리버브 Decay 재구성, 리버브 끔, 튜너, `reset` | 비트 동일 | 비트 동일 | -139.2 |
| 무작위 랙 | 8 | 무작위 배치(사본 포함)·파라미터·블록별 자동화·`reset`·다른 랙으로 인계 | 비트 동일 | 비트 동일 | -138.5 |
| 44.1 / 96 kHz | 4 | 전체 랙, 기본 랙 | 비트 동일 | 비트 동일 | -141.0 |

지연·꼬리는 세 플랫폼의 모든 렌더·블록에서 같았습니다. Windows는 두 툴체인 모두 631렌더 전부 비트 동일, macOS arm64는 AppleClang의 FMA 축약 때문에 float 반올림 수준의 차이(최악 -121.1 dBFS, 1단계 커널 표와 같은 원인)입니다. 검증: 리그 코러스 지연 14 → 14.1 ms, 캐비닛 하이패스 Q 0.72 → 0.73으로 일부러 바꾸면 해당 묶음이 -67 ~ -3.6 dBFS로 실패합니다. **렌더 엔진**(`garak-rust-engine-parity-test`): 리그 인서트(리버브·사본 포함, 앰프 게인 오토메이션)를 넣은 오프라인 내보내기 48 kHz/4096·44.1 kHz/128과, 재생 중 노브 diff + 랙 재배치(트랙 재준비) 모두 C++ 엔진과 **비트 동일**(C++·Rust 이펙트 양쪽, MinGW·MSVC. macOS arm64는 Rust 이펙트 기준 비트 동일, C++ 이펙트 기준 -134.9 ~ -138.5 dBFS). `GARAK_RUST_EFFECTS=all`의 엔진 회귀 테스트도 리그를 Rust로 돌려 통과합니다.

**웹(WASM) ↔ 데스크톱(네이티브 Rust)** (`src/audio/rust/guitarRig.test.ts`, 0.3.3에서 `garak-dsp.wasm`과 함께 삭제; `cargo test -p garak-ffi`가 쓴 장면): 전체 랙 + 리버브 + 튜너, 노브 변경, 구조 재구성(커널은 메인 스레드 인스턴스에서) → **-327.6 dBFS**(오디오), **-343.2 dBFS**(튜너 탭).

**CPU** (`garak-rust-bench 5 guitar-rig`, 48 kHz, 128프레임, 같은 노트북 MinGW):

| 경우 | C++ (Mframes/s) | Rust (Mframes/s) | Rust / C++ | automated | C++ × 실시간 |
|---|---:|---:|---:|---:|---:|
| 기본 랙 + 드라이브·코러스·딜레이 | 1.91 | 2.14 | 1.12 | 1.06 | 40 |
| 전체 랙 10모듈(리버브 포함) | 0.64 | 1.01 | 1.58 | 1.57 | 13 |

CI 러너(같은 벤치 3초, 두 번 실행): Windows MSVC 기본 랙 1.44(automated 1.34~1.35), 전체 랙 1.44(1.38~1.39). macOS arm64 기본 랙 1.02~1.03(0.96~1.01), 전체 랙 1.01~1.04(0.97~1.01). 게이트(Rust 시간 ≤ C++의 1.15배, 비율 0.87 이상)는 CI의 `garak-rust-bench 3 --gate=1.15 guitar-rig` 단계가 강제하고, 세 툴체인 모두 통과합니다. 자동화는 값이 바뀐 모듈만 다시 읽습니다. C++은 모든 모듈을 다시 읽지만 바뀌지 않은 값은 아무것도 바꾸지 않으므로 결과는 같습니다. 이 최적화 전에는 macOS의 automated 전체 랙이 0.67이었습니다. WASM(Node 24, 같은 노트북): 기본 랙 실시간의 26.6배, 전체 랙 11.5배.

**크기.** 리그로 `garak-dsp.wasm`이 146 → **196.6 KiB(gzip 69.5 KB)**가 되어 원시 예산을 160 → 208 KiB로 올렸습니다(gzip 80 KB 예산은 그대로). 늘어난 것은 코드 약 43 KiB(모듈 11종, 랙, 인계)와 카탈로그 약 5 KiB입니다. 줄인 것: 카탈로그를 `const` 대신 `static`(사용처마다 복사되던 6.6 KiB), 제어 경로의 필터 설계를 한 함수로(`set_filter`, `#[inline(never)]`), wasm32에서만 바이쿼드·셰이퍼·컨볼버 호출을 인라인하지 않음(네이티브는 그대로 인라인, -10 KiB).

**남은 일.** C++ `GuitarRig` 삭제(TS Web Audio 랙은 0.3.3에서 삭제), 튜너 분석을 엔진에서 UI로 보내기(0.3.3부터 웹 튜너 표시는 비어 있음).

## 3단계(웹): Rust WASM이 웹 기본 경로

> 0.3.3 기준: 이 단계의 웹 경로(`garak-dsp.wasm` 이펙트 워크릿, TS 커널, Web Audio 내장 노드 대체, `garak.rustDsp`, `scripts/rust-dsp-smoke.mjs`, `effectsParity.test.ts`)는 모두 삭제됐습니다. 이펙트는 이제 통합 엔진(`garak-engine.wasm`) 안에서만 돌고, `src/audio/rust/effects.test.ts`가 내장 이펙트 전부와 카탈로그 전체(기타 랙 프리셋 포함)를 엔진으로 렌더해 유한·가청을 확인합니다. 아래는 기록입니다.

| 항목 | 이전 (0.3.0) | 지금 |
|---|---|---|
| 시김새 10종 (딜레이·코러스·페이저·플랜저·트레몰로·리미터·게이트·테이프·비트크러셔·유틸리티) | TS 커널(`kernels.ts`) | Rust WASM (실패 시 TS 커널) |
| EQ·필터 | `BiquadFilterNode` 32/4단 | Rust `BiquadChain` (C++ `eq_effects.inc`과 같은 소리) |
| 컴프레서 | `DynamicsCompressorNode` (브라우저 자체 니·자동 메이크업) | Rust `Compressor` (dsp.cpp, 6 dB 니, 메이크업은 파라미터만) |
| 드라이브 | `WaveShaperNode` 2x + 로우패스 | Rust `Drive` (17탭 하프밴드 2배, tanh) |
| 리버브 | `ConvolverNode` 두 개(짧은/긴 IR) + 게인 | Rust 분할 컨볼루션(크기로 섞은 IR 하나, dsp.cpp와 같음) |
| 기타 랙 | Web Audio 노드 + TS 워크릿 | Rust 워크릿 하나 (데스크톱과 같은 랙, [2단계](#2단계-기타-랙); 실패 시 Web Audio 노드) |

- **소리 동일성 근거.** `effectsParity.test.ts`에서 WASM의 EQ·필터·컴프레서·드라이브는 C++ 코드를 그대로 옮긴 TS 참조와 **비트 동일**, 리버브 임펄스 응답은 신호 대비 **-127.3 dBFS**(FFT float 반올림)입니다. 데스크톱은 같은 Rust 커널을 쓰고, Rust ↔ C++은 `garak-rust-parity-test`가 Windows에서 비트 동일로 묶습니다. 시김새 10종의 WASM ↔ TS 잔차는 위 표 그대로입니다(phaser·tremolo·limiter·gate·bitcrusher·utility 비트 동일, 나머지 ≤ -138.5 dBFS).
- **이전 웹 소리와는 다릅니다**(의도한 변화). `node scripts/rust-dsp-smoke.mjs`의 같은 7이펙트 체인 내보내기에서 Rust 경로와 끈 경로(Web Audio 노드)의 차이는 -1.8 dB(신호 대비)로, 주로 `DynamicsCompressorNode`의 자동 메이크업 게인(Rust 쪽 RMS 0.021 vs 0.034)과 리버브 IR 구성 차이입니다. 청취 확인 전까지는 `garak.rustDsp=0`으로 이전 소리를 들을 수 있습니다.
- **브라우저 확인**(`scripts/rust-dsp-smoke.mjs`, 로컬 Chrome): 앱 로드 → 새 프로젝트 → 오디오 트랙에 EQ·필터·컴프·드라이브·페이저·딜레이·리버브 → 내보내기 + 실시간 재생. Rust 워크릿 21개, 대체 0개, 내보내기 RMS 0.021(최대 0.23), 실시간 트랙 레벨 0.106·마스터 0.087, 콘솔 오류 없음. 끈 경우 Rust 0개(TS 워크릿 6개). `GARAK_CHROMIUM_EXECUTABLE`로 설치된 Chrome을 쓸 수 있습니다.
- 남은 일: 없음(C++ 커널은 0.3.3에서 삭제, `kernels.ts`와 웹 내장 노드 대체 경로도 0.3.3에서 삭제). 웹 PDC(드라이브 8프레임, 기타 랙 앰프 16프레임)는 엔진이 처리합니다.

## 빈티지 악기: Rust가 유일한 구현

옥구슬 EP(`okgu-ep`), 한밤 106(`hanbam-106`), 엠버 RB706(`ember-rb706`)은 C++·TS 원본 없이 **처음부터 Rust 한 벌로** 쓴 내장 악기입니다(라이브러리 악기 › 빈티지). 샘플 없이 합성하고, 타사 소스는 쓰지 않았습니다(공개된 DSP 기법만 참고: 모달 합성, 패러데이 픽업의 다항식 근사, 2연산 FM, PolyBLEP, 상태변수 필터, 4단 1차 올패스 페이저, 2탭 BBD식 코러스). 그래서 `THIRD_PARTY_NOTICES`에 더할 것이 없습니다.

엠버 RB706은 파라미터 32개 한도에 맞추려고 종류를 나누지 않고 `engine` 하나로 세 보이스를 고릅니다. 0은 모달 타인(기본 프리셋 Ember Phase EP: 울림 T60 약 22초, 페이저 1.25 Hz, 좌우 약 158°), 1은 2연산 FM, 2는 톱니/펄스 감산입니다. 페이저·트레몰로·코러스는 공통입니다.

| | 옥구슬 EP | 한밤 106 |
|---|---|---|
| 음원 | 건반마다 복소 회전자 모드 3개: 기본음, 살짝 어긋난 톤바 모드(느린 맥놀이), 타인의 2차 굽힘 모드(약 6.27배, 세게 칠수록 큼) | 보이스마다 DCO 하나: PolyBLEP 톱니, 펄스(PWM: 수동/LFO/ENV), 한 옥타브 아래 사각 서브, 노이즈 |
| 성격 | 비대칭 포화 픽업(작은 신호 이득 1로 정규화, 벨로시티 × `bark`로 구동 → 짝수 배음 바크), 해머 노이즈, 댐퍼(맨 위 옥타브는 댐퍼 없음)와 댐퍼 소리 | HPF 4단(부스트/0/1/2), 레조넌스 4폴 ZDF 래더(입력 포화, 자기 발진), ADSR(필터·VCA 공용) 또는 GATE VCA, 지연 LFO(비브라토·PWM·필터), 포르타멘토 |
| 뒤 단 | 틸트 톤, 앰프 드라이브 + 스피커 롤오프, 트레몰로 → 스테레오 오토팬, DC 차단 | 코러스 I(0.513 Hz) / II(0.863 Hz) / I+II(9.75 Hz): 한 지연선의 두 탭을 반대 위상 삼각 LFO로 흔들어 좌우 |
| 보이스 | 16 (같은 건반은 같은 타인을 다시 침), 조용한 릴리즈 보이스부터 훔침 | 1/4/6/8 (1 = 레가토 모노, 마지막 음 우선), 빈 보이스 라운드로빈 → 가장 오래 릴리즈된 보이스 → 가장 오래 누른 보이스, 엔벨로프는 현재 값에서 다시 시작(클릭 없음) |

구조:

```
rust/garak-dsp/src/instruments/
  mod.rs      Instrument(종류별 엔진 enum), 파라미터 카탈로그, 이벤트(24바이트 #[repr(C)]), CC7/11/64·벤드·모드 처리, 패리티 장면
  dmath.rs    결정적 수학: sin/cos/exp2/log2/tanh/tan을 + - * / 다항식과 비트 조작으로만
  ep.rs       옥구슬 EP
  poly.rs     한밤 106
  ember/      엠버 RB706 (타인 · FM · 감산, 공통 페이저/코러스)
  parity.golden  패리티 장면 체크섬(Rust 테스트·C++ 테스트·WASM 테스트가 모두 읽음)
rust/garak-ffi/src/instruments.rs   garak_rs_instrument_* (호출자 소유 상태, 소멸자 없음)
src/devices/vintage/                카탈로그(params.ts), 프리셋, 사용자 프리셋, 사용 가능 여부(availability.ts), 편집기 UI
(웹 악기 보이스는 garak-engine의 instrument.rs가 garak-dsp instruments를 씁니다. 이전 native/src/rust_instrument.hpp, garak-wasm/src/instruments.rs, vintageWasm.ts, web.ts·queue.ts·vintage.worklet.ts는 0.3.3에서 삭제)
```

**한 구현, 두 엔진.** 효과 커널은 네이티브에서 플랫폼 libm을, wasm32에서 `libm` 크레이트를 써서 마지막 비트가 다를 수 있지만, 악기는 `dmath.rs`의 함수만 씁니다. IEEE-754 사칙연산과 `sqrt`는 모든 타깃에서 같은 값을 내고 Rust는 부동소수점 연산을 스스로 합치거나(FMA) 재배열하지 않으므로, **C++ 엔진과 브라우저 워크릿이 비트 단위로 같은 샘플**을 냅니다. 제어 틱(EP 32프레임, 106 4프레임)은 블록과 무관한 프레임 카운터로 돌고 노이즈는 보이스마다 따로라서, 호스트가 블록을 어떻게 자르든 출력이 같습니다. 서브노멀 직전 값은 직접 0으로 내려 호스트의 FTZ/DAZ 설정과도 무관합니다.

**네이티브.** 타임라인 컴파일러는 이 악기들을 `builtin-synth` 소스로 보내고, Rust 렌더 엔진이 그래프 안에서 렌더합니다(0.3.2까지 있던 C++ 어댑터 `rust_instrument.hpp`는 0.3.3에서 삭제). 라이브 노트오프는 IEUM WAVE처럼 서스테인 페달 동안 미뤄지고(타임라인 페달은 노트오프에 이미 반영됨), 벤드 범위(131) 메타 컨트롤러도 받습니다. 파라미터 편집으로 트랙이 다시 만들어져도 `take_state`로 울리던 보이스·코러스 지연선을 이어받고, 악기 파라미터 자동화는 블록마다 값을 넣어 DSP 안에서 글라이드합니다. 호스트는 `hello.vintage.available`(항상 참)로 지원을 알립니다.

**웹.** 0.3.3부터 두 악기는 통합 엔진(`garak-engine.wasm`)의 일부라, 엔진 모듈을 불러오면 웹에서 쓸 수 있습니다. 모듈을 못 불러오면 오디오 설정 자체가 실패합니다(대체 경로 없음). 다음은 0.3.2까지의 Web Audio 경로 기록입니다: `prepareVintage()`가 시김새 커널과 **같은** `garak-dsp.wasm` 모듈(`sharedGarakWasmModule`, 페이지당 한 번 받아 컴파일)을 쓰고 워크릿을 등록합니다. 3단계(웹)부터 `pnpm build`가 이 모듈을 함께 만들므로 웹 배포에서도 악기가 소리를 냅니다. 모듈은 `Math.*` 초월 함수를 임포트하므로 악기 워크릿도 `MATH_IMPORTS`로 인스턴스를 만듭니다(악기 자체는 `dmath.rs`만 써서 샘플은 호스트 `Math`와 무관). `garak.rustDsp=0`은 이펙트만 TS로 돌리고 악기는 끄지 않습니다. 트랙 입력·악기마다 첫 음에서 `AudioWorkletNode`를 하나 만들고, 음표·컨트롤러·파라미터를 AudioContext 시각이 붙은 이벤트로 보내 렌더 퀀텀 안에서 샘플 단위로 적용합니다(`queue.ts`: 노트오프 이동, 아직 시작 안 한 음 취소). 오프라인 내보내기는 포트 메시지 도착 시점에 기대지 않도록 모든 이벤트를 모았다가 노드를 만들 때 `processorOptions`로 넘깁니다(`flushVintage`). TS 대체 경로는 없습니다: 모듈을 못 불러오면(Rust 없이 `pnpm dev`, AudioWorklet 없음) 악기는 라이브러리에 보이고 편집·저장되지만 회색으로 소리가 나지 않습니다(재생 시 이유를 알림).

**테스트.**

| 검사 | 위치 | 결과 (로컬, Windows MinGW / Node 24) |
|---|---|---|
| 단위: 감쇠·릴리즈·페달·벨로시티 밝기·오토팬·훔치기·레가토·자기 발진·블록 독립 | `cargo test -p garak-dsp instruments` | 통과 |
| C++(FFI) 패리티 장면 = `parity.golden` | `native-rust-instruments` (`rust_instrument_test.cpp`) | 두 악기 비트 동일, 블록 크기(128/97) 독립 |
| WASM 패리티 장면 = `parity.golden`, 카탈로그 = `params.ts`, 프리셋 전부 재생 | `src/audio/rust/vintage.test.ts` (`garak-dsp.wasm`용, 0.3.3에서 삭제) | 두 악기 비트 동일, 블록 크기(128/71) 독립 |
| CPU: 8보이스 @ 48 kHz < 한 코어의 3 % | `native-rust-instruments` (CI 게이트) | EP 0.44 %, 106 1.31 %(최악 설정: 모든 오실레이터·레조넌스·코러스 I+II) |
| 워크릿 CPU(참고) | `vintage.test.ts` (0.3.3에서 삭제) | EP 0.53 %, 106 1.46 % |
| 엔진: 타임라인 음, 라이브 페달, 파라미터 편집 중 울림 유지, 알 수 없는 파라미터 거부 | `native-rust-instruments` | 통과 |
| 웹 브라우저: 엔진 모듈 로드 후 사용 가능, 내보내기·실시간 재생 | `pnpm vintage:smoke` (로컬 Chrome, 0.3.3부터 엔진 경로) | (0.3.2, `garak-dsp.wasm` 경로) EP 내보내기 RMS 0.073·트랙 레벨 0.21, 106 RMS 0.048·0.08 |

DSP를 바꾸면 체크섬이 바뀝니다. `cargo test -p garak-dsp parity_scene -- --nocapture`가 새 값을 출력하면 `parity.golden`을 고치고, C++ 테스트가 같은 값에 닿는지 확인합니다.

**크기.** (0.3.3에서 삭제된 `garak-dsp.wasm` 기록. 지금은 `garak-engine.wasm` 예산에 포함) 두 악기로 `garak-dsp.wasm`이 커져 원시 크기 예산을 128 KiB에서 160 KiB로 올렸습니다(gzip 80 KB 예산은 그대로). 3단계(웹)의 수학 함수 임포트와 합친 빌드는 **148,879 바이트(145.4 KiB), gzip 52,556 바이트**입니다(3단계만 105.3 KiB). 차가운 경로(노트온·핸들러·계수 계산)는 `#[inline(never)]`로, 패닉 메시지가 부동소수점 포매터를 끌고 오지 않도록 `f64::clamp` 대신 `clampf`를 씁니다.

## WASM을 wasm-bindgen 없이 쓰는 이유

아래 이유는 지금의 `garak-engine.wasm`(`garakEngineWasm.ts`, `engineHost.ts`의 `loadGarakEngineModule`)에도 그대로 적용됩니다. 함수 이름·슬롯 모델은 0.3.3에서 삭제된 `garak-dsp.wasm` 로더 기준의 기록입니다.

- `AudioWorkletGlobalScope`에는 `fetch`가 없고 엔진에 따라 `TextDecoder`도 없습니다. wasm-bindgen이 만드는 접착 코드는 이를 가정하고, 워크릿 번들에 ES 모듈로 넣어야 합니다.
- 오디오 경로는 숫자와 `f32` 블록만 오갑니다. 함수 ~40개와 정적 버퍼 몇 개(샘플 2개, 파라미터, 미터, 텍스트)면 충분해서 로더가 평범한 TS입니다(`garakWasm.ts`).
- 임포트는 `math` 모듈의 `Math.tan/exp/log/pow` 넷뿐입니다(위 [결정성](#실시간-규칙)). 래핑하지 않은 내장 함수 자체를 넘겨야 엔진이 빠른 경로를 씁니다.
- 흐름: 메인 스레드에서 `loadGarakWasmModule()`로 `WebAssembly.Module`을 컴파일(ABI 확인 포함) → `processorOptions`로 워크릿에 전달(구조적 복제 가능) → 워크릿에서 `instantiateGarakWasm(module)`로 동기 인스턴스화. 이미 컴파일된 모듈이라 ~100 KiB여도 동기 인스턴스화 제한에 걸리지 않습니다.
- 오디오 컨텍스트마다 인스턴스를 공유하고(단일 스레드, 모자라면 추가) 커널 종류마다 슬롯 32개, 한 번에 최대 4096프레임(넘으면 로더가 나눠 처리)입니다. 메모리는 이펙트 생성 때만 자라고, 로더는 매 호출 전 `memory.buffer`가 바뀌었는지 보고 뷰를 다시 만듭니다.

## 빌드 프로필

| 프로필 | 설정 | 용도 |
|---|---|---|
| `dev` | opt-level 0, `garak-dsp`·`libm`만 1, incremental, 줄 번호 디버그 정보만, panic=abort | 편집·테스트 반복 |
| `release` | opt-level 3, `lto = "thin"`, `codegen-units = 1`, panic=abort | 네이티브 staticlib. 배포·CI·`pnpm native:build`·`pnpm rust:build` |
| `dev-native` | release 상속, opt-level 2, `lto = false`, `codegen-units = 16`, incremental | 로컬 `pnpm desktop:dev`만. 배포 산출물에 쓰지 않음 |
| `wasm` | release 상속 + `lto = "fat"`, `strip` | `wasm-engine`의 바탕. (기록: 삭제된 `garak-dsp.wasm`은 이 프로필로 빌드했고, opt-level `"s"`는 82 KiB로 20 KiB 작지만 워크릿은 CPU가 병목이라 3을 유지) |
| `wasm-engine` | `wasm` 상속 + opt-level `"s"`, `garak-dsp`만 3 | `pnpm rust:wasm` → `garak-engine.wasm` ([RUST_ENGINE 5.5](RUST_ENGINE.md#55-크기)) |

## 측정값

Windows 11, Rust 1.100.0 (`x86_64-pc-windows-gnu`), 로컬 노트북. 기반 단계(2026-11-15) → 1단계(2026-11-16, 15종 커널):

| 작업 | 기반 | 1단계 |
|---|---|---|
| 툴체인 설치 (rustup 있음, 고정 버전 + wasm32 내려받기) | 약 45초 | (같음) |
| `cargo test --workspace` 깨끗한 빌드(libm 포함) + 실행 | 5.9초 | 11.4초 |
| `garak-dsp` 파일 하나 수정 후 테스트 재빌드 | 1.2초 | 약 2초 |
| `garak-ffi` release 깨끗한 빌드 / 수정 후 | 3.9초 / 0.8초 | 13.8초 / 1.8초 |
| `garak-wasm` (wasm 프로필) 깨끗한 빌드 | 4.5초 | 14.3초 |
| `garak-rust-parity-test` 실행 (15종, 471렌더) | — | 약 5초 |
| `garak-dsp.wasm` 크기 | 24,556 바이트 (24.0 KiB) | **112,429 바이트 (109.8 KiB)**, gzip 40,343 |
| 디스크: 고정 툴체인(gnu, minimal) | 약 1.0 GB (대부분 rustc/LLVM DLL) | (같음) |

## 단계별 이전 계획

전체 아키텍처 검토는 [ARCHITECTURE_REVIEW](ARCHITECTURE_REVIEW.md)(작성되는 대로)와 [AUDIO_CORE_PLAN](AUDIO_CORE_PLAN.md), [NATIVE_AUDIO](NATIVE_AUDIO.md)를 함께 봅니다.

1. **기반 (완료).** 워크스페이스, 설치 스크립트, CI, 패리티 테스트. 작은 커널 세트: 바이쿼드, 게인·팬, Utility.
2. **내장 이펙트 커널 (완료, 이 문서의 1단계).** 시김새 10종, EQ·필터, 컴프레서, 드라이브, 리버브(IR 생성은 제어 스레드 API로 분리, 캐시된 IR 수용). C++ 어댑터 + 이펙트별 스위치(`GARAK_RUST=ON`, 기본 C++), WASM 슬롯 + 워크릿 어댑터(플래그, 기본 꺼짐), 패리티 하네스(C++·TS 모두 ≤ -90 dBFS)와 CPU 기준선. CPU 게이트(이펙트마다 Rust 시간 ≤ C++의 1.15배)는 [CPU 기준선](#cpu-기준선-garak-rust-bench-5)을 봅니다.
3. **경로 전환.** 네이티브는 0.3.0에서 데스크톱 빌드 `GARAK_RUST=ON` + `GARAK_RUST_EFFECTS=all`(완료). 웹은 [3단계(웹)](#3단계웹-rust-wasm이-웹-기본-경로)에서 Rust WASM이 기본이 되고(`pnpm build`가 WASM 포함), EQ·필터·컴프·드라이브·리버브도 Rust 워크릿으로 옮겼습니다(완료). 웹 쪽 "두 벌 유지"는 0.3.3에서 끝났습니다(`kernels.ts`, 웹 내장 노드 대체 경로, `garak-dsp.wasm` 삭제). 남은 것: `sigimsae_effects.inc`와 EQ·컴프·드라이브·리버브의 C++ 구현.
4. **상태 많은 처리.** 기타 랙(완료, [2단계](#2단계-기타-랙): C++ 비트 동일, 엔진·웹 포함), 그 다음 트랙 믹스 루프(ChannelStrip)와 그래프(렌더 엔진, [RUST_ENGINE.md](RUST_ENGINE.md)).
5. **정리 (완료, 0.3.3).** Rust 필수, 플래그(`GARAK_RUST`, `GARAK_RUST_EFFECTS`, `GARAK_RUST_ENGINE`) 제거, C++ 트랙 경로·이펙트 DSP 삭제, 패리티는 골든 레퍼런스로.

## 문제 해결

- **`link.exe` not found / "you may need to install Visual Studio build tools"**: VS 없이 MSVC 호스트가 선택된 상태입니다. `scripts/setup-rust.ps1`을 다시 실행하거나 `rustup set default-host x86_64-pc-windows-gnu` 후 `rust/`에서 `rustup toolchain install`.
- **CMake에서 `can't find crate for core` (타깃 없음)**: C++ 컴파일러와 Rust 호스트가 다릅니다(예: VS 개발자 프롬프트인데 Rust 호스트가 gnu). `rustup target add x86_64-pc-windows-msvc` 또는 반대로 맞춥니다.
- **`Rust is not installed`**: `pnpm rust:*`는 cargo를 PATH와 `~/.cargo/bin`에서 찾습니다. 설치 직후에는 새 터미널을 여세요.
