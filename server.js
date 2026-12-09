  const http = require('http');
  const https = require('https');
  const fs = require('fs');
  const path = require('path');

  const PORT = 8080;
  const ROOT = __dirname;
  const TYPES = {
    '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
    '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css',
    '.png': 'image/png', '.svg': 'image/svg+xml'
  };
  const ALLOWED = /(^|\.)(boomlings\.com|ngfiles\.com|newgrounds\.com|b-cdn\.net)$/;

  // Sends only the headers we give it (no fetch extras like accept-language,
  // sec-fetch-mode, etc.), and an empty User-Agent like the real game does.
  function gdRequest(target, method, body, contentType) {
    return new Promise((resolve, reject) => {
      const headers = { 'User-Agent': '' };
      if (contentType) headers['Content-Type'] = contentType;
      if (body) headers['Content-Length'] = body.length;
      const r = https.request(target, { method, headers }, resp => {
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => resolve({
          status: resp.statusCode,
          ct: resp.headers['content-type'] || 'text/plain',
          buf: Buffer.concat(chunks)
        }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
  }

  // Newgrounds blocks plain server requests to /audio/download/<id> with an "NG Guard"
  // 403. The game server hands out the real file URL (audio.ngfiles.com) via
  // getGJSongInfo.php, so look that up and fetch the file from there instead.
  async function resolveSongUrl(id) {
    const body = Buffer.from('secret=Wmfd2893gb7&songID=' + id + '&gameVersion=22&binaryVersion=51');
    const r = await gdRequest(new URL('https://www.boomlings.com/database/getGJSongInfo.php'),
      'POST', body, 'application/x-www-form-urlencoded');
    const parts = r.buf.toString('utf8').split('~|~');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (parts[i] === '10' && parts[i + 1]) return decodeURIComponent(parts[i + 1]);
    }
    return null;
  }

  async function proxy(req, res, u) {
    let target;
    try {
      target = new URL(u.searchParams.get('url'));
    } catch (e) {
      res.writeHead(400); return res.end('bad url');
    }
    console.log('proxy', req.method, target.href);

    if (!ALLOWED.test(target.hostname)) {
      console.log('blocked host:', target.hostname);
      res.writeHead(403); return res.end('host not allowed');
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    // Song downloads: swap the blocked newgrounds.com URL for the real file URL
    const songMatch = /(^|\.)newgrounds\.com$/.test(target.hostname) &&
      target.pathname.match(/^\/audio\/download\/(\d+)/);
    if (songMatch) {
      try {
        const real = await resolveSongUrl(songMatch[1]);
        if (real) {
          const realUrl = new URL(real);
          if (ALLOWED.test(realUrl.hostname)) {
            console.log('  song', songMatch[1], '->', realUrl.href);
            target = realUrl;
          }
        } else {
          console.log('  song', songMatch[1], ': no download URL from getGJSongInfo');
        }
      } catch (e) {
        console.log('  song lookup failed:', e.message);
      }
    }

    const isGD = /boomlings\.com$/.test(target.hostname);
    const isCDN = /b-cdn\.net$/.test(target.hostname);
    let headers;
    if (isGD) {
      headers = {};
    } else if (isCDN) {
      // GD's own song CDN: look like the game (no browser UA, no Newgrounds referer)
      headers = { 'User-Agent': ' ', 'Accept': '*/*' };
    } else {
      // Newgrounds / ngfiles: look like a browser coming from newgrounds.com
      headers = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15',
        'Accept': 'audio/*,*/*;q=0.8',
        'Referer': 'https://www.newgrounds.com/'
      };
    }
    if (!isGD && req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (!isGD && req.headers['range']) headers['Range'] = req.headers['range'];
    const extra = {};

    try {
      let status, ct, buf;
      if (isGD) {
        // Log what the game sends (account fields blanked) so we can check for secret=
        if (body) console.log('  req:', body.toString().replace(/(gjp2?|accountID|udid|uuid)=[^&]*/g, '$1=…'));
        ({ status, ct, buf } = await gdRequest(target, req.method, body, req.headers['content-type']));
      } else {
        const r = await fetch(target, {
          method: req.method,
          headers,
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : body
        });
        status = r.status;
        ct = r.headers.get('content-type') || 'text/plain';
        buf = Buffer.from(await r.arrayBuffer());
        const cr = r.headers.get('content-range');
        if (cr) extra['Content-Range'] = cr;
        extra['Accept-Ranges'] = r.headers.get('accept-ranges') || 'bytes';
        if (r.url && r.url !== target.href) console.log('  redirected to:', r.url);
      }
      console.log('  ->', status, ct, buf.length + ' bytes');
      if (/text|json|xml/.test(ct)) console.log('  body:', buf.toString('utf8').slice(0, 200).replace(/\s+/g, ' '));
      if (!isGD && status >= 400) console.log('  DOWNLOAD FAILED for', target.href);
      res.writeHead(status, {
        'Content-Type': ct,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
        ...extra
      });
      res.end(buf);
    } catch (e) {
      console.log('  proxy error:', e.message);
      res.writeHead(502); res.end('proxy error: ' + e.message);
    }
  }

  http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/__proxy') {
      return proxy(req, res, u).catch(e => {
        console.log('proxy crashed:', e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    }
    let p = path.join(ROOT, decodeURIComponent(u.pathname));
    if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
    fs.readFile(p, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
      res.end(data);
    });
  }).listen(PORT, () => console.log('http://localhost:' + PORT));