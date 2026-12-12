# 가락이음에 기여하기

가락이음에 관심을 가져 주셔서 고맙습니다. 버그 제보, 기능 제안, 문서 수정, 코드 기여 모두 환영합니다. English contributions are welcome too.

## 버그 제보와 기능 제안

- [이슈](https://github.com/songchez/garak-ieum/issues/new/choose)에서 **버그 제보** 또는 **기능 제안** 양식을 골라 주세요.
- 올리기 전에 같은 내용이 있는지 검색해 주세요. 이미 있다면 새 이슈 대신 👍 반응이나 추가 정보를 댓글로 남겨 주세요.
- 사용법 질문은 [Discussions](https://github.com/songchez/garak-ieum/discussions)에 남겨 주세요.
- 보안 문제는 [보안 정책](SECURITY.md)에 따라 비공개로 알려 주세요.

## 개발 환경

빌드에 필요한 도구와 명령은 [README의 소스에서 빌드하기](README.md#소스에서-빌드하기)에 있습니다. 앱은 데스크톱 전용입니다.

```bash
pnpm install --frozen-lockfile
sh scripts/setup-rust.sh   # Windows는 scripts/setup-rust.ps1
pnpm desktop:dev
```

## 코드 기여 순서

1. 작은 수정이 아니라면 먼저 이슈에서 방향을 이야기해 주세요. 이미 진행 중인 작업과 겹치지 않게 하기 위해서입니다.
2. 저장소를 포크하고 `main`에서 브랜치를 만듭니다. 이름은 `fix/…`, `feat/…`, `docs/…`처럼 짓습니다.
3. 바꾼 부분에 맞는 테스트를 추가하거나 고치고, 아래 검사를 통과시킵니다.

   ```bash
   pnpm test
   pnpm build
   ```

4. PR을 열고 양식에 바꾼 내용과 확인한 것을 적어 주세요. 관련 이슈는 `Closes #번호`로 연결합니다.
5. PR마다 자동 검사(GitHub Actions)가 돌아갑니다. 실패하면 로그를 보고 고쳐 주세요.

### 작성 원칙

- **커밋 메시지:** `fix(piano-roll): …`, `feat(timeline): …`처럼 영역을 앞에 붙이고, 무엇을 왜 바꿨는지 적습니다.
- **화면 문구와 문서:** 한국어를 기본으로 하고, 가락이음 자체의 동작을 설명합니다. 다른 제품을 따라 했다거나 참고했다는 표현은 쓰지 않습니다.
- **단축키·화면 문구를 바꾸면** `docs/SHORTCUTS.md`와 앱 도움말도 함께 고칩니다.
- **프로젝트 파일 형식을 바꾸면** 이전 프로젝트를 여는 변환 코드와 테스트를 함께 넣습니다.
- **외부 코드·샘플·이미지**는 라이선스를 확인하고 `THIRD_PARTY_NOTICES.md`에 출처를 적습니다.

## 라이선스

가락이음은 [GPL-3.0-only](LICENSE)입니다. PR을 보내면 기여한 내용이 같은 라이선스로 배포되는 데 동의한 것으로 봅니다.

## 행동 강령

모든 참여자는 [행동 강령](CODE_OF_CONDUCT.md)을 지켜 주세요.
