#!/usr/bin/env node
/**
 * Wrapper de build du helper Ableton Link (scripts/build-link-helper.ps1).
 *
 * - Compile resources\link-helper\link-helper.exe (C++ + SDK Link officiel).
 * - Sans `--strict` : un échec est un AVERTISSEMENT (l'app se lance sans le
 *   pont Link, bouton désactivé). Utile au développement et pour les
 *   contributeurs sans Visual Studio Build Tools.
 * - Avec `--strict` : un échec fait sortir en code 1 (pipeline de release).
 *
 * Build incrémental : si l'exe est plus récent que les sources ET que le
 * script de build, on ne recompile pas.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const ps1 = path.join(root, 'scripts', 'build-link-helper.ps1');
const exe = path.join(root, 'resources', 'link-helper', 'link-helper.exe');
const src = path.join(root, 'helper', 'link-helper', 'src', 'link_helper.cpp');
const strict = process.argv.includes('--strict');
const force = process.argv.includes('--force');

function newestMtime(paths) {
  let newest = 0;
  for (const p of paths) {
    try {
      const m = fs.statSync(p).mtimeMs;
      if (m > newest) newest = m;
    } catch {
      /* absent */
    }
  }
  return newest;
}

if (!force && fs.existsSync(exe) && fs.statSync(exe).mtimeMs > newestMtime([src, ps1])) {
  console.log('[link-helper] déjà à jour (build ignoré)');
  process.exit(0);
}

const isWindows = process.platform === 'win32';
const cmd = isWindows
  ? 'powershell'
  : 'pwsh';
const args = isWindows
  ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1]
  : ['-NoProfile', '-File', ps1];

const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: root });

if (res.status !== 0 || !fs.existsSync(exe)) {
  const msg = "[link-helper] ÉCHEC de la compilation du pont Ableton Link.";
  if (strict) {
    console.error(msg + ' La release DOIT embarquer le helper (bouton Link actif).');
    process.exit(1);
  }
  console.warn(msg + " L'application fonctionnera sans le pont Link (bouton désactivé).");
  process.exit(0);
}
console.log('[link-helper] ' + exe);
