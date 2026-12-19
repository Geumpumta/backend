# `pr-walkthrough`

내가 작업한 브랜치의 `git diff`를 분석해, **이 PR을 처음 보는 사람도 30초 만에 맥락을 잡고 쉽게 리뷰할 수 있는 PR 본문**을 작성해 주는 에이전트 스킬입니다.

> *(이 `README.md`는 사람용 가이드입니다. 에이전트 실행 시에는 읽히지 않으므로 토큰을 소모하지 않습니다.)*

## `pr-review-gate`와 무엇이 다른가요?

두 스킬은 **PR 리뷰 병목을 앞뒤에서 함께 해결하는 짝꿍**입니다.

```text
1. [작성자] pr-walkthrough   ──▶  사람이 읽기 쉬운 PR 본문 작성 (한 줄 요약 · 다이어그램 · 간단히→자세히)
2. [자동화] pr-review-gate   ──▶  위험 점수(0~100) · risk 라벨 · 🟢🟠🔴 3단계 게이트로 고위험 PR 선별
3. [리뷰어] 사람 최종 검토    ──▶  고위험 PR을 열었을 때 pr-walkthrough 본문 덕분에 빠르게 맥락 파악!
```

## 핵심 설계 원칙

1. **유연한 생략 (이해가 최우선)**: 모든 PR에 억지로 다이어그램과 트레이드오프를 채우지 않습니다. 단순 수정은 짧게 끝내고, 흐름·설계가 복잡한 PR에만 가장 적합한 다이어그램과 상세 설명을 넣습니다.
2. **단계적 읽기 (`간단히` → `자세히`)**:
   - **한 줄 요약**: 스크롤 없이 5초 만에 핵심 파악
   - **간단히**: 해결하려는 문제, 어떻게 구현했는지, 전체 구조(필요 시 Mermaid)
   - **자세히**: 상세 설계, 트레이드오프·대안 비교, 영향 범위·엣지 케이스, 파일별 읽기 순서(큰 PR은 `<details>`로 접기 지원)
3. **사실 기반 작성**: 실제 `git diff`와 커밋 로그를 먼저 읽고 작성하며, 확인되지 않은 테스트 결과나 수치를 지어내지 않습니다.
4. **기존 PR 템플릿 존중**: 저장소에 `.github/pull_request_template.md`가 있으면 기존 틀을 깨지 않고 자연스럽게 녹여냅니다.

## 디렉터리 구조 (토큰 최적화)

```text
pr-walkthrough/
├── README.md                      # 사람용 가이드 (에이전트 미로드)
├── SKILL.md                       # 에이전트용 얇은 라우터 (~60줄)
├── formats/                       # [PR 성격 축] 요청당 1개만 로드
│   ├── feature-arch.md            # [기본값] 신규 기능 · 아키텍처·흐름 변경 PR
│   ├── bugfix-hotfix.md           # 버그 수정 · 장애 대응 (원인 → 수정 → 회귀 범위)
│   └── refactor-chore.md          # 리팩터링 · CI/Actions · 설정 · 인프라 변경 PR
└── outputs/                       # [결과 모양 축] 기본 1개, 요청 시 분기
    ├── github-pr-md.md            # [기본값] GitHub PR 본문용 마크다운 (접기·Mermaid 지원)
    └── interactive-html.md        # [요청 시] 대형 PR 공유용 단일 파일 인터랙티브 HTML 보드
```

## 조합 매트릭스 (`formats/` × `outputs/`)

| PR 성격 (`formats/`) | 기본 (`github-pr-md`) | 시각화 (`interactive-html`) |
| :--- | :--- | :--- |
| `feature-arch.md` | 한 줄 요약 + 흐름도 + 간단히/자세히 PR 본문 | 깊이 토글 + 아키텍처 흐름 + 파일 읽기 순서 보드 |
| `bugfix-hotfix.md` | 증상·근본원인·수정·회귀범위 PR 본문 | 버그 발생→수정 흐름 + 엣지 케이스 체크 보드 |
| `refactor-chore.md` | 동작변화 유무·Before/After·팀원 사용법 PR 본문 | 구조 비교 + 핵심 검토 파일 가이드 보드 |

## 사용 예시 프롬프트

```text
# 1. 기본 PR 본문 작성 (현재 브랜치 diff 기반)
dev 기준으로 현재 브랜치 PR 본문을 pr-walkthrough로 작성해줘.

# 2. CI/인프라·리팩터링 PR 설명 정리
이번 브랜치는 pr-review-gate 스킬이랑 Actions 워크플로 추가한 작업이야. 처음 보는 팀원도 쉽게 이해하게 PR 본문 써줘.

# 3. 버그 수정 PR 설명 작성
main 대비 이번 핫픽스 브랜치의 원인·수정·회귀 포인트를 pr-walkthrough로 정리해줘.

# 4. 대형 PR 인터랙티브 HTML 리뷰 보드 생성
변경 파일이 많아서 팀원들이 보기 쉽게 pr-walkthrough 인터랙티브 HTML 보드로 만들어줘.
```

## 설치 방법

```bash
npx skills add Juhye0k/skills_repo --skill pr-walkthrough
```
