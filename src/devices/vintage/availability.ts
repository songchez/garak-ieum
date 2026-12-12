/**
 * Why the vintage instruments (옥구슬 EP · 한밤 106 · 엠버 RB706) cannot sound. They exist only in the Rust
 * instrument core, which the desktop host links through garak-ffi. Without it the instruments stay in the
 * library, editable and saved, but greyed out and silent.
 */
export const VINTAGE_NATIVE_UNAVAILABLE = '이 데스크톱 오디오 엔진은 Rust 코어 없이 빌드되어 빈티지 악기를 재생할 수 없습니다. 앱을 업데이트해 주세요. 음색 편집과 저장은 사용할 수 있습니다.'
