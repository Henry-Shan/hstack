// The shop: one page, one API. Run with `node src/server.mjs`.

import { createServer } from 'node:http';

import { cleanName } from './name.mjs';

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>Kiln &amp; Co. · Products</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 Inter, system-ui, sans-serif; color: #1c1917; background: #faf7f2; -webkit-font-smoothing: antialiased; }
  header { display: flex; align-items: center; gap: 28px; padding: 14px 36px; background: #fffdfa; border-bottom: 1px solid #ebe5da; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; letter-spacing: -.01em; }
  .brand i { width: 26px; height: 26px; border-radius: 8px; background: linear-gradient(135deg, #c2410c, #f59e0b); }
  nav { display: flex; gap: 22px; color: #78716c; font-weight: 500; }
  nav b { color: #1c1917; font-weight: 600; }
  .me { margin-left: auto; width: 30px; height: 30px; border-radius: 50%; background: #e7dfd1; color: #57534e; font-weight: 600; font-size: 12px; display: grid; place-items: center; }
  main { padding: 26px 36px; }
  h1 { margin: 0; font-size: 26px; letter-spacing: -.02em; }
  .lede { margin: 2px 0 20px; color: #78716c; }
  form { display: flex; gap: 10px; margin-bottom: 20px; padding: 14px; background: #fffdfa; border: 1px solid #ebe5da; border-radius: 14px; box-shadow: 0 1px 2px #1c19170a; }
  input { flex: 1; font: inherit; padding: 10px 14px; border: 1px solid #d6cfc2; border-radius: 9px; background: white; outline: none; }
  input:focus { border-color: #c2410c; box-shadow: 0 0 0 3px #c2410c22; }
  button { font: inherit; font-weight: 600; padding: 10px 22px; color: white; background: #c2410c; border: 0; border-radius: 9px; cursor: pointer; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
  li { background: #fffdfa; border: 1px solid #ebe5da; border-radius: 14px; overflow: hidden; box-shadow: 0 1px 2px #1c19170a; }
  li .swatch { display: block; height: 78px; }
  li .name { display: block; padding: 10px 14px 0; font-weight: 600; }
  li .meta { display: block; padding: 0 14px 12px; color: #78716c; font-size: 13px; }
  li.new { border-color: #c2410c; box-shadow: 0 0 0 3px #c2410c1f; }
  li.new .meta { color: #c2410c; font-weight: 600; }
</style>
<header>
  <div class="brand"><i></i>Kiln &amp; Co.</div>
  <nav><b>Products</b><span>Orders</span><span>Customers</span></nav>
  <div class="me">HS</div>
</header>
<main>
  <h1>Products</h1>
  <p class="lede">Everything on the shelf, handmade in small batches.</p>
  <form id="add" onsubmit="return false">
    <input id="name" aria-label="Name" placeholder="Name a new product">
    <button id="save">Save</button>
  </form>
  <ul id="items">
    <li><span class="swatch" style="background:linear-gradient(135deg,#a8a29e,#e7e5e4)"></span><span class="name">Speckled bowl</span><span class="meta">$34 · 12 in stock</span></li>
    <li><span class="swatch" style="background:linear-gradient(135deg,#65a30d,#d9f99d)"></span><span class="name">Olive plate</span><span class="meta">$28 · 8 in stock</span></li>
    <li><span class="swatch" style="background:linear-gradient(135deg,#d6a35c,#fde8c4)"></span><span class="name">Sand vase</span><span class="meta">$52 · 3 in stock</span></li>
  </ul>
</main>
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
    li.className = 'new';
    li.dataset.id = item.id;
    li.innerHTML = '<span class="swatch" style="background:linear-gradient(135deg,#2563eb,#bfdbfe)"></span><span class="name"></span><span class="meta">Just added</span>';
    li.querySelector('.name').textContent = item.name;
    document.getElementById('items').prepend(li);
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
