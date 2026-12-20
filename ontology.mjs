// 작업실의 도메인 온톨로지. 작업 유형·능력·워커·난이도를 개념으로 두고, 관계(유형 → 필요한 능력, 워커 → 가진 능력, 난이도 → 비용)를 한곳에 적는다.
// 라우터는 이 관계를 따라 추론한다: 새 워커는 능력만, 새 유형은 필요한 능력만 적으면 강점표가 저절로 생긴다.
export const capabilities = {
  visual: '화면·시각 판단',
  writing: '글·문서 작성',
  codeEdit: '코드 수정',
  architecture: '구조 설계',
  reasoning: '원인 추론',
  search: '웹 조사'
};

// 유형 —requires→ 능력. tier가 있으면 판단과 무관하게 그 난이도로 고정한다(조사는 가장 싼 단계, 2026-12-09 사용자).
export const kinds = {
  ui: { label: '화면·디자인·UI 문구', requires: ['visual'] },
  docs: { label: '문서·설정·간단한 스크립트', requires: ['writing'] },
  fix: { label: '원인이 드러난 버그 수정·작은 코드 변경', requires: ['codeEdit'] },
  feature: { label: '기능 추가', requires: ['codeEdit'] },
  refactor: { label: '여러 모듈에 걸친 구조 변경·리팩터링', requires: ['architecture'] },
  debug: { label: '원인을 모르는 디버깅·동시성·보안·성능', requires: ['reasoning'] },
  research: { label: '레퍼런스 조사·벤치마킹(오픈소스·상용 도구·스킬)', requires: ['search', 'writing'], tier: 'light' }
};

// 워커 —provides→ 능력(1~3). ponytail: 출발점으로 둔 추정값이다. 실행 기록이 쌓이면 rankWorkers가 순위를 바꾼다.
export const workers = {
  codex: { provides: { codeEdit: 3, reasoning: 3, writing: 2, architecture: 2, search: 2, visual: 1 } },
  claude: { provides: { writing: 3, architecture: 3, search: 3, codeEdit: 2, reasoning: 2, visual: 2 } },
  antigravity: { provides: { visual: 3, writing: 1, codeEdit: 1, architecture: 1, reasoning: 1, search: 1 } }
};

// 난이도 —costs→ 상대 비용. ponytail: 단가 비율만 본 가중치(Haiku·Sonnet·Opus 급 1:3:5)라 캐시 할인과 입출력 단가 차이는 무시한다.
// 실제 단가로 재려면 orchestrator.json의 tierCost를 고친다.
export const tiers = { light: { cost: 1 }, standard: { cost: 3 }, heavy: { cost: 5 } };

// 유형이 요구하는 능력 점수의 합으로 워커를 줄 세운다. 동점이면 선언 순서.
export const strengthOrder = kind => Object.keys(workers)
  .map((worker, index) => ({ worker, index, score: kinds[kind].requires.reduce((sum, need) => sum + (workers[worker].provides[need] || 0), 0) }))
  .sort((a, b) => b.score - a.score || a.index - b.index)
  .map(item => item.worker);

export const pinnedTier = kind => kinds[kind]?.tier || '';
