# REVIEW.md

이 저장소의 PR 리뷰 규칙집입니다. 로컬 에이전트와 GitHub 리뷰 모델이 이 파일을 읽고, 규칙 위반 지적 시 `[R-01]` 형태로 근거를 인용합니다.

## 규칙 / Rules

- **R-01** · `src/payments/charge.py` · 최소 결제 금액과 같은 주문(`MINIMUM_CENTS`)은 승인한다. 비교식 변경 시 기준 -1, 같음, +1 세 경계값을 함께 검증한다. · 확인: `pytest tests/test_charge.py`
- **R-02** · `src/auth/` · 인증/인가 우회 경로를 추가하지 않으며, 권한 체크 누락 시 기본 거절(Deny-by-default)을 유지한다. · 확인: `pytest tests/test_auth.py`
- **R-03** · `db/migrations/` · 구 버전 앱과 공존 불가능한 destructive 변경(`DROP COLUMN`, 기본값 없는 `NOT NULL`)은 한 번의 배포에 묶지 않는다. · 확인: Expand-Contract 2단계 분리

## 검사 / Checks

- 단위 테스트: `pytest -q`
- 정적 검사: `ruff check .`

## 위험 경로 / Risky paths

- `src/payments/charge.py` · 🔴 72 · #12
- `db/migrations/004_add_coupon_idx.sql` · 🔴 72 · #15

## 있었던 일 / History

| PR | 상태 / State | 위험 / Risk | 바뀐 곳 / Files | 요약 / Summary |
| :--- | :---: | :---: | :--- | :--- |
| #15 쿠폰 조회 복합 인덱스 추가 | closed | 🔴 72 | db/migrations/004_add_coupon_idx.sql | 온라인 DDL 적용 확인 |
| #12 최소 결제 금액 기준 변경 | closed | 🔴 72 | src/payments/charge.py | 99·100·101 경계값 테스트 추가 |

## 근거 / Source

PR 2건 · 예시 스냅숏
