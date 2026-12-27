#!/usr/bin/env node
// Read-only web view over the files written by collect.js and summarize.js.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sessionLines, snapshot, windowLines } from './snapshot.js';
import { files, meetingDir } from './store.js';
import { Transcript } from './transcript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = path.join(here, '..', 'public', 'index.html');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: 'data' },
    port: { type: 'string', default: '3000' },
  },
});
if (!positionals[0]) {
  console.error('usage: node src/serve.js <player.asp URL | xcgcd> [--port 3000] [--data data]');
  process.exit(1);
}
const dir = meetingDir(positionals[0], values.data);
const f = files(dir);

// Tail transcript.jsonl and push each appended line to connected browsers (SSE).
const liveClients = new Set();
let transcript = new Transcript();
let offset = 0;
function tail() {
  let chunk;
  try {
    const size = fs.statSync(f.transcript).size;
    if (size < offset) {
      offset = 0;
      transcript = new Transcript();
    }
    if (size === offset) return;
    const buf = Buffer.alloc(size - offset);
    const fd = fs.openSync(f.transcript, 'r');
    try {
      const count = fs.readSync(fd, buf, 0, buf.length, offset);
      chunk = buf.subarray(0, count);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // The collector may not have created the file yet. Retry without losing the unread bytes.
    return;
  }
  // Consume complete rows only. A short read can end inside a UTF-8 character.
  const end = chunk.lastIndexOf(10) + 1;
  offset += end;
  for (const row of chunk.toString('utf8', 0, end).split('\n')) {
    if (!row) continue;
    let line;
    try {
      line = transcript.upsert(JSON.parse(row));
    } catch {
      continue; // ignore malformed rows just like readTranscript
    }
    if (!line || !liveClients.size) continue;
    const data = `data: ${JSON.stringify(line)}\n\n`;
    for (const res of liveClients) res.write(data);
  }
}
tail();
setInterval(tail, 300);

http
  .createServer((req, res) => {
    if (req.url === '/api/live') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      liveClients.add(res);
      req.on('close', () => liveClients.delete(res));
      return;
    }
    if (req.url === '/api/state') {
      try {
        const body = JSON.stringify(snapshot(dir));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(body);
      } catch {
        return res.writeHead(500).end();
      }
    }
    if (req.url === '/api/transcript') {
      if (req.method !== 'GET') return res.writeHead(405).end();
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host);
      if (!local || !localHost) return res.writeHead(403).end();
      try {
        const body = JSON.stringify(sessionLines(dir));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end(body);
      } catch {
        return res.writeHead(500).end();
      }
    }
    const caption = /^\/api\/window\/(\d{1,16})$/.exec(req.url);
    if (caption) {
      try {
        const body = JSON.stringify(windowLines(dir, Number(caption[1])));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(body);
      } catch (error) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(indexHtml).pipe(res);
      return;
    }
    res.writeHead(404).end();
  })
  .listen(Number(values.port), '127.0.0.1', function () {
    const { address, port } = this.address();
    console.log(`serving ${path.dirname(f.state)} at http://${address}:${port}`);
  });
