# db-tools

[English](README.md) · **한국어**

IntelliJ IDEA의 Database 기능과 화면을 독립 앱으로 옮긴 MySQL / MariaDB 데스크톱 클라이언트입니다. IntelliJ에서 DB를 조회하던 방식은 좋지만 IDE는 더 이상 쓰지 않는 사람을 위해 만들었습니다. 조회가 중심입니다: 탐색, 필터, 검색, 쿼리, 그리고 가끔 필요한 행 수정. macOS, Windows, Linux에서 동작하고 라이트/다크 테마를 지원합니다.

> db-tools는 독립 프로젝트이며 JetBrains와 제휴하거나 후원·보증을 받은 관계가 아닙니다. IntelliJ IDEA는 JetBrains s.r.o.의 상표입니다.

## 기능

**접속**
- **데이터 소스**: 접속 정보 저장, Test Connection, TLS 옵션, 여러 접속 동시 사용
- **비밀번호는 OS 키체인에**: macOS 키체인, Windows 자격 증명 관리자, Linux Secret Service. 설정 파일에는 저장하지 않음
- **읽기 전용 데이터 소스**: 조회가 아닌 문장은 백엔드가 거부하고, 서버 세션도 읽기 전용으로 설정

**찾기**
- **Database 창**: 데이터 소스 → 스키마 → 테이블/뷰 → 컬럼·인덱스·외래 키, 타이핑으로 트리 검색
- **Go to Table**: 이름 일부나 약어(`ordit` → `order_items`)로 테이블·컬럼 이동
- **전체 텍스트 검색**: 값 하나로 스키마의 여러 테이블을 한 번에 검색
- **DDL**: 테이블·뷰의 CREATE 문 보기

**테이블 데이터**
- **페이징과 정렬**: 컬럼 클릭으로 정렬, ⌥+클릭으로 다중 정렬, 필요할 때 정확한 행 수 세기
- **WHERE 필터 바**: SQL 조건을 그대로 입력, 컬럼 자동완성과 이력
- 셀 우클릭 **Filter by This Value / Exclude This Value**, 외래 키를 따라가는 **Go to Referenced Row**
- **결과 그리드**: 가상 스크롤, 범위 선택, 결과 안 찾기, 값 뷰어(JSON 정리, 바이너리 hex)
- **복사와 내보내기**: TSV·CSV·JSON·SQL INSERT로 복사, 조건에 맞는 전체 행을 CSV 파일로 내보내기

**행 편집**
- **그리드에서 바로**: 셀 수정, 행 추가·삭제, NULL 설정. 변경분은 색으로 표시되고 대기 상태로 남음
- **Submit**: 실행될 SQL을 먼저 보여 준 뒤 한 트랜잭션으로 실행. 하나라도 실패하면 전부 반영하지 않음
- 기본 키(또는 NOT NULL 유니크 키)가 있어야 함. 뷰, 읽기 전용 데이터 소스, 콘솔 결과는 편집 불가

**쿼리 콘솔**
- **Monaco 에디터**: 테이블·컬럼 자동완성, 커서 위치 문장 실행 또는 전체 실행
- **결과 탭**, 실행 중지, **Explain Plan**, 실행 이력
- 조회가 아닌 문장은 실행 전에 확인

## 안전장치

- 그리드에서 고친 내용은 **Submit 전에는 DB에 가지 않고**, Submit은 항상 문장을 먼저 보여 줍니다.
- 그리드가 만드는 UPDATE와 DELETE는 항상 키로 한 행만 지정합니다.
- 제출하지 않은 변경이 있는 채로 페이지 이동·정렬·필터·새로고침을 하면 버릴지 먼저 묻습니다.
- 콘솔에서 데이터나 구조를 바꾸는 문장은 확인 창을 거칩니다.
- **Read-only**를 켜면 백엔드가 그런 문장을 보내기 전에 거부하고, 그 데이터 소스의 모든 접속에 `SET SESSION TRANSACTION READ ONLY`를 겁니다.
- 값은 처음부터 끝까지 문자열로 다루므로 `BIGINT UNSIGNED`나 자릿수가 큰 `DECIMAL`이 반올림되지 않습니다.

## 설치

