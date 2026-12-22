import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const files = readdirSync('server').filter(file => file.endsWith('.mjs'));
for (const file of files) {
  execFileSync(process.execPath, ['--check', 'server/' + file], { windowsHide: true, stdio: 'inherit' });
}
console.log('语法检查通过，共' + files.length + '个模块');
