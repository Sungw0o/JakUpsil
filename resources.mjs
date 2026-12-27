// 워커가 띄운 프로세스까지 묶어 메모리와 CPU를 잰다. 읽기만 하고 아무 프로세스도 끄지 않는다.
import { execFile } from 'node:child_process';

// 100ns 단위 CPU 시간과 FILETIME 시작 시각을 밀리초로 바꿔 탭으로 나눈다. 시작 시각은 재사용된 PID를 가려내는 데 쓴다.
const windowsScript = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate,Name|Where-Object CreationDate|ForEach-Object{\"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.WorkingSetSize)`t$([long](($_.KernelModeTime+$_.UserModeTime)/10000))`t$([long]($_.CreationDate.ToFileTimeUtc()/10000))`t$($_.Name)\"}";
const clock = text => { const [, days = 0, hours = 0, minutes, seconds] = text.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)$/) || []; return minutes === undefined ? NaN : ((days * 24 + Number(hours)) * 3600 + minutes * 60 + Number(seconds)) * 1000; };

export function parseProcesses(platform, text) {
  const list = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    let item;
    if (platform === 'win32') {
      const [pid, ppid, memory, cpu, started, name] = line.split('\t');
      item = { pid: Number(pid), ppid: Number(ppid), memory: Number(memory), cpu: Number(cpu), started: Number(started), name };
    } else {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/);
      if (match) item = { pid: Number(match[1]), ppid: Number(match[2]), memory: Number(match[3]) * 1024, cpu: clock(match[4]), started: Date.parse(match[5]), name: match[6].split('/').at(-1) };
    }
    if (item?.pid > 0 && [item.ppid, item.memory, item.cpu, item.started].every(Number.isFinite)) list.set(item.pid, item);
  }
  return list;
}

export const readProcesses = (platform = process.platform) => new Promise(done => {
  const [command, args] = platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript]] : ['ps', ['-axo', 'pid=,ppid=,rss=,time=,lstart=,comm=']];
  execFile(command, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => { const list = error ? null : parseProcesses(platform, stdout); done(list?.size ? list : null); });
});

// 부모보다 먼저 시작한 '자식'은 부모 PID가 재사용된 것이라 뺀다.
export function processTree(list, roots) {
  const children = new Map(), found = new Map(), stack = roots.map(pid => list.get(pid)).filter(Boolean);
  for (const item of list.values()) children.set(item.ppid, [...(children.get(item.ppid) || []), item]);
  while (stack.length) {
    const item = stack.pop();
    if (found.has(item.pid)) continue;
    found.set(item.pid, item);
    stack.push(...(children.get(item.pid) || []).filter(child => child.started >= item.started));
  }
  return [...found.values()];
}
