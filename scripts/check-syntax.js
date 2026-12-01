// Syntaxprüfung aller JS-Dateien (src, public, test, scripts) ohne zusätzliche Abhängigkeiten.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

let failed = 0;
for (const dir of ['src', 'public', 'test', 'scripts']) {
  const abs = path.join(__dirname, '..', dir);
  if (!fs.existsSync(abs)) continue;
  for (const file of walk(abs)) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (err) {
      failed += 1;
      console.error(`Syntaxfehler in ${path.relative(process.cwd(), file)}\n${err.stderr}`);
    }
  }
}
if (failed) process.exit(1);
console.log('Syntaxprüfung ok');
