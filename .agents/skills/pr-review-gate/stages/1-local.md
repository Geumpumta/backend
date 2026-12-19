# Stage 1: Local Pre-PR Branch Review

PR을 올리기 전에 내 PC에서 `REVIEW.md` 규칙 위반과 위험 점수를 먼저 확인해 치명적 버그(🔴)를 사전 차단하는 단계다.

## 실행 순서

1. **diff 및 `REVIEW.md` 읽기**
   - 대상 저장소의 `REVIEW.md`(있다면)와 `git diff BASE...HEAD`를 읽는다.
   - 백엔드 핵심 관점(도메인 경계값, 트랜잭션·락, N+1/인덱스, 멱등성·동시성, 인증·권한, 예외 처리)을 점검한다.

2. **리뷰 JSON 작성 (`review.json`)**
   - [examples/review-input.example.json](../examples/review-input.example.json) 스키마에 맞춰 `intent`, `architecture`, `assessments(intent/architecture/tests)`, `comments`를 작성한다.
   - **규칙 ID 인용**: `REVIEW.md` 규칙을 적용한 지적은 `body` 맨 앞을 `[R-01]`처럼 시작한다.
   - **라인 규칙**: `comments[].line`은 새 파일 기준 **추가된(`+`) 줄 번호**만 사용한다.
   - **심각도 기준**:
     - `blocking` (🔴): 구체적 버그, 보안 취약점, 데이터 손실, 규칙 위반
     - `suggestion` (🟠): 개선 권장, 누락된 경계값 테스트
     - `minor` (⚪): 사소한 표현·가독성

3. **Python 엔진으로 결정론적 채점 및 🟢🟠🔴 표 출력**
   ```sh
   python3 <SKILL_DIR>/kit/review_gate.py local <TARGET_REPO> --base BASE --head HEAD --review-json review.json --markdown
   ```
   - 로컬 테스트를 직접 돌려 통과했다면 `--ci passed` 옵션을 함께 전달할 수 있다.

4. **완료 보고 기준**
   - 스크립트가 출력한 `--markdown` 표 전체와 규칙 ID(`[R-XX]`)가 붙은 인라인 지적을 그대로 보여준다.
   - 전체 판정이 🔴이면 PR을 올리기 전 수정할 우선순위를 제안한다.