[Releases](https://github.com/nice7677/db-tools/releases)에서 OS에 맞는 설치 파일을 받습니다. 아직 코드 서명이 없어서 첫 실행 때 한 단계가 더 필요합니다.

- **macOS**: "Apple은 악성 코드가 없음을 확인할 수 없습니다"라고 나옵니다. 터미널에서 `xattr -dr com.apple.quarantine /Applications/db-tools.app`을 한 번 실행하거나, 시스템 설정 → 개인정보 보호 및 보안 → **그래도 열기**를 누릅니다.
- **Windows**: SmartScreen 창에서 **추가 정보 → 실행**을 고릅니다.
- **Linux (AppImage)**: `chmod +x db-tools_*.AppImage`

## 테마

기본은 라이트입니다. 툴바의 테마 버튼에서 **Light / Dark / Sync with OS**를 고릅니다. 선택은 기억됩니다.

## 단축키 (IntelliJ 기본값)

| 동작 | macOS | Windows / Linux |
|---|---|---|
| Database 창 열기/닫기 | ⌘1 | Alt+1 |
| New Query Console | ⇧⌘L | Ctrl+Shift+L |
| Go to Table | ⌘O | Ctrl+N |
| Data Sources | ⌘; | Ctrl+Alt+Shift+S |
| 문장 실행 / 전체 실행 | ⌘Enter / ⇧⌘Enter | Ctrl+Enter / Ctrl+Shift+Enter |
| 결과 안 찾기 | ⌘F | Ctrl+F |
| 페이지 새로고침 | ⌘R | F5 |
| 셀 편집 / 편집 취소 | Enter, F2, 더블클릭 / Esc | 같음 |
| 행 추가 / 행 삭제 | ⌘N / ⌘⌫ | Alt+Insert / Ctrl+Y |
| NULL로 설정 / 선택 범위 되돌리기 | ⌥⌘N / ⌥⌘Z | Ctrl+Alt+N / Ctrl+Alt+Z |
| 변경 제출 (SQL 미리보기) | ⌘Enter | Ctrl+Enter |
| 탭 닫기 / 다음 탭 | ⌘W / ⌃Tab | Ctrl+F4 / Ctrl+Tab |

## 동작 방식

[Tauri 2](https://tauri.app)로 만들었습니다. Rust 백엔드는 [`mysql_async`](https://github.com/blackbeam/mysql_async)(순수 Rust, TLS는 rustls)로 서버에 접속하므로 따로 설치할 클라이언트 라이브러리가 없습니다. 백엔드는 접속, 메타데이터 조회, 문장 하나 실행, 취소, 내보내기만 하고, 스크립트 분리와 페이징·검색 쿼리 조립은 UI가 합니다. UI는 React + TypeScript이고, 에디터는 Monaco를 앱에 포함해서 오프라인에서도 동작합니다.

## 요구 사항

- MySQL 또는 MariaDB 서버. MySQL 8.4와 MariaDB 11에서 테스트했고, 더 오래된 버전은 확인하지 않았습니다.
- 개발 시: Rust(stable), Node.js 20+, Docker(테스트 DB용), [Tauri 사전 준비물](https://tauri.app/start/prerequisites/) (Linux는 `libwebkit2gtk-4.1-dev` 등)

## 개발

```bash
npm install
docker compose -f dev/docker-compose.yml up -d     # 테스트 DB: MariaDB 11 (4307), MySQL 8.4 (4308), root / dbtools
npm run tauri dev                                  # 개발 모드로 실행
npm run dev                                        # 브라우저에서 가짜 백엔드로 화면만 보기 (http://localhost:1430)
npm test                                           # 프론트엔드 테스트 (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml    # 백엔드 테스트 (테스트 DB 필요)
npm run tauri build                                # 현재 OS용 설치 파일
```

샘플 데이터는 `dev/seed.sql`에 있습니다(`shop`, `blog` 스키마와 SELECT 권한만 있는 `reader` / `reader` 계정). 빌드 결과는 `src-tauri/target/release/bundle/`에 생깁니다. GitHub에서는 `.github/workflows/build.yml`이 테스트를 돌리고 macOS, Windows, Linux 설치 파일을 만듭니다.

## 라이선스

[MIT](LICENSE). 앱에 포함된 서드파티 구성 요소는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 정리되어 있습니다.
