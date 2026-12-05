import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadServerEnv } from './server/config/env.ts';
import { createApiApp } from './server/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseCliFlag(flag: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag && args[i + 1]) {
      return args[i + 1];
    }
    if (arg?.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

async function startServer() {
  const env = loadServerEnv();
  const app = createApiApp(env);
  const httpServer = http.createServer(app);

  const cliPort = parseCliFlag('--port');
  const cliHost = parseCliFlag('--host');
  const port = cliPort ? Number(cliPort) : env.PORT;
  const host = cliHost || '0.0.0.0';

  if (env.NODE_ENV !== 'production') {
    // Initialize Vite concurrently while binding the HTTP socket immediately
    // so early pre-warm requests to http://localhost:3000/ never hit ECONNREFUSED.
    // Respect DISABLE_HMR cleanly in Vite 8 (ws is a boolean, not an object) and
    // serve a zero-WebSocket /@vite/client shim when HMR is disabled so the browser
    // never attempts to connect to an unexposed port 24678 WebSocket.
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const viteReady = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          allowedHosts: true,
          ...(hmrDisabled ? { hmr: false, ws: false } : { hmr: { server: httpServer } }),
        },
        appType: 'spa',
      }),
    );

    if (hmrDisabled) {
      const noHmrViteClientModule = `
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  const noop = () => {};
  return {
    data: {},
    accept: noop,
    acceptExports: noop,
    dispose: noop,
    prune: noop,
    decline: noop,
    invalidate: noop,
    on: noop,
    off: noop,
    send: noop,
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
export class ErrorOverlay extends HTMLElement {}
`;

      app.get('/@vite/client', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(noHmrViteClientModule);
      });
    }

    app.use((req: Request, res: Response, next: NextFunction) => {
      viteReady
        .then((vite) => {
          vite.middlewares(req, res, next);
        })
        .catch(next);
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  httpServer.listen(port, host, () => {
    console.log(`Festola Business Hub server listening on http://${host}:${port} (${env.APP_ENV})`);
  });
}

startServer().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown startup failure';
  console.error(`Festola server startup failed: ${message}`);
  process.exit(1);
});
