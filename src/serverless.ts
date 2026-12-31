/**
 * Vercel entry point. Limits of this deploy: no socket.io (no live toasts or
 * Team Chat live updates; the website talks to the VPS for those) and no
 * @Cron jobs (vercel.json calls the tick URLs instead). Run cron in one place.
 */
let server: any = null;

async function bootstrap() {
  if (server) return server;
  console.log('[Serverless] Dynamically loading NestJS modules...');
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('./app.module');
  const { setupApp } = await import('./setup');

  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  setupApp(app);
  await app.init();
  server = app.getHttpAdapter().getInstance();
  console.log('[Serverless] Nest application successfully initialized');
  return server;
}

export default async function handler(req: any, res: any) {
  // Same origin list as the normal server (setup.ts): an unknown origin gets
  // no CORS header, so a browser on another site cannot call us with cookies.
  const { isOriginAllowed } = await import('./setup');
  const origin = req.headers?.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (origin) {
    if (req.method === 'OPTIONS') return res.status(403).end();
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://dashflow-frontend.vercel.app');
  }

  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT,HEAD');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, X-HTTP-Method-Override');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.url === '/api/ping' || req.url === '/ping') {
    return res.status(200).json({
      status: 'pong',
      node: process.version,
      env: process.env.NODE_ENV,
      timestamp: new Date().toISOString(),
    });
  }

  try {
    const appInstance = await bootstrap();
    return appInstance(req, res);
  } catch (error: any) {
    console.error('SERVERLESS_BOOTSTRAP_ERROR:', error);
    server = null;
    if (!res.headersSent) {
      return res.status(500).json({
        statusCode: 500,
        message: 'Internal Server Error during serverless bootstrap',
      });
    }
  }
}
