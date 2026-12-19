# Stage 0: Build or Refresh `REVIEW.md`

저장소의 리뷰 규칙집(`REVIEW.md`)을 만들고, 이후에도 기존 규칙을 잃지 않고 최근 PR 이력만 안전하게 갱신하는 단계다.

## 실행 순서

1. **Python으로 뼈대 + 최근 30일 위험 경로/이력 생성** (`<SKILL_DIR>`은 이 스킬 폴더, `<TARGET_REPO>`는 대상 저장소 루트)
   ```sh
   python3 <SKILL_DIR>/kit/review_gate.py review-md --repo OWNER/REPO --days 30 --out <TARGET_REPO>/REVIEW.md
   ```
   - 기존 `TARGET/REVIEW.md`가 이미 있으면 `## 규칙 / Rules`와 `## 검사 / Checks` 본문은 그대로 보존되고, 아래쪽 `위험 경로`·`있었던 일`만 최신 30일치로 갱신된다.

2. **에이전트가 저장소 코드·CI·테스트를 읽고 2개 보존 구역 채우기**
   - CI 설정(`.github/workflows/`), 빌드/테스트 설정(`build.gradle`, `pom.xml`, `package.json`, `pyproject.toml`), 민감 경로(결제·인증·보안·DB 마이그레이션·배포)를 읽는다.
   - `## 규칙 / Rules`에 아래 형식으로 **실제 근거 파일이나 명령이 있는 규칙만** 적는다 (추상적 일반론 금지):
     ```markdown
     - **R-01** · `경로` · 지켜야 할 불변 조건 · 확인: `실제 검사 명령 또는 파일:줄`
     ```
   - `## 검사 / Checks`에 로컬·CI에서 실제로 실행 가능한 테스트/린트/빌드 명령을 적는다.

3. **완료 보고 기준**
   - 채운 규칙 개수와 각 규칙의 근거 파일·명령 목록을 사용자에게 보여주고, 검토 후 기본 브랜치에 커밋하도록 안내한다.
   - 참고 예시: [examples/REVIEW.example.md](../examples/REVIEW.example.md)
