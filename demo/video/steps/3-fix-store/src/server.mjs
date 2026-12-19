// The shop: one page, one API. Run with `node src/server.mjs`.

import { createServer } from 'node:http';

import { cleanName } from './name.mjs';

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>Shop</title>
<style>
  body { font: 16px system-ui; margin: 24px 32px; color: #1f2328; }
  input, button { font: inherit; padding: 8px 12px; border: 1px solid #d0d7de; border-radius: 6px; }
  button { background: #1f883d; color: white; border-color: #1f883d; }
  li { padding: 6px 0; }
</style>
<h1>Shop</h1>
<input id="name" aria-label="Name" placeholder="Item name"> <button id="save">Save</button>
<ul id="items"></ul>
<script>
  document.getElementById('save').onclick = async () => {
    const name = document.getElementById('name').value;
    const res = await fetch('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) return;
    const item = await res.json();
    const li = document.createElement('li');
    li.textContent = item.name;
    li.dataset.id = item.id;
    document.getElementById('items').append(li);
  };
</script>`;

export function startServer(port = 0) {
  /** @type {Map<string, { id: string, name: string }>} */
  const items = new Map();
  let next = 1;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    /** @param {number} status @param {unknown} [body] */
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' });
      res.end(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (url.pathname === '/') return send(200, PAGE);
    const id = url.pathname.split('/')[3] ?? '';
    if (req.method === 'POST' && url.pathname === '/api/items') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const item = { id: String(next++), name: cleanName(JSON.parse(raw || '{}').name ?? '') };
        items.set(item.id, item);
        send(201, item);
      });
      return undefined;
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/items/')) {
      items.delete(id);
      return send(204);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/items/')) {
      const item = items.get(id);
      return item ? send(200, item) : send(404, { error: 'no such item' });
    }
    return send(404, { error: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const at = typeof address === 'object' && address ? address.port : port;
      resolve({ url: `http://127.0.0.1:${at}`, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1])) {
  startServer(3000).then((app) => console.log(`shop at ${app.url}`));
}
