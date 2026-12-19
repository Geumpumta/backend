# Stage 2: GitHub 3-Stage PR Gate Setup & Operation

GitHub Actions에서 PR마다 **1차 트리아지(위험도·라벨) → 2차 심층 리뷰(선택 모델) → 3차 머지 게이트(CI + 🟢🟠🔴)** 가 자동으로 돌도록 설치·운영하는 단계다.

## 설치 순서

1. **자동 머지 정책 먼저 확인 (필수)**
   - 설치 전에 반드시 사용자에게 묻는다:
     > "CI가 통과하고 전체 판정이 🔴가 아니면 GitHub Actions가 바로 머지할까요? (`on` / `off`)"

2. **미리보기(`--dry-run`) 후 설치(`--apply`)**
   ```sh
   python3 setup.py TARGET_REPO --dry-run
   python3 setup.py TARGET_REPO --apply --auto-merge on   # 또는 off
   ```
   - 설치 파일 2개: `.github/pr-review-gate/review_gate.py`, `.github/workflows/pr-review-gate.yml`
   - 출력된 `WRITE` / `KEEP` 결과와 `Auto-merge:` 값을 사용자에게 확인시켜 준다.

3. **선택적 AI 모델 리뷰 설정 안내 (외부 전송 동의 후)**
   - PR 제목·본문·diff와 `REVIEW.md`가 OpenAI API로 전송되는 것에 사용자가 동의한 경우에만 안내한다:
     - 시크릿 등록 (사용자가 직접 실행): `gh secret set PR_REVIEW_OPENAI_API_KEY -R OWNER/REPO`
     - 등록 확인: `gh secret list -R OWNER/REPO`
     - 선택 변수: `PR_REVIEW_MODEL` (기본 `gpt-5.3-codex`), `PR_REVIEW_LANGUAGE` (기본 `Korean`)
   - 키를 등록하지 않아도 **1차 위험 점수·라벨 + CI 상태 표**는 정상 동작한다.

4. **수동 게이트 실행 (자동 머지 `off` 상태에서 단일 PR 머지 시)**
   ```sh
   python3 kit/review_gate.py github OWNER/REPO PR_NUMBER --head HEAD_SHA --post --merge-if-ready --wait-ci 20
   ```
