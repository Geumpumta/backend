---
name: pr-review-gate
description: >-
  Deterministic risk-scored PR review and deployment gate skill. Use when building
  or refreshing a repository's REVIEW.md rulebook, running a local pre-PR branch
  review with risk scores and 🟢🟠🔴 signals, installing the 3-stage GitHub Actions
  PR review gate (triage -> deep review -> optional auto-merge), or running a
  pre-deploy compatibility and rollback gate check.
  Do NOT use for general CS concept studying, design doc authoring, or casual
  one-off code explanations.
---

# PR Review Gate (`pr-review-gate`)

사람 리뷰 병목을 줄이기 위해 **결정론 계산(Python)** 과 **맥락 판단(에이전트/LLM)** 을 분리해 `규칙화(REVIEW.md) → 로컬 리뷰 → GitHub 3단계 게이트 → 배포 게이트`를 운영하는 스킬이다.

## Execution Rules (Progressive Disclosure)

1. **필요한 단계 파일만 로드**: 사용자가 요청한 단계에 해당하는 `stages/*.md`만 읽는다. 여러 단계를 연속 실행할 때만 해당 순서대로 읽는다.
2. **비선택 파일 금지**: `README.md`와 요청되지 않은 `stages/*.md`는 읽지 않는다.
3. **점수·CI 추정 금지**: 0~100점 위험 점수, 3단계 등급(`LOW/MEDIUM/HIGH`), 최종 `max()` 판정은 **반드시 `kit/review_gate.py` 스크립트가 계산한 결과**만 사용한다.

---

## Stage Routing (`stages/` — 요청 단계만 로드)

| 단계 | 언제 실행하나 | 읽을 파일 |
| :--- | :--- | :--- |
| **Stage 0. 규칙화** | 저장소 `REVIEW.md` 최초 생성 또는 최근 30일 이력 갱신 | [stages/0-rules.md](./stages/0-rules.md) |
| **Stage 1. 로컬 리뷰** | PR 올리기 전 로컬 브랜치 diff 검토 + 위험 점수 · 🟢🟠🔴 표 출력 | [stages/1-local.md](./stages/1-local.md) |
| **Stage 2. GitHub 3단계** | GitHub Actions 설치(트리아지 → AI 리뷰 → 머지 게이트) 또는 PR 게이트 실행 | [stages/2-github.md](./stages/2-github.md) |
| **Stage 3. 배포 게이트** | 머지 후 프로덕션 배포 전 DB 호환성 · 환경변수 · 롤백 · 스모크 점검 | [stages/3-deploy.md](./stages/3-deploy.md) |

> 전체 초기 세팅 요청 시 순서: **Stage 0 → Stage 1 → Stage 2** (배포 직전에는 **Stage 3** 실행).

---

## Non-Negotiable Guardrails (하지 말 것)

- **자동 머지 임의 설정 금지**: `--auto-merge on|off`는 반드시 사용자에게 먼저 물어보고 승인을 받은 뒤 적용한다.
- **API 키 취급 금지**: `PR_REVIEW_OPENAI_API_KEY` 값을 채팅으로 묻거나, 입력받거나, 출력하지 않는다. 사용자가 직접 `gh secret set`으로 등록하게 안내한다.
- **외부 전송 사전 동의**: PR 제목·본문·diff와 `REVIEW.md`가 외부 모델 API로 전송되기 전에 반드시 사용자의 승인을 확인한다.
- **무단 원격 변경 금지**: 사용자 승인 없이 원격 PR에 라벨·코멘트를 게시하거나 머지하지 않는다.
- **점수·CI 추정 금지**: 위험 점수와 CI 통과 여부는 추정하지 않고 `kit/review_gate.py` 실행 결과로만 근거를 제시한다.
