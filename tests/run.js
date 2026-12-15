// Runs every test-*.js here, each in its own Node process (the monitor keeps global state).
//   node tests/run.js            all tests
//   node tests/run.js backup     only those whose name contains "backup"
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const only = process.argv[2] || '';
const files = fs.readdirSync(__dirname).filter(f => /^test-.*\.js$/.test(f) && f.includes(only)).sort();
let failed = 0;
for (const f of files) {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, f)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    console.log(`ok    ${f}${out.trim() ? '\n' + out.trim().replace(/^/gm, '      ') : ''}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${f}\n${String(e.stdout || '').trim().replace(/^/gm, '      ')}\n${String(e.stderr || e.message).trim().replace(/^/gm, '      ')}`);
  }
}
console.log(`\n${files.length - failed} of ${files.length} passed`);
process.exit(failed ? 1 : 0);
