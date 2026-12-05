const STORAGE_KEY = 'claude-activation:task:v1';
export function readLastTask(): string {
  try { return localStorage.getItem(STORAGE_KEY) ?? ''; } catch { return ''; }
}
export function saveLastTask(taskId: string): void {
  try { localStorage.setItem(STORAGE_KEY, taskId); } catch { /* Private browsing can disable storage. */ }
}
