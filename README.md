# 곰구박스

TRPG 세션(코코포리아 등)용 유튜브 주크박스. 같은 방 링크로 들어온 사람은 같은 곡을 동시에 듣습니다.

- 사이트: https://gomgu0219-source.github.io/jukebox/
- 서버: Firebase 무료 플랜 (Firestore = 방 상태, Realtime Database = 접속자 표시, 익명·구글 로그인)

## 파일
| 파일 | 내용 |
|---|---|
| `index.html`, `style.css` | 화면 |
| `app.js` | 화면 동작, Firebase·유튜브 플레이어 연동 |
| `logic.js` | 재생 규칙(다음 곡, 반복, 섞기 등) — 화면과 무관한 순수 함수 |
| `config.js` | Firebase 웹 설정값 (공개되어도 되는 값) |
| `firestore.rules` | Firestore 보안 규칙 (Firebase 콘솔 > Firestore > 규칙에 붙여 넣어 게시) |
| `database.rules.json` | Realtime Database 보안 규칙 (콘솔 > Realtime Database > 규칙) |
| `tests/logic.test.mjs` | `logic.js` 테스트. `node --test tests/` 로 실행 (package.json에 `"type": "module"` 필요) |

## 권한
- 방장(만든 사람): 모든 조작, 공동 방장 초대·빼기·방장 넘기기, 방 저장·삭제
- 공동 방장: 곡·재생·꾸미기·메모 조작 (방 관리 제외)
- 참가자: 듣기, 볼륨, 닉네임. 대기열과 메모는 보이지 않음
- 구글로 로그인하면 방장 권한과 저장 목록이 다른 기기에서도 유지됨

## 알아 둘 점
- 저장하지 않은 방은 마지막 사용 후 12시간이 지나면 방장이 첫 화면을 열 때 지워짐
- 방은 계정당 30초에 한 번만 만들 수 있음
- 유튜브 공식 플레이어(개인정보 보호 강화 모드)를 쓰며, 광고는 유튜브가 정함
