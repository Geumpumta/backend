# `pr-review-gate`

사람이 모든 PR을 처음부터 끝까지 읽느라 생기는 **코드 리뷰 병목**을 없애기 위해 만든 하이브리드 리뷰·게이트 스킬입니다.
**로컬 사전 리뷰 → GitHub 3단계 자동 리뷰(트리아지 · 심층 리뷰 · 머지 게이트) → 배포 전·후 체크**까지 한 흐름으로 연결합니다.

> *(이 `README.md`는 사람용 가이드입니다. 에이전트 실행 시에는 읽히지 않으므로 컨텍스트 토큰을 소모하지 않습니다.)*

---

## 1. 한눈에 보는 전체 동작 흐름

```text
[최초 1회 세팅]
  Stage 0. REVIEW.md 규칙집 생성   ──▶   Stage 2(설치). GitHub Actions 설치 (setup.py)

[매번 PR을 올리고 배포할 때]
  Stage 1. 로컬 사전 리뷰 (내 PC)
     │   · REVIEW.md + git diff 분석 → 🔴 버그 미리 수정 후 Push & PR 생성
     ▼
  Stage 2. GitHub 3단계 자동 게이트 (Actions)
     │   ├─ 1차 트리아지  : Python이 위험 점수(0~100) 계산 + risk:low/medium/high 라벨 부착
     │   ├─ 2차 심층 리뷰 : (선택) AI 모델이 REVIEW.md 기준으로 의도·아키텍처·테스트·인라인 지적
     │   └─ 3차 머지 게이트: CI 통과 AND 전체 판정 ≠ 🔴 확인
     │        ├── 🟢 / 🟠 + CI 통과 ──▶ ✅ 자동 머지 (사람 개입 생략)
     │        └── 🔴 또는 CI 실패   ──▶ 🛑 머지 차단 → 사람 리뷰어 호출
     ▼
  Stage 3. 배포 게이트 (main → 프로덕션)
         · DB 마이그레이션 호환성 · 환경변수/시크릿 · 즉시 롤백 경로 · 스모크 점검
```

---

## 2. 핵심 원리 ① — Python 스크립트와 AI 에이전트는 무엇을 나눠 하나요?

처음 볼 때 가장 헷갈리기 쉬운 부분입니다. **Python은 `REVIEW.md`를 읽고 점수를 매기지 않습니다.** 두 주체의 역할이 완전히 다릅니다.

| 담당 | 비유 | 실제로 맡는 일 | 이유 |
| :--- | :--- | :--- | :--- |
| **Python 스크립트** (`kit/review_gate.py`, `setup.py`) | **저울과 차단기** | · 파일 이름·변경 줄 수로 **0~100점 위험 점수** 계산<br>· `LOW/MEDIUM/HIGH` 등급 및 최종 `max()` 판정<br>· CI 통과 대기(최대 20분), 라벨 부착, 머지 실행<br>· 배포 리스크 파일 스캔 (`deploy-check`) | AI에게 점수를 맡기면 같은 코드도 매번 점수가 흔들립니다. **안전 기준만큼은 100% 일관된 코드**가 계산합니다. |
| **AI 에이전트 / 모델** (`SKILL.md` / Codex) | **시니어 리뷰어 + 현장 감독** | · 저장소 코드·CI·테스트를 읽고 **`REVIEW.md` 규칙 초안** 작성<br>· `REVIEW.md`와 `git diff`를 읽고 **의도·아키텍처·테스트·줄 단위 버그(`[R-01]`)** 평가<br>· 단계별 스크립트 실행 지휘 및 사용자 승인 확인 | 파일 경로만 봐서는 `<`가 `<=`로 바뀐 논리 버그를 찾을 수 없습니다. **코드 문맥 이해는 AI**가 맡습니다. |

---

## 3. 핵심 원리 ② — 위험 점수(0~100점)는 어떻게 계산되나요?

`kit/review_gate.py`의 `calculate_risk()` 함수는 **① 기본 점수(파일 성격 중 가장 위험한 1개)** 에 **② 추가 점수(해당 항목 누적)** 를 더한 뒤 최대 100점으로 자릅니다.

