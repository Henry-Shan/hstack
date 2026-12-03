// A deliberately tiny app for proving the three channels: one page, one API,
// and switches that make exactly one layer lie at a time.
//
//   /?ui=optimistic   the page draws the row before the save returns
//   /?ui=silent       the page saves and never draws the row
//   /?server=fail     the API answers 500 and stores nothing
//   /?server=drop     the API answers 201 and stores nothing
//
// Every API route wants `Authorization: Bearer t0ken`, which the page sends.

import { createServer } from 'node:http';

const PAGE = `<!doctype html>
<meta charset="utf-8">
<input id="name" aria-label="Name"><button id="save">Save</button>
<ul id="items"></ul>
<script>
  const q = new URLSearchParams(location.search);
  const ui = q.get('ui'), server = q.get('server');
  const draw = (item) => {
    const li = document.createElement('li');
    li.textContent = item.name;
    if (item.id) li.dataset.id = item.id;
    document.getElementById('items').append(li);
  };
  document.getElementById('save').onclick = async () => {
    const name = document.getElementById('name').value;
    if (ui === 'optimistic') draw({ name });
    const res = await fetch('/api/items' + (server ? '?' + server + '=1' : ''), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t0ken' },
      body: JSON.stringify({ name }),
    });
    const item = res.ok ? await res.json() : null;
    window.__lastId = item && item.id;
    if (item && ui !== 'optimistic' && ui !== 'silent') draw(item);
  };
</script>`;

export function startServer() {
  const items = new Map();
  let next = 1;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' });
      res.end(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (url.pathname === '/') return send(200, PAGE);
    if (!url.pathname.startsWith('/api/items')) return send(404, { error: 'not found' });
    if (req.headers.authorization !== 'Bearer t0ken') return send(401, { error: 'who are you' });

    const id = url.pathname.split('/')[3];
    if (req.method === 'POST' && !id) {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        if (url.searchParams.has('fail')) return send(500, { error: 'boom' });
        const item = { id: String(next++), name: JSON.parse(raw || '{}').name };
        if (!url.searchParams.has('drop')) items.set(item.id, item);
        send(201, item);
      });
      return undefined;
    }
    if (req.method === 'GET' && id) return items.has(id) ? send(200, items.get(id)) : send(404, { error: 'no such item' });
    if (req.method === 'DELETE' && id) {
      // ?stuck=1: says it deleted, and did not. The cleanup check exists for this.
      if (!url.searchParams.has('stuck')) items.delete(id);
      return send(204);
    }
    return send(405, { error: 'method not allowed' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, count: () => items.size, close: () => new Promise((done) => server.close(done)) });
    });
  });
}
