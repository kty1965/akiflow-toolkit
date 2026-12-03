---
title: "ADR-0022: HTTP MCP 서버 신원 확인 — headersHelper 챌린지와 파생 Bearer"
createdAt: 2026-12-03T16:46:42+09:00
updatedAt: 2026-12-03T16:46:42+09:00
version: "1.0.0"
type: artifact
status: accepted
date: 2026-12-03
decision-makers:
  - Huy
consulted:
  - Claude Code (Opus 5.5)
informed:
  - 팀 전체
tags:
  - adr
  - security
  - mcp
  - http
  - claude-code
  - headers-helper
---

# ADR-0022: HTTP MCP 서버 신원 확인 — headersHelper 챌린지와 파생 Bearer

## Context and Problem Statement

`af --mcp --http` 는 모든 MCP 클라이언트가 함께 쓰는 Streamable HTTP 서버를 고정된 loopback 주소
`127.0.0.1:7823`(`AF_MCP_HTTP_PORT` 로 변경)에서 띄운다. 보통 `af service install` 이 launchd/systemd 로
로그인 때 실행한다. 요청은 `Authorization: Bearer <token>` 으로 인증하고, 토큰은
`<AF_CONFIG_DIR>/mcp-http-token`(0600)에 있다.

지금까지 `af setup claude-code --http` 는 이 **장기 토큰을 `~/.claude.json` 의 고정 `headers` 에 그대로** 넣었다.
여러 사용자 계정이 함께 쓰는 머신에서는 다른 계정이 우리 서비스보다 먼저 7823 을 잡을 수 있고(서비스 재시작,
로그인 직후 등), 그러면 Claude Code 는 그 프로세스에 장기 토큰을 보낸다. 클라이언트는 상대가 진짜 서버인지
확인할 방법이 없었다. 그래서 README 는 "공유 머신에서는 stdio 를 쓰라"고만 안내했다.

