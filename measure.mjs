// 작업실 기록에서 작업별 실측값을 뽑는다. 사람 손이 간 시간은 기록에 없으므로 따로 적는다.
// 사용: node measure.mjs [이 시각 이후 만든 작업만, ISO] [tasks.json 경로]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const since = new Date(process.argv[2] || 0);
const file = process.argv[3] || join(process.env.AGENT_DESK_DATA_DIR || join(process.env.APPDATA || '', '작업실', 'tasks'), 'tasks.json');
const raw = JSON.parse(readFileSync(file, 'utf8'));
const tasks = (Array.isArray(raw) ? raw : raw.tasks).filter(task => new Date(task.createdAt) >= since);

const minutes = ms => Math.round(ms / 6000) / 10;
const rows = tasks.map(task => {
  const runs = task.runs || [];
  const failed = run => run.error || (run.workerExit ?? 0) !== 0 || (run.checkExit ?? 0) !== 0;
  // 추가 지시(followUp)로 생긴 실행은 재시도가 아니다.
  const retried = runs.some((run, i) => i > 0 && !run.followUp && failed(runs[i - 1]));
  return {
    작업: task.title.slice(0, 30),
    종류: task.auto?.kind || '-',
    워커: task.worker,
    상태: task.status,
    '에이전트가 일한 분': minutes(runs.reduce((sum, run) => sum + (new Date(run.finishedAt || run.startedAt) - new Date(run.startedAt)), 0)),
    '추가 지시': runs.filter(run => run.followUp).length,
    '재시도로 살림': retried && ['completed', 'review'].includes(task.status) ? 'O' : '',
    '검증이 잡은 실패': runs.filter(run => run.workerExit === 0 && run.checkExit && run.checkExit !== 0).length,
    '토큰(입력/출력)': runs.reduce((sum, run) => sum + (run.usage?.input || 0), 0) + '/' + runs.reduce((sum, run) => sum + (run.usage?.output || 0), 0),
  };
});
console.table(rows);
const done = rows.filter(row => ['completed', 'review'].includes(row.상태));
console.log(`작업 ${rows.length}개, 완료 ${done.length}개, 재시도로 살린 작업 ${rows.filter(row => row['재시도로 살림']).length}개, 검증이 잡은 실패 ${rows.reduce((sum, row) => sum + row['검증이 잡은 실패'], 0)}건, 완료 작업 평균 ${done.length ? Math.round(done.reduce((sum, row) => sum + row['에이전트가 일한 분'], 0) / done.length * 10) / 10 : '-'}분`);
