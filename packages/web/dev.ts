import homepage from "./index.html";

const apiTarget = (
  process.env.API_PROXY_TARGET ??
  process.env.VITE_API_PROXY_TARGET ??
  "http://127.0.0.1:8787"
).replace(/\/+$/, "");
const port = Number(process.env.PORT ?? 5173);

async function proxyApiRequest(req: Request): Promise<Response> {
  const incomingUrl = new URL(req.url);
  const targetUrl = `${apiTarget}${incomingUrl.pathname}${incomingUrl.search}`;
  const headers = new Headers(req.headers);
  headers.delete("host");

  return fetch(targetUrl, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
  });
}

const server = Bun.serve({
  port,
  development: {
    hmr: true,
    console: true,
  },
  routes: {
    "/": homepage,
    "/api/*": proxyApiRequest,
    "/*": homepage,
  },
});

console.log(`SF6 web dev server listening on ${server.url} (proxying /api/* -> ${apiTarget})`);
