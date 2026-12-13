# 배포

가락이음은 데스크톱 설치 파일로만 배포합니다. 브라우저용 정적 사이트와 WASM 오디오 엔진(`garak-engine.wasm`)은 제거했습니다. Cloudflare Workers / Pages 설정과 `wrangler.jsonc`도 함께 제거했습니다.

Windows x64 설치 파일과 macOS Apple Silicon DMG를 만들고 올리는 절차는 [릴리스](RELEASING.md)에 있습니다. 로컬 빌드는 [데스크톱](DESKTOP.md)과 [macOS](MACOS.md)를 따릅니다.

엔진이 소리를 내는 경로는 하나뿐입니다. Electron 렌더러가 계획을 네이티브 호스트(`garak-audio-host`)로 보내고, 호스트가 Rust 엔진(`garak-ffi`)으로 렌더합니다.