Claude Code 는 http 서버 항목에 [`headersHelper`](https://code.claude.com/docs/en/mcp) 를 지원한다
(2026-12-03 공식 문서 기준).

- 셸 명령을 실행해 stdout 의 JSON 객체(문자열 헤더)를 요청 헤더로 쓴다. 10초가 지나면 포기한다.
- 연결할 때마다(세션 시작, 재연결) 새로 실행하고 결과를 캐시하지 않는다.
- tool 호출이 401/403 을 받으면 helper 를 다시 실행해 재연결하고 한 번 재시도한다.
- helper 가 `Authorization` 의 유일한 출처이면 첫 연결의 인증 오류도 재시도한다.
- `CLAUDE_CODE_MCP_SERVER_NAME`, `CLAUDE_CODE_MCP_SERVER_URL` 환경변수를 넘긴다.
- 같은 이름의 고정 `headers` 보다 우선한다.
- user scope 서버의 helper 는 Claude Code 설정 디렉터리(`~/.claude`)에서 실행된다.

Cursor 와 Claude Desktop 은 이런 동적 헤더가 없어 고정 헤더만 쓸 수 있다.

## Decision Drivers

- **장기 토큰을 확인되지 않은 상대에게 보내지 않는다**: 포트를 먼저 잡은 프로세스가 재사용 가능한 자격 증명을 얻지 못해야 한다
- **기존 클라이언트 호환**: 고정 헤더만 쓰는 클라이언트(Cursor, Claude Desktop)는 계속 동작해야 한다
- **운영 부담 없음**: 토큰을 바꿔도 Claude Code 를 다시 설정할 필요가 없어야 한다
- **PR #121 회귀 금지**: helper 가 실행 위치의 `bunfig.toml`/`.env` 를 읽으면 안 된다
- **의존성 추가 없음**: `node:crypto`, `node:http` 만으로 구현
- **지연 최소화**: 연결당 helper 1회, 평소 요청에는 추가 왕복 없음

## Considered Options

1. **A. 현상 유지 + 문서 안내** — 공유 머신에서는 stdio 를 쓰라고만 안내
2. **B. Unix domain socket + 파일 권한** — 소켓 파일 권한으로 다른 계정 차단
3. **C. 무작위 포트 + 포트 파일** — 설치마다 포트를 바꾸고 파일로 공유
4. **D. headersHelper 챌린지–응답 + 단기 파생 Bearer** — 서버가 토큰 보유를 먼저 증명, 클라이언트는 파생 자격 증명만 전송
5. **E. 자체 서명 TLS + 인증서 고정**
6. **F. 서버 측 peer UID 확인** (`SO_PEERCRED`/`LOCAL_PEERCRED`)

## Decision Outcome

**선택: D. headersHelper 챌린지–응답 + 단기 파생 Bearer**

### 프로토콜

```mermaid
sequenceDiagram
  participant CC as Claude Code
  participant H as "af mcp auth-header"
  participant S as "127.0.0.1:7823"
  CC->>H: 연결 시 실행 (CLAUDE_CODE_MCP_SERVER_URL)
  H->>H: 호스트가 정확히 127.0.0.1 인지 확인
  H->>S: POST /mcp-auth/challenge {nonce}
  S-->>H: {proof = HMAC(token, server-proof 라벨 + nonce)}
  H->>H: proof 를 상수 시간 비교로 검증
  H-->>CC: {"Authorization": "Bearer v1.exp.mac"}
  CC->>S: POST /mcp (파생 Bearer)
  S-->>CC: 만료됐으면 401, Claude Code 가 helper 재실행
```

1. **챌린지 엔드포인트** `POST /mcp-auth/challenge` (인증 없음)
   - 요청 본문 `{ "nonce": "<32바이트 난수, base64url 43자>" }`. 길이·문자 집합을 엄격히 검사하고, 여분 비트가 0인
     정규 인코딩만 받는다. 본문은 1 KiB 까지.
   - 응답 `{ "proof": base64url(HMAC-SHA256(token, "af-mcp-server-proof:" + nonce)) }`, `Cache-Control: no-store`.
2. **`af mcp auth-header`** (Claude Code 의 headersHelper)
   - `<AF_CONFIG_DIR>/mcp-http-token` 을 읽기만 한다. 없으면 실패한다(새로 만들지 않음).
   - URL 은 `CLAUDE_CODE_MCP_SERVER_URL`, 없으면 설정된 포트의 기본 URL.
   - `http:` 이고 호스트가 **정확히 `127.0.0.1`** 이 아니면 거부한다. `localhost` 도 거부한다: `[::1]` 에서 기다리는
     다른 계정의 프로세스가 챌린지를 진짜 서버(127.0.0.1)로 중계하면 증명을 통과할 수 있기 때문이다.
   - 챌린지는 `node:http` 로 보낸다. Bun 의 `fetch` 는 `HTTP_PROXY` 가 있으면 127.0.0.1 요청도 프록시로 보내고
     리다이렉트를 따라가는데(Bun 1.4.5 에서 확인), 이 요청은 그 포트에 직접 닿아야 하고 리다이렉트로 다른 서버에
     넘어가면 안 된다. 제한 시간 3초.
   - proof 를 `timingSafeEqual` 로 검증한 뒤에만 stdout 에 JSON 한 줄을 쓴다:
     `{"Authorization":"Bearer v1.<expiryEpochSec>.<base64url(HMAC-SHA256(token, "af-mcp-client-auth:" + expiry))>"}`
   - 어떤 실패든 종료 코드 1, stdout 은 비우고 진단은 stderr 로만 낸다.
3. **서버 인증**
   - `v1.` 파생 Bearer: 형식 `^v1\.[1-9][0-9]{0,11}\.[A-Za-z0-9_-]{43}$`, `now < expiry ≤ now + TTL + 60초`,
     받은 expiry 문자열 그대로 MAC 을 다시 계산해 상수 시간 비교.
   - 고정 토큰도 계속 받는다(Cursor, Claude Desktop). base64url 에는 `.` 이 없어 두 형식이 섞이지 않는다.
   - 만료·위조 모두 `401` + `WWW-Authenticate: Bearer`. 401 이어야 Claude Code 가 helper 를 다시 실행한다.
4. **설정** — `af setup claude-code --http` 는 `{ type: "http", url, headersHelper }` 를 쓰고 토큰이 든
   `headers` 는 남기지 않는다. 명령은 `af service` 와 같은 방식(`resolveAfProgram`)으로 만든다.
   - 스크립트 설치: `'/usr/bin/env' 'AF_CONFIG_DIR=<dir>' '<bun>' '--no-env-file' '--config=/dev/null' '<af 스크립트>' 'mcp' 'auth-header'`
   - 컴파일 바이너리: `'/usr/bin/env' 'AF_CONFIG_DIR=<dir>' '<바이너리>' 'mcp' 'auth-header'`
   - 모든 인자를 작은따옴표로 감싼다. `AF_CONFIG_DIR` 을 고정해 helper 가 서버와 같은 토큰 파일을 읽게 한다.
     `env` 를 쓰면 `VAR=value cmd` 문법이 없는 셸에서도 동작한다.
   - 이전 고정 헤더 항목을 바꿀 때는 `af service rotate-token` 을 권한다. 확인 프롬프트는 `headers`·`env` 값과
     기존 `headersHelper` 명령을 가린다.
5. **`af service rotate-token`** — 0600 임시 파일에 새 토큰을 쓰고 rename 으로 교체한 뒤, 설치된 서비스를 재시작한다.
   Claude Code 는 다음 401 에서 새 Bearer 를 받는다. 고정 헤더 클라이언트는 새 토큰으로 직접 바꿔야 한다고 한 줄로 안내한다.
6. **바인드** — `Bun.serve` 를 `reusePort: false` 로 띄운다. 이미 잡힌 포트에 두 번째로 바인드하면 `EADDRINUSE` 로
   실패하는지 테스트로 고정한다.

### 왜 두 HMAC 라벨이 달라야 하는가 (도메인 분리)

챌린지 엔드포인트는 누구에게나 `HMAC(token, 라벨 + 입력)` 을 계산해 주는 오라클이다. 라벨이 같다면 expiry 모양의
값을 nonce 로 보내 얻은 proof 가 그대로 유효한 Bearer MAC 이 된다. nonce 형식 검사가 지금은 이를 막지만, 형식 검사가
느슨해져도 안전하도록 `af-mcp-server-proof:` 와 `af-mcp-client-auth:` 를 분리한다. 서로의 접두사도 아니다.
"서버 proof 는 절대 Bearer 로 통과하지 않는다"는 테스트가 이를 고정한다.

### TTL: 10분

- helper 는 연결마다, 그리고 401/403 뒤에 다시 실행되므로 만료돼도 사용자는 알아채지 못한다. 대가는 만료 뒤 첫 tool
  호출에서 401 한 번 + helper 실행(bun 시작과 챌린지 왕복, 수백 ms) 정도다.
- 짧을수록 이미 발급된 Bearer 가 새어 나갔을 때 재사용될 수 있는 시간이 줄어든다. 특히 서버가 재시작되는 틈에
  다른 프로세스가 포트를 잡으면, Claude Code 는 helper 를 다시 돌리지 않고 기존 Bearer 를 그 프로세스에 보낼 수 있다.
- 1분처럼 더 짧으면 대화 중 거의 모든 tool 호출이 401→재실행을 거친다. 몇 시간처럼 길면 위 노출 창이 커진다.
  10분은 활동 중 재발급을 10분에 한 번 이하로 묶으면서 노출 창을 작게 유지하는 절충이다.
- 서버와 helper 는 같은 시계를 쓰므로 미래 방향 허용 오차는 60초면 충분하다.

### Consequences

**Good:**

- Claude Code 설정에서 장기 토큰이 사라진다. 포트를 먼저 잡은 프로세스는 증명을 못 하므로 helper 가 아무것도
  출력하지 않고, Claude Code 는 연결 실패로 끝난다.
- 토큰을 교체해도 Claude Code 는 다시 설정할 필요가 없다(`af service rotate-token`).
- helper 가 `Authorization` 의 유일한 출처라 Claude Code 가 인증 오류를 재시도한다(서버가 늦게 뜬 경우 등).
- 추가 의존성 없음. 평소 MCP 요청 경로는 HMAC 한 번만 늘어난다.

**Bad:**

- **고정 헤더 클라이언트는 여전히 노출된다.** 서버는 Cursor·Claude Desktop 을 위해 고정 토큰을 계속 받으므로,
  공유 머신에서는 그런 클라이언트에 stdio 를 써야 한다.
- 이미 발급된 파생 Bearer 는 서버 재시작 틈에 포트를 가로챈 프로세스에 전달될 수 있다. 피해는 TTL(10분) 안으로
  제한된다.
- **포트 중계(잔여 위험)**: proof 는 서버가 바인드한 포트를 포함하지 않는다. 같은 토큰을 쓰는 서버가 127.0.0.1 의
  다른 포트에서 따로 돌고 있으면, 설정된 포트를 잡은 프로세스가 챌린지를 그 서버로 중계할 수 있다. 사용자가 같은
  `AF_CONFIG_DIR` 로 서버를 두 개 띄우고 Claude Code 가 그중 비어 있는 포트를 가리킬 때만 성립한다.
- 연결할 때마다 bun 프로세스를 하나 띄운다(연결당 수백 ms).
- 업그레이드 순서에 민감하다. 서비스를 재시작하기 전에 `setup --http` 를 다시 실행하면 이전 서버에는 챌린지
  엔드포인트가 없어(404) 연결이 실패한다. helper 는 이때 `af service restart` 를 안내한다.
- helper 명령은 POSIX 셸 인용을 가정한다. Windows 의 Claude Code 에서는 동작을 보장하지 않는다
  (`af service` 도 macOS/Linux 만 지원).

**Neutral:**

- `af mcp auth-header` 는 직접 실행해 서버 확인 여부를 진단하는 데 쓸 수 있다.
- 챌린지 엔드포인트는 인증 없이 열려 있지만 loopback 에만 바인드되고, 토큰을 모르면 쓸모 있는 값을 얻을 수 없다.

## Pros and Cons of the Options

### A. 현상 유지 + 문서 안내

- Good, because 변경 없음
- Bad, because 공유 HTTP 서버의 장점을 공유 머신에서 포기해야 함
- Bad, because 안내를 놓친 사용자는 그대로 토큰을 노출

### B. Unix domain socket + 파일 권한

- Good, because 파일 권한으로 다른 계정을 원천 차단
- Bad, because Claude Code 의 http 항목은 `url` 로 지정하고, 확인한 MCP 문서(2026-12-03)에는 unix socket 연결 설정이 없어 stdio 프록시가 필요 — 공유 서버의 이점이 줄어듦

### C. 무작위 포트 + 포트 파일

- Good, because 고정 포트를 노리는 선점이 어려워짐
- Bad, because 서버 신원을 확인하지 않으므로 재시작 틈의 선점은 여전히 가능
- Bad, because 포트가 바뀔 때마다 클라이언트 URL 갱신 필요

### D. headersHelper 챌린지–응답 + 단기 파생 Bearer (선택)

- Good, because 클라이언트가 자격 증명을 보내기 전에 서버가 토큰 보유를 증명
- Good, because 클라이언트 설정에 장기 비밀이 남지 않음
- Good, because 고정 헤더 클라이언트와 공존 가능
- Bad, because headersHelper 를 지원하는 클라이언트(Claude Code)에만 효과
- Bad, because 연결마다 helper 프로세스 비용

### E. 자체 서명 TLS + 인증서 고정

- Good, because 표준적인 서버 인증
- Bad, because 확인한 MCP 문서에 서버별 인증서 고정 설정이 없음, 인증서 생성·갱신·신뢰 저장소 관리 부담

### F. 서버 측 peer UID 확인

- Good, because 다른 계정의 요청을 서버가 거부 가능
- Bad, because 서버를 보호할 뿐, 클라이언트가 가짜 서버에 토큰을 보내는 문제는 해결하지 못함

## More Information

- **관련 ADR**:
  - [ADR-0002](./ADR-0002-cli-mcp-entrypoint-pattern.md) — 단일 진입점 (`af mcp auth-header` 는 CLI 경로, `--mcp` 와 무관)
  - [ADR-0009](./ADR-0009-logging-strategy.md) — stdout 보호 (helper 의 stdout 은 헤더 JSON 한 줄만)
  - [ADR-0012](./ADR-0012-configuration-layered.md) — `AF_CONFIG_DIR` 고정
- **관련 코드**:
  - `src/mcp/http-auth.ts` — nonce, proof, 파생 Bearer, 서버 인증과 챌린지 응답
  - `src/mcp/http-auth-client.ts` — helper 의 호스트 검사와 챌린지 클라이언트
  - `src/cli/commands/mcp.ts` — `af mcp auth-header`
  - `src/cli/commands/setup.ts` — `buildAuthHelperCommand`
  - `src/cli/commands/service.ts` — `af service rotate-token`, `resolveAfProgram`
- **검증**: 단위 테스트(만료·허용 오차·위조·라벨 혼동), 실제 서버와 가짜 서버를 띄운 e2e, 적대적 `bunfig.toml`/`.env`
  가 있는 디렉터리에서 setup 이 쓰는 명령을 그대로 실행하는 격리 테스트. 도메인 분리·호스트 검사·proof 검증을
  하나씩 제거하면 테스트가 실패하는 것을 확인했다.
- **Revisit Triggers**:
  - Cursor 나 Claude Desktop 이 동적 헤더(headersHelper 류)를 지원할 때 → 고정 토큰 수용 중단 검토
  - Claude Code 가 MCP http 에 unix socket 이나 인증서 고정을 지원할 때 → 옵션 B/E 재평가
  - 같은 토큰으로 여러 포트의 서버를 띄우는 사용 사례가 생길 때 → proof 에 바인드 포트 포함
  - 401→helper 재실행 루프나 지연 불만이 보고될 때 → TTL 재조정
  - MCP 명세가 로컬 서버 인증 방식을 표준화할 때
