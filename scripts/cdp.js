/**
 * Pilote CDP (Chrome DevTools Protocol) de l'app Electron Light Maestro.
 *
 * Sert à la validation VISUELLE et FONCTIONNELLE sans voler le focus à
 * l'utilisateur : `Page.captureScreenshot` rend la fenêtre même si elle est
 * masquée, et `Runtime.evaluate` exécute du JS dans le renderer.
 *
 * Usage : node scripts/cdp.js <fichier-json-commands> [screenshot.png]
 */
const fs = require('fs');

const PORT = process.env.LM_CDP_PORT || '9222';

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return res.json();
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
    ws.addEventListener('error', (e) => reject(new Error('WS error: ' + (e.message || 'unknown'))));
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const mid = ++id;
          return new Promise((res, rej) => {
            pending.set(mid, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          });
        },
        close() { ws.close(); },
      });
    });
  });
}

(async () => {
  const commandsFile = process.argv[2];
  const shotFile = process.argv[3];
  const targets = await listTargets();
  const page = targets.find((t) => t.type === 'page' && t.url && !t.url.startsWith('devtools://'));
  if (!page) {
    console.error('Aucune page renderer trouvée :', JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url }))));
    process.exit(1);
  }
  console.error(`[cdp] cible: ${page.title} (${page.url})`);
  const cdp = await connect(page.webSocketDebuggerUrl);

  if (commandsFile && commandsFile !== '-') {
    const cmds = JSON.parse(fs.readFileSync(commandsFile, 'utf8'));
    for (const c of cmds) {
      if (c.method === 'sleep') {
        await new Promise((r) => setTimeout(r, c.ms || 500));
        continue;
      }
      if (c.method === 'evaluate') {
        const r = await cdp.send('Runtime.evaluate', {
          expression: c.expression,
          returnByValue: true,
          awaitPromise: true,
        });
        const val = r.result?.value;
        console.log(`[eval] ${c.label || ''} → ${typeof val === 'object' ? JSON.stringify(val) : String(val)}`);
        if (r.exceptionDetails) {
          console.error('[eval] EXCEPTION:', JSON.stringify(r.exceptionDetails).slice(0, 800));
        }
        continue;
      }
      const r = await cdp.send(c.method, c.params || {});
      console.log(`[cdp] ${c.method} → ${JSON.stringify(r).slice(0, 400)}`);
    }
  }

  if (shotFile) {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(shotFile, Buffer.from(r.data, 'base64'));
    console.error(`[cdp] capture → ${shotFile}`);
  }
  cdp.close();
  process.exit(0);
})().catch((e) => {
  console.error('[cdp] ERREUR:', e.message);
  process.exit(1);
});
