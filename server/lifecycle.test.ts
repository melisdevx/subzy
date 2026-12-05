import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('the Docker runtime file layout can start the production server', { timeout: 15_000 }, async t => {
  const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const directory = await mkdtemp(join(tmpdir(), 'activation-runtime-'));
  const runtime = join(directory, 'app');
  await mkdir(runtime);
  t.after(() => rm(directory, { recursive: true, force: true }));

  // The API smoke test needs built assets to exist, but must also run before
  // npm run build. Only this generated build output is replaced with a fixture.
  const assets = join(directory, 'built-dist');
  await mkdir(join(assets, 'tutorial'), { recursive: true });
  await writeFile(join(assets, 'index.html'), '<!doctype html><title>Activation</title>');
  await writeFile(join(assets, 'tutorial/index.html'), '<!doctype html><title>Tutorial</title>');
  const dockerfile = await readFile(join(project, 'Dockerfile'), 'utf8');
  const stages = dockerfile.split(/^FROM\s+/mi);
  const finalStage = stages.at(-1)!;
  const copies = finalStage.split('\n').filter(line => /^COPY\s+/i.test(line));
  assert.ok(copies.length > 0, 'Docker runtime stage must declare its copied files');
  for (const instruction of copies) {
    const tokens = instruction.trim().split(/\s+/).slice(1);
    const flags: string[] = [];
    while (tokens[0]?.startsWith('--')) flags.push(tokens.shift()!);
    assert.equal(tokens.length, 2, `Update the runtime fixture parser for: ${instruction}`);
    const [source, destination] = tokens;
    const stage = flags.find(flag => flag.startsWith('--from='))?.slice('--from='.length);
    assert.ok(source.startsWith('/app/'), `Unsupported runtime COPY source: ${source}`);
    const target = resolve(runtime, destination.startsWith('/app/') ? destination.slice('/app/'.length) : destination);
    assert.ok(!relative(runtime, target).startsWith('..'), `Runtime COPY leaves /app: ${destination}`);
    await mkdir(dirname(target), { recursive: true });
    if (stage === 'production-dependencies' && source === '/app/node_modules') {
      await symlink(join(project, 'node_modules'), target, 'dir');
    } else {
      assert.equal(stage, 'build', `Unsupported runtime COPY stage: ${stage}`);
      await cp(source === '/app/dist' ? assets : join(project, source.slice('/app/'.length)), target, { recursive: true });
    }
  }

  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: runtime,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(address.port), HOST: '127.0.0.1',
      API_BASE_URL: '', REDEEMGPT_API_BASE_URL: 'disabled', EXCHANGE_API_BASE_URL: 'disabled',
      CLOUD0301_API_BASE_URL: 'disabled', JZ_GOOGLE_API_BASE_URL: 'disabled' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', data => { output += String(data); if (output.includes('listening on port')) resolve(); });
    child.stderr.on('data', data => { output += String(data); });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Runtime layout failed to start (${code}): ${output}`)));
  });
  const response = await fetch(`http://127.0.0.1:${address.port}/api/config`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).configured, false);
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(signal, null);
  assert.equal(code, 0);
});

test('SIGTERM closes an active queue stream and exits cleanly within the deployment grace period', { timeout: 10_000 }, async t => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ping = () => response.write('event: ping\ndata: {"at":"2026-10-06T00:00:00Z"}\n\n');
    ping();
    const timer = setInterval(ping, 50);
    response.on('close', () => clearInterval(timer));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const local = reservation.address();
  assert.ok(local && typeof local !== 'string');
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { JZ_GOOGLE_API_BASE_URL: 'disabled', ...process.env, PORT: String(local.port), HOST: '127.0.0.1', API_BASE_URL: '',
      REDEEMGPT_API_BASE_URL: 'disabled', EXCHANGE_API_BASE_URL: `http://127.0.0.1:${address.port}`, EXCHANGE_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  const exited = once(child, 'exit');
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', data => { output += String(data); if (output.includes('listening on port')) resolve(); });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited before starting (${code})`)));
  });
  const response = await fetch(`http://127.0.0.1:${local.port}/api/providers/exchange/recharge/queue-events`);
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  await reader.read();
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(signal, null);
  assert.equal(code, 0);
  await reader.cancel();
});
