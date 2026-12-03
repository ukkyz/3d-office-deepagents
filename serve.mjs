import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
const port = Number(process.env.PORT || 4173);
createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(new URL('./dist/index.html', import.meta.url)));
}).listen(port, () => console.log('http://localhost:' + port));
