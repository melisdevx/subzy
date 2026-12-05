import { createApp } from './app.js';

const port = Number(process.env.PORT || 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be a number between 1 and 65535.');
}

const shutdown = new AbortController();
const app = createApp({ shutdownSignal: shutdown.signal });
const server = app.listen(port, process.env.HOST || '0.0.0.0', () => {
  console.info(`Activation site server listening on port ${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdown.abort();
    // Streaming clients may stay connected for minutes; bound deployment shutdown.
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      process.exit(1);
    }, 10_000);
    deadline.unref();
    server.close(() => { clearTimeout(deadline); process.exit(0); });
    server.closeIdleConnections();
  });
}
