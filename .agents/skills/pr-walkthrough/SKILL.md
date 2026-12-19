---
name: pr-walkthrough
description: >-
  Author reviewer-friendly GitHub Pull Request descriptions from local branch diffs
  so first-time reviewers understand not just what changed, but why. Generates a
  one-line summary, problem -> alternatives/trade-offs -> solution narrative,
  appropriate Mermaid flow diagrams, progressive Brief -> Detailed explanation,
  code reading order, or an interactive HTML review board. Use when writing or
  polishing a PR description before opening/updating a PR. Do NOT use for pre-coding
  RFC/ADR design docs (use design-doc) or automated risk scoring and merge gating
  (use pr-review-gate).
---

# PR Walkthrough (`pr-walkthrough`)

내가 작업한 브랜치의 변경 사항을 **이 PR을 처음 보는 리뷰어도 별도 구두 설명 없이 "왜 이렇게 설계했고, 어떤 대안과 트레이드오프를 거쳤는지" 단번에 이해하고 리뷰할 수 있는 PR 본문**으로 정리하는 스킬이다.

> **핵심 서사 축**: `문제(Before) → 대안 비교 · 트레이드오프(Why this) → 전체 흐름 · 구현(How) → 검증 · 운영(Proof)`

## Execution Rules (Progressive Disclosure)

1. **최소 파일 로드**: PR 성격에 맞는 `formats/` **1개** + `outputs/` **1개**만 읽는다.
2. **비선택 파일 금지**: `README.md`와 해당하지 않는 `formats/*.md`, `outputs/*.md`는 읽지 않는다.
3. **사실 기반 작성 (No Guessing)**: 반드시 `git diff BASE...HEAD`, 변경 파일 목록, 최근 커밋 로그(필요 시 관련 설계 문서)를 먼저 읽고 작성한다. 확인되지 않은 수치·테스트 결과는 지어내지 않고 `[확인 필요]`로 남긴다.
4. **불친절한 과도 압축 금지 (Zero-Context Readability)**:
   - 변경 내용을 암호 같은 1줄 요약으로 뭉개지 않는다.
   - PR 내부 개념·고유 용어·수치(예: `보조 테이블 5개`, `읽기 승인`, `500ms`, `Outbox 순번`)를 언급할 때는 **그것이 무엇이고 왜 필요한지**를 처음 보는 리뷰어 기준으로 반드시 풀어쓴다.
5. **PR 규모별 적응 규칙**:
   - **소규모 PR** (단일 파일·단순 오타/문구/간단한 수정): 다이어그램·대안 비교를 생략하고 `한 줄 요약 → 문제/수정 → 검증`으로 간결하게 작성한다.
   - **중·대규모 기능 · 아키텍처 · 동시성/DB/캐시/장애 대응 PR**: **문제(Before) · Mermaid 흐름도 · 대안 비교 & 트레이드오프 · 컴포넌트별 읽기 순서 · 운영/롤백 조건**을 절대 생략하지 않는다.
6. **기존 PR 템플릿 존중**: 저장소에 `.github/pull_request_template.md`가 있으면 기존 섹션 틀을 유지하면서 본 스킬의 `한 줄 요약 · 간단히/자세히 · 대안/트레이드오프` 구조를 자연스럽게 통합한다.

---

## Step 1. 변경 컨텍스트 수집

PR 본문을 쓰기 전에 대상 브랜치의 실제 변경을 충분히 읽는다:
- `git diff --stat BASE...HEAD` 및 핵심 클래스·설정·테스트 diff 확인
- `git log --oneline BASE..HEAD`로 설계 의도와 단계 확인
- 저장소 루트/`.github/`에 PR 템플릿 존재 여부 확인

---

## Step 2. PR 성격별 Format 선택 (`formats/` — 1개만 로드)

| PR 성격 | 대표 예시 | 읽을 파일 |
| :--- | :--- | :--- |
| **신규 기능 · 아키텍처 전환 (기본값)** | 새 기능, DB/캐시/비동기 구조 전환, 동시성·트랜잭션·장애 대응 설계 | [formats/feature-arch.md](./formats/feature-arch.md) |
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

- [ ] 이 PR을 처음 보는 리뷰어가 "왜 기존 방식이 문제였고, 왜 다른 대안 대신 이 구조를 골랐는지" 설명 없이 이해할 수 있는가?
- [ ] 중·대규모/아키텍처 PR에 **Mermaid 흐름도**와 **대안 비교 · 트레이드오프(얻은 것 + 감수한 것 + 보완책)** 가 빠짐없이 들어갔는가?
- [ ] `보조 테이블 N개`, 임계치 숫자, 내부 개념 등 암호 같은 표현을 모두 풀어서 설명했는가?
- [ ] diff에서 확인되지 않은 검증 결과·성능 수치를 추측으로 적지 않았는가?
