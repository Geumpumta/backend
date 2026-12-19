---
name: pr-walkthrough
description: >-
  Author reviewer-friendly GitHub Pull Request descriptions from local branch diffs
  so first-time reviewers can understand changes quickly. Generates a one-line
  summary, optional flow/sequence diagram, progressive Brief -> Detailed explanation
  (problem, implementation, design trade-offs, reading order), or an interactive HTML
  review board. Use when writing or polishing a PR description before opening/updating
  a PR. Do NOT use for pre-coding RFC/ADR design docs (use design-doc) or automated
  risk scoring and merge gating (use pr-review-gate).
---

# PR Walkthrough (`pr-walkthrough`)

내가 작업한 브랜치의 변경 사항을 **이 PR을 처음 보는 리뷰어도 30초 만에 이해하고 쉽게 검토할 수 있는 PR 본문**으로 정리하는 스킬이다.

> **최우선 목표**: 정해진 칸을 기계적으로 채우는 것이 아니라, **리뷰어가 Diff를 열기 전에 "무슨 문제를, 왜 이렇게 풀었고, 어디를 집중해서 보면 되는지" 한눈에 파악하게 만드는 것**이다.

## Execution Rules (Progressive Disclosure)

1. **최소 파일 로드**: PR 성격에 맞는 `formats/` **1개** + `outputs/` **1개**만 읽는다.
2. **비선택 파일 금지**: `README.md`와 해당하지 않는 `formats/*.md`, `outputs/*.md`는 읽지 않는다.
3. **사실 기반 작성 (No Guessing)**: 반드시 `git diff BASE...HEAD`, 변경 파일 목록, 최근 커밋 로그를 먼저 읽고 작성한다. diff에서 확인되지 않은 테스트 통과 여부나 수치는 지어내지 않고 `[확인 필요]`로 남긴다.
4. **유연한 생략 원칙**: 소규모 변경에 억지로 다이어그램이나 트레이드오프를 끼워 넣지 않는다. 지워도 리뷰어의 이해가 줄지 않는 항목은 과감히 생략한다.
5. **기존 PR 템플릿 존중**: 저장소에 `.github/pull_request_template.md`(또는 `.github/PULL_REQUEST_TEMPLATE.md`)가 있으면 기존 섹션 틀을 깨지 않으면서 본 스킬의 핵심 구조(한 줄 요약 · 다이어그램 · 간단히/자세히 · 리뷰 포인트)를 자연스럽게 통합한다.

---

## Step 1. 변경 컨텍스트 수집

PR 본문을 쓰기 전에 대상 브랜치의 실제 변경을 확인한다:
- `git diff --stat BASE...HEAD` 및 핵심 파일 diff 확인
- `git log --oneline BASE..HEAD`로 작업 의도·흐름 확인
- 저장소 루트/`.github/`에 PR 템플릿 존재 여부 확인

---

## Step 2. PR 성격별 Format 선택 (`formats/` — 1개만 로드)

| PR 성격 | 대표 예시 | 읽을 파일 |
| :--- | :--- | :--- |
| **신규 기능 · 구조 변경 (기본값)** | 새 API/기능 추가, 아키텍처·데이터 흐름 변경, 도메인 로직 확장 | [formats/feature-arch.md](./formats/feature-arch.md) |
| **버그 수정 · 장애 대응** | 회귀 버그 수정, 동시성/경계값 오류 패치, 긴급 핫픽스 | [formats/bugfix-hotfix.md](./formats/bugfix-hotfix.md) |
| **리팩터링 · CI · 설정 · 인프라** | 코드 구조 정리, GitHub Actions/스킬 추가, 빌드·설정·의존성 변경 | [formats/refactor-chore.md](./formats/refactor-chore.md) |

---

## Step 3. Output 선택 (`outputs/` — 1개만 로드)

별도 요청이 없으면 **기본값(`github-pr-md.md`)** 을 사용한다.

| 조건 | 트리거 표현 예시 | 읽을 파일 |
| :--- | :--- | :--- |
| **기본값 (GitHub PR 본문)** | "PR 본문 써줘", "PR 설명 정리해줘", "리뷰하기 쉽게 정리" | [outputs/github-pr-md.md](./outputs/github-pr-md.md) |
| 인터랙티브 HTML 리뷰 보드 | "HTML로 시각화해줘", "인터랙티브 리뷰 보드로 만들어줘" | [outputs/interactive-html.md](./outputs/interactive-html.md) |

---

## Quality Gate (출력 전 자체 점검)

- [ ] 첫 줄(`한 줄 요약`)만 읽어도 이 PR이 무슨 일을 했는지 바로 이해되는가?
- [ ] 흐름이 복잡한 변경에만 가장 적합한 다이어그램을 넣었고, 단순 변경에는 불필요한 칸을 덜어냈는가?
- [ ] `간단히`만 읽고도 큰 그림이 잡히고, `자세히`에서 설계 의도·트레이드오프·집중 리뷰 포인트가 해소되는가?
- [ ] diff에서 확인되지 않은 검증 결과·수치를 추측으로 적지 않았는가?