### ① 기본 점수 (셋 중 가장 높은 1개만 적용)
| 변경된 파일 성격 | 기본 점수 | 판별 기준 (경로·확장자) |
| :--- | :---: | :--- |
| **표시 · 문서 · 테스트만 변경** | **+8점** | 경로에 `docs`, `doc`, `tests`, `test`, `spec`, `snapshots`, `locales`, `i18n` 포함 또는 `.md`, `.css`, `.scss`, `.svg`, `.txt` |
| **일반 동작 코드 · 설정 변경** | **+32점** | 위 범주에 속하지 않는 일반 실행 코드·설정 파일 |
| **민감한 핵심 동작 경로 변경** | **+72점** | 경로에 `payment(s)`, `billing`, `checkout`, `refund(s)`, `settlement`, `auth`, `security`, `permission(s)`, `rbac`, `oauth`, `jwt`, `migration(s)`, `flyway`, `liquibase`, `schema`, `deploy`, `terraform`, `k8s`, `helm`, `secret(s)`, `workflows`가 포함된 실행 코드 |

### ② 추가 점수 (해당되는 항목 모두 합산)
- 총 변경 줄 수(추가 + 삭제) **200줄 초과** → **+12점**
- 변경된 파일 수 **10개 초과** → **+10점**
- 바이너리 파일이거나 **텍스트 diff(patch)가 잘려서 전체를 못 볼 때** → **+24점**

> **계산 예시**
> - CSS 버튼 색상 12줄 수정 → **`8점`**
> - 일반 상품 로직 3개 파일, 250줄 수정 → `32 + 12` = **`44점`**
> - `src/payments/charge.py` **딱 1줄** 수정 → 민감 경로 `payments` 매칭으로 바로 **`72점`**

---

## 4. 핵심 원리 ③ — 3단계 등급과 최종 🟢🟠🔴 판정 원리

검사는 **1차 파일 위험도(3단계)** 와 **2차 5축 종합 신호등(3단계)** 으로 이루어집니다.

### 1차 3단계: Python 위험 점수 → `LOW / MEDIUM / HIGH`
| 점수 구간 | 등급 | 비유 | GitHub 라벨 | 의미 |
| :---: | :---: | :---: | :---: | :--- |
| **0 ~ 24점** | 🟢 **LOW** | **잎** | `risk:low` | 나뭇잎 하나 떨어져도 서비스가 안 죽는 변경 (문서·CSS·테스트) |
| **25 ~ 69점** | 🟠 **MEDIUM** | **중간** | `risk:medium` | 일반 기능·설정 변경 (CI 통과 및 막음 지적 없으면 통과 가능) |
| **70 ~ 100점** | 🔴 **HIGH** | **줄기** | `risk:high` | 줄기가 꺾이면 서비스가 죽는 변경 (결제·인증·DB·배포 등, 사람 필수) |

### 2차 최종 3단계: 5개 항목 중 가장 나쁜 색깔 (`max` 규칙)
아래 **5개 항목**이 각자 🟢 / 🟠 / 🔴 신호를 냅니다.

| 심사 항목 | 담당 | 🟢 GREEN | 🟠 ORANGE | 🔴 RED |
| :--- | :---: | :--- | :--- | :--- |
| **1. 위험 점수** | Python | `LOW` (0~24점) | `MEDIUM` (25~69점) | `HIGH` (70~100점) |
| **2. 의도 (Intent)** | AI | PR 설명과 코드가 일치 | 설명이 모호함 | 설명과 실제 코드가 모순(버그) |
| **3. 아키텍처** | AI | 기존 구조에 부합 | 영향 범위 추가 확인 필요 | 기존 경계·인터페이스 파괴 |
| **4. 테스트** | AI | 관련 테스트 포함 | 커버리지 부족·불명확 | 필수 테스트 삭제·무력화 |
| **5. 인라인 지적** | AI | 지적 없음 또는 `⚪ 사소` | `🟠 고치면 좋음` 존재 | **`🔴 막음(버그·보안·데이터 손실)` 1건 이상** |

