# Stage 3: Pre-Deploy & Post-Deploy Gate

`main` 브랜치에 머지된 변경을 실제 프로덕션에 배포하기 직전, **무중단 호환성·롤백 가능성·배포 후 스모크**를 검증하는 단계다.

## 실행 순서

1. **Python으로 배포 리스크 자동 스캔**
   ```sh
   python3 <SKILL_DIR>/kit/review_gate.py deploy-check <TARGET_REPO> --base LAST_RELEASE_TAG --head main --markdown
   ```
   - 스크립트가 릴리스 diff에서 아래 3가지 배포 고위험 영역을 결정론적으로 탐지한다:
     - 🔴 **DB 스키마 · 마이그레이션** (`migrations/`, `flyway`, `liquibase`, `schema`, `.sql`)
     - 🟠 **설정 · 환경변수 · 인프라** (`.env*`, `application*.yml`, `config`, `docker`, `k8s`, `helm`, `terraform`, `workflows`)
     - 🔴 **핵심 도메인** (`payment`, `billing`, `checkout`, `auth`, `security`, `permission`, `oauth`, `jwt`)

2. **에이전트가 변경 코드를 읽고 배포 안전성 4축 검증**
   - **DB 호환성 (Expand-Contract)**: 신규 컬럼 `NOT NULL` 강제, 컬럼 삭제/이름 변경, 테이블 락이 구 버전 앱 인스턴스를 깨뜨리지 않는가?
   - **설정 · 시크릿 동기화**: 신규 환경변수·Feature Flag가 배포 전 운영 환경에 먼저 등록되어 있고, 미설정 시 안전하게 실패/기본값 동작하는가?
   - **즉시 롤백 경로**: 장애 발생 시 이전 이미지 롤백 또는 Feature Flag Off만으로 복구 가능한가? (이미 쓰인 데이터 처리 방법 포함)
   - **배포 후 스모크 & 관측**: 배포 직후 확인할 핵심 API, 5xx 에러율, p95 지연, DB 커넥션/락 지표를 3줄로 정리한다.

3. **완료 보고 기준**
   - `deploy-check --markdown` 결과와 위 4축 검증 결과(🟢 배포 가능 / 🟠 주의 배포 / 🔴 배포 전 조치 필요)를 함께 보고한다.
