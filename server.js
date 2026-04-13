const http = require('http');
const https = require('https');
const url = require('url');

const PORT = process.env.PORT || 3000;

function normalizeUrl(rawUrl) {
  return rawUrl
    .replace(/^https:\/\//i, 'http://')
    .replace(/^(http:\/\/[^/:]+):80(\/|$|\?)/i, '$1$2')
    .replace(/^(http:\/\/[^/:]+):8080(\/|$|\?)/i, '$1$2');
}

function doFetch(targetUrl, reqHeaders, res, redirects) {
  if (redirects > 8) {
    res.writeHead(502); res.end(JSON.stringify({error:'Too many redirects'})); return;
  }
  targetUrl = normalizeUrl(targetUrl);
  const parsed = url.parse(targetUrl);
  const isHttps = parsed.protocol === 'https:';
  const lib = isHttps ? https : http;
  const options = {
    hostname: parsed.hostname,
    port: parsed.port || (isHttps ? 443 : 80),
    path: parsed.path,
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      'Accept': '*/*',
      ...(reqHeaders.range ? { 'Range': reqHeaders.range } : {}),
    },
    timeout: 25000,
  };

  const proxyReq = lib.request(options, (proxyRes) => {
    // Follow redirects
    if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
      let next = proxyRes.headers.location;
      if (!next.startsWith('http')) {
        next = `${parsed.protocol}//${parsed.host}${next.startsWith('/') ? '' : '/'}${next}`;
      }
      proxyRes.resume();
      return doFetch(next, reqHeaders, res, redirects + 1);
    }

    const ct = proxyRes.headers['content-type'] || '';
    const isM3U8 = ct.includes('mpegurl') || ct.includes('m3u8') || targetUrl.includes('.m3u8');

    if (isM3U8) {
      let body = '';
      proxyRes.setEncoding('utf8');
      proxyRes.on('data', d => body += d);
      proxyRes.on('end', () => {
        if (!body.includes('#EXT')) {
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-cache',
          });
          res.end(body || '#EXTM3U\n');
          return;
        }
        // Rewrite segment URLs through this proxy
        const baseUrl = new URL(targetUrl);
        const proxyBase = process.env.PROXY_BASE || '';
        const rewritten = body.split('\n').map(line => {
          const t = line.trim();
          if (t && !t.startsWith('#')) {
            let absUrl;
            if (t.startsWith('http://') || t.startsWith('https://')) {
              absUrl = t;
            } else if (t.startsWith('/')) {
              absUrl = `${baseUrl.protocol}//${baseUrl.host}${t}`;
            } else {
              const base = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
              absUrl = base + t;
            }
            return `${proxyBase}/stream?url=${encodeURIComponent(absUrl)}`;
          }
          return line;
        }).join('\n');

        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        });
        res.end(rewritten);
      });
      return;
    }

    // Binary passthrough (TS segments, MP4)
    const respHeaders = {
      'Content-Type': ct || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Cache-Control': 'no-cache',
    };
    if (proxyRes.headers['content-length']) respHeaders['Content-Length'] = proxyRes.headers['content-length'];
    if (proxyRes.headers['content-range']) respHeaders['Content-Range'] = proxyRes.headers['content-range'];
    if (proxyRes.headers['accept-ranges']) respHeaders['Accept-Ranges'] = proxyRes.headers['accept-ranges'];
    res.writeHead(proxyRes.statusCode, respHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (e) => {
    if (!res.headersSent) { res.writeHead(502); res.end(JSON.stringify({error: e.message})); }
  });
  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) { res.writeHead(504); res.end(JSON.stringify({error:'Timeout'})); }
  });
  proxyReq.end();
}

const server = http.createServer((req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    res.end();
    return;
  }

  const parsed = url.parse(req.url, true);

  if (parsed.pathname === '/health') {
    res.writeHead(200); res.end('ok'); return;
  }

  if (parsed.pathname === '/stream') {
    const targetUrl = parsed.query.url;
    if (!targetUrl) { res.writeHead(400); res.end(JSON.stringify({error:'url required'})); return; }
    const reqHeaders = { range: req.headers['range'] || req.headers['Range'] || '' };
    doFetch(decodeURIComponent(targetUrl), reqHeaders, res, 0);
    return;
  }

  res.writeHead(404); res.end(JSON.stringify({error:'Not found'}));
});

server.listen(PORT, () => console.log(`IPTV proxy running on port ${PORT}`));