- **최종 전체 판정 공식**: `전체 판정 = max(5개 항목)`
  - 4개가 🟢여도 **단 1개라도 🔴가 뜨면 전체 판정은 무조건 🔴**가 됩니다.
- **최종 머지 게이트 통과 조건**:
  - `현재 HEAD 커밋의 CI 통과(passed)` **AND** `전체 판정이 🟢 또는 🟠(🔴 아님)` **AND** `리뷰 정상 완료`
  - 조건을 모두 만족하고 `--auto-merge on`이면 자동 머지, 하나라도 불만족하면 **머지 보류 → 사람 리뷰어 호출**.

---

## 5. 핵심 원리 ④ — `REVIEW.md`는 어떻게 유지·진화하나요?

`REVIEW.md`는 에이전트가 매 PR마다 자동으로 덮어쓰는 재귀 구조가 아니라, **보존 구역(위)과 자동 갱신 구역(아래)을 분리**해 안전하게 관리합니다.

```markdown
# REVIEW.md

## 규칙 / Rules            ◀── [보존 구역] 에이전트·사람이 채움 (재실행해도 유지!)
## 검사 / Checks           ◀── [보존 구역] 실제 테스트·린트 명령 (재실행해도 유지!)
## 위험 경로 / Risky paths  ◀── [자동 갱신] Python이 최근 30일 PR에서 MEDIUM+ 경로 집계
## 있었던 일 / History      ◀── [자동 갱신] Python이 최근 30일 PR 표 자동 갱신
```

1. `review_gate.py review-md`를 처음 실행하면 위 2칸은 안내 주석으로 비워두고 아래 2칸을 최근 30일 PR 이력으로 채웁니다.
2. 에이전트가 저장소의 CI·테스트·민감 코드를 읽고 `## 규칙`(`- **R-01** · 경로 · 지킬 것 · 확인 방법`)과 `## 검사`를 채워 넣으면, 사람이 확인 후 커밋합니다.
3. 나중에 `review_gate.py review-md`를 다시 실행하면 `extract_kept_sections()`가 **위 2칸을 그대로 보존**하고 아래쪽 30일 이력만 새로 갈아 끼웁니다.

---

## 6. 디렉터리 구조와 각 파일의 역할

```text
pr-review-gate/
├── README.md                      # 처음 보는 사람용 동작 원리·설치 가이드 (에이전트 미로드)
├── SKILL.md                       # 에이전트용 얇은 라우터 (~55줄) + 5대 금지 안전장치
├── setup.py                       # 대상 저장소에 안전하게 워크플로/엔진을 설치하는 스크립트
├── stages/                        # [Progressive Disclosure] 요청한 단계 1개만 로드
│   ├── 0-rules.md                 # Stage 0: REVIEW.md 생성 및 규칙 채우기 지침
│   ├── 1-local.md                 # Stage 1: 로컬 diff 분석 → review.json → Python 채점
│   ├── 2-github.md                # Stage 2: GitHub 3단계(트리아지·심층리뷰·머지게이트) 설치·운영
│   └── 3-deploy.md                # Stage 3: 배포 전 DB 호환성·환경변수·롤백·스모크 게이트
├── kit/                           # [결정론 엔진] Python 3.11+ 표준 라이브러리만 사용 (pip 불필요)
│   ├── review_gate.py             # 핵심 CLI (review-md / local / github / deploy-check)
│   └── pr-review-gate.yml         # 보안 강화 GitHub Actions 워크플로 템플릿
├── examples/
│   ├── REVIEW.example.md          # REVIEW.md 작성 예시
│   └── review-input.example.json  # 에이전트가 작성하는 review.json 스키마 예시
└── tests/
    └── test_review_gate.py        # 위험 점수·게이트·REVIEW.md 보존·배포 체크·설치기 단위 테스트
```

---

## 7. 보안 · 안전장치

