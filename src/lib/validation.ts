const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean { return UUID.test(value.trim()); }
export function normalizeCardKey(value: string): string { return value.trim().toUpperCase(); }
export function parseCardKeys(value: string): string[] {
  const keys = [...new Set(value.split(/[\s,;]+/).filter(Boolean).map(normalizeCardKey))];
  if (!keys.length || keys.length > 100) throw new Error('Введите от 1 до 100 уникальных ключей.');
  const invalid = keys.find(key => !isUuid(key));
  if (invalid) throw new Error('Каждый ключ должен быть UUID с корректными версией и вариантом.');
  return keys;
}
export function normalizeAccount(value: string): string {
  const account = value.trim();
  if (!account || account.length > 128) throw new Error('Идентификатор аккаунта должен содержать от 1 до 128 символов.');
  if (isUuid(account)) return account.toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account) || /^\+[1-9]\d{6,14}$/.test(account)) return account;
  throw new Error('Введите UUID аккаунта, email или телефон в формате +77001234567.');
}
