# The Rust render engine and DSP core (docs/RUST.md, docs/RUST_ENGINE.md), required by the native host since 0.3.3.
# Builds rust/garak-ffi with cargo (a plain custom command: no Corrosion dependency to pin) and
# exposes it as the imported static library `garak_rust`. garak-ffi is #![no_std], so it needs
# no Rust runtime system libraries on any platform.

set(GARAK_RUST_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../rust")
get_filename_component(GARAK_RUST_ROOT "${GARAK_RUST_ROOT}" ABSOLUTE)

find_program(GARAK_CARGO cargo
  HINTS "$ENV{CARGO_HOME}/bin" "$ENV{HOME}/.cargo/bin" "$ENV{USERPROFILE}/.cargo/bin"
  DOC "cargo (rustup proxy; rust/rust-toolchain.toml pins the toolchain)")
if(NOT GARAK_CARGO)
  message(FATAL_ERROR "The native audio host needs Rust (its render engine is rust/garak-engine). "
                      "Run scripts/setup-rust.ps1 (Windows) or scripts/setup-rust.sh.")
endif()

# The Rust target must match the C++ ABI: MSVC <-> *-windows-msvc, MinGW <-> *-windows-gnu.
set(GARAK_RUST_TARGET "" CACHE STRING "Override the Rust target triple for garak-ffi")
set(garak_rust_target "${GARAK_RUST_TARGET}")
if(NOT garak_rust_target)
  set(garak_arch "${CMAKE_SYSTEM_PROCESSOR}")
  if(CMAKE_GENERATOR_PLATFORM)
    set(garak_arch "${CMAKE_GENERATOR_PLATFORM}")
  endif()
  if(APPLE AND CMAKE_OSX_ARCHITECTURES)
    set(garak_arch "${CMAKE_OSX_ARCHITECTURES}")
  endif()
  string(TOLOWER "${garak_arch}" garak_arch)
  if(garak_arch MATCHES "^(arm64|aarch64)$")
    set(garak_arch aarch64)
  else()
    set(garak_arch x86_64)
  endif()
  if(MSVC)
    set(garak_rust_target "${garak_arch}-pc-windows-msvc")
  elseif(MINGW)
    set(garak_rust_target "${garak_arch}-pc-windows-gnu")
  elseif(APPLE)
    set(garak_rust_target "${garak_arch}-apple-darwin")
  else()
    set(garak_rust_target "${garak_arch}-unknown-linux-gnu")
  endif()
endif()

if(MSVC)
  set(garak_rust_lib_name "garak_ffi.lib")
else()
  set(garak_rust_lib_name "libgarak_ffi.a")
endif()
# A per-build target directory keeps CMake builds from clobbering `pnpm rust:*` outputs in
# rust/target (dev tests, the wasm-engine profile, and `cargo build --release` without `--target`).
# One shared directory would also serialize those cargo processes on a single file lock.
# CI caches this tree inside the CMake binary dir (rust.yml native-parity, desktop.yml's
# build/native-work). Pointing CMake at rust/target would change that cache layout and the
# host-triple split, so the directories stay separate.
set(garak_rust_target_dir "${CMAKE_BINARY_DIR}/rust-target")
# Empty profile is release: packaging, CI, rust.yml and `pnpm native:build`. The release cargo
# command below is written out in full, not assembled from a list: the Visual Studio generator
# has to emit the same command line CI already links. Local `pnpm desktop:dev` passes dev-native
# (rust/Cargo.toml). Audio-thread code is never built with the unoptimised dev profile.
set(GARAK_RUST_PROFILE "" CACHE STRING "Cargo profile for garak-ffi. Empty means --release.")
if(GARAK_RUST_PROFILE STREQUAL "")
  set(garak_rust_profile_dir "release")
else()
  if(NOT GARAK_RUST_PROFILE MATCHES "^[A-Za-z0-9][A-Za-z0-9_-]*$")
    message(FATAL_ERROR "GARAK_RUST_PROFILE '${GARAK_RUST_PROFILE}' is not a cargo profile name.")
  endif()
  # Cargo's built-in profiles do not use their name as the output directory.
  if(GARAK_RUST_PROFILE STREQUAL "dev" OR GARAK_RUST_PROFILE STREQUAL "test")
    set(garak_rust_profile_dir "debug")
  elseif(GARAK_RUST_PROFILE STREQUAL "bench" OR GARAK_RUST_PROFILE STREQUAL "release")
    set(garak_rust_profile_dir "release")
  else()
    set(garak_rust_profile_dir "${GARAK_RUST_PROFILE}")
  endif()
endif()
set(garak_rust_lib "${garak_rust_target_dir}/${garak_rust_target}/${garak_rust_profile_dir}/${garak_rust_lib_name}")
file(GLOB_RECURSE garak_rust_sources CONFIGURE_DEPENDS
  "${GARAK_RUST_ROOT}/garak-dsp/src/*.rs" "${GARAK_RUST_ROOT}/garak-dsp/src/*.golden"
  "${GARAK_RUST_ROOT}/garak-engine/src/*.rs" "${GARAK_RUST_ROOT}/garak-ffi/src/*.rs")
set(garak_rust_manifests
  "${GARAK_RUST_ROOT}/Cargo.toml" "${GARAK_RUST_ROOT}/Cargo.lock" "${GARAK_RUST_ROOT}/rust-toolchain.toml"
  "${GARAK_RUST_ROOT}/garak-dsp/Cargo.toml" "${GARAK_RUST_ROOT}/garak-engine/Cargo.toml" "${GARAK_RUST_ROOT}/garak-ffi/Cargo.toml")

message(STATUS "Rust render engine: ${garak_rust_target} profile ${garak_rust_profile_dir} via ${GARAK_CARGO}")
if(GARAK_RUST_PROFILE STREQUAL "")
  add_custom_command(
    OUTPUT "${garak_rust_lib}"
    COMMAND "${CMAKE_COMMAND}" -E env "CARGO_TARGET_DIR=${garak_rust_target_dir}"
            "${GARAK_CARGO}" build --locked -p garak-ffi --release --target ${garak_rust_target}
    WORKING_DIRECTORY "${GARAK_RUST_ROOT}"
    DEPENDS ${garak_rust_sources} ${garak_rust_manifests}
    COMMENT "cargo build garak-ffi (${garak_rust_target})"
    USES_TERMINAL
    VERBATIM)
else()
  add_custom_command(
    OUTPUT "${garak_rust_lib}"
    COMMAND "${CMAKE_COMMAND}" -E env "CARGO_TARGET_DIR=${garak_rust_target_dir}"
            "${GARAK_CARGO}" build --locked -p garak-ffi --profile ${GARAK_RUST_PROFILE} --target ${garak_rust_target}
    WORKING_DIRECTORY "${GARAK_RUST_ROOT}"
    DEPENDS ${garak_rust_sources} ${garak_rust_manifests}
    COMMENT "cargo build garak-ffi (${garak_rust_target} ${GARAK_RUST_PROFILE})"
    USES_TERMINAL
    VERBATIM)
endif()
add_custom_target(garak_rust_build DEPENDS "${garak_rust_lib}")

add_library(garak_rust STATIC IMPORTED GLOBAL)
set_target_properties(garak_rust PROPERTIES
  IMPORTED_LOCATION "${garak_rust_lib}"
  INTERFACE_INCLUDE_DIRECTORIES "${GARAK_RUST_ROOT}/garak-ffi/include")
add_dependencies(garak_rust garak_rust_build)