1. **Fork PR 스크립트 변조 차단**: `pr-review-gate.yml`은 `pull_request_target`을 쓰되 `ref: ${{ github.workflow_sha }}`와 `sparse-checkout: .github/pr-review-gate`로 **신뢰된 기본 브랜치의 스크립트만** 체크아웃해 실행합니다.
2. **방어적 설치기 (`setup.py`)**: 기본이 `--dry-run` 미리보기이며, 심볼릭 링크를 거부하고, 기존 파일 내용이 다르면 덮어쓰지 않고 중단합니다.
3. **전용 시크릿 & 크기 제한**: `PR_REVIEW_OPENAI_API_KEY` 전용 시크릿을 분리해 의도치 않은 외부 전송을 막고, `REVIEW.md` 20KB · 전체 요청 100KB 초과 시 모델 호출을 차단합니다.
4. **에이전트 5대 금지 규칙**: 사용자 확인 없이 `--auto-merge` 설정 금지, API 키 입력/출력 금지, 사전 동의 없이 외부 API 전송 금지, 승인 없이 원격 변경 금지, 위험 점수 추정 금지.

---

## 8. 빠른 시작 & 테스트

### 요구 사항
- **Python 3.11+** (외부 패키지 설치 불필요), **Git**
- GitHub PR 조회·게시 시 로그인된 **GitHub CLI (`gh`)**

### 스킬 설치
```bash
npx skills add Juhye0k/skills_repo --skill pr-review-gate
```

### 주요 CLI 명령어
> 아래 명령은 어느 작업 디렉터리에서 실행해도 동작하도록 **스킬 디렉터리(`<SKILL_DIR>`, 예: `.agents/skills/pr-review-gate`)** 와 **검사 대상 저장소(`<TARGET_REPO>`, 예: `.`)** 를 구분해 지정합니다.

```bash
# Stage 0: REVIEW.md 생성 / 최근 30일 이력 갱신 (기존 규칙 보존 · 원자적 교체)
python3 <SKILL_DIR>/kit/review_gate.py review-md --repo OWNER/REPO --days 30 --out <TARGET_REPO>/REVIEW.md

# Stage 1: 로컬 브랜치 위험 점수 + 에이전트 리뷰 JSON 결합해 🟢🟠🔴 표 출력
python3 <SKILL_DIR>/kit/review_gate.py local <TARGET_REPO> --base main --head HEAD --review-json review.json --markdown

# Stage 2: 대상 저장소에 GitHub Actions 설치 (미리보기 → 적용, 이후 기본 브랜치에 반영 필요)
python3 <SKILL_DIR>/setup.py <TARGET_REPO> --dry-run
python3 <SKILL_DIR>/setup.py <TARGET_REPO> --apply --auto-merge off   # 또는 on

# Stage 3: 프로덕션 배포 전 DB/설정/핵심 도메인 리스크 스캔
python3 <SKILL_DIR>/kit/review_gate.py deploy-check <TARGET_REPO> --base v1.0.0 --head main --markdown
```

> **자동 머지와 배포 워크플로 참고**: `--auto-merge on`은 워크플로의 `GITHUB_TOKEN`으로 머지합니다. GitHub 정책상 `GITHUB_TOKEN`이 만든 `push` 이벤트는 후속 `push` 기반 배포(CD) 워크플로를 자동 시작하지 않으므로, 자동 배포 체인이 필요한 저장소에서는 `--auto-merge off`로 수동 머지하거나 별도 GitHub App/PAT 토큰을 사용하세요.

### 단위 테스트 실행
```bash
python3 -m unittest discover -s <SKILL_DIR>/tests -v
```

### 에이전트 사용 예시 프롬프트
```text
# 1. 규칙집 만들기
이 저장소에 pr-review-gate로 REVIEW.md 만들고 핵심 규칙 채워줘.

# 2. PR 올리기 전 로컬 사전 리뷰
현재 브랜치를 main 기준으로 pr-review-gate 로컬 리뷰해줘.

# 3. GitHub 3단계 리뷰 자동화 설치
이 저장소에 pr-review-gate GitHub Actions 설치해줘.

# 4. 프로덕션 배포 전 게이트 점검
v1.2.0부터 main까지 변경 사항으로 pr-review-gate 배포 게이트 체크해줘.
```
