# 작업실 개발 기준

로컬 전용과 최소 구현 원칙을 따른다. 서버는 루프백 주소에만 바인딩한다. 작업실은 기존 사용자 CLI로 실행하며 자격 증명을 앱에 저장하지 않는다.

- 디자인 작업실은 [Hallmark](https://github.com/Nutlope/hallmark/blob/main/skills/hallmark/SKILL.md)의 명확한 대상·핵심 행동·실제 자료를 기준으로 시안과 제안 문구를 다듬는다. [Impeccable](https://github.com/pbakaus/impeccable)의 `critique`와 `audit` 기준으로 모바일 줄바꿈, 글자 대비, 키보드 접근성, 제안 전후의 상태 전달을 살핀다.
- 에이전트 작업 화면은 [T3 Code](https://github.com/pingdotgg/t3code)처럼 실행 기록과 Git 변경 검토를 한 작업에서 접근하게 한다. 검토 화면은 현재 로컬 작업 트리의 추적 변경을 보여준다. 커밋·push·병합은 해당 작업에서 별도로 요청받았을 때 처리한다.
- 보안 검토는 [Security Best Practices](https://github.com/openai/skills/blob/main/skills/.curated/security-best-practices/SKILL.md)를 기준으로 HTTP 요청, Git/CLI 실행, 모델 출력의 DOM 삽입 경계를 확인한다. 결과는 재현 가능한 기존 테스트 또는 근거 코드와 연결한다.
