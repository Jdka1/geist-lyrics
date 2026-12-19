// Turns newline-delimited JSON emitted by the macOS bridge (deck state) or the
// audio helper (lines starting {"type":"audio") into local API updates.
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  try {
    const path = line.startsWith('{"type":"audio"') ? '/api/audio' : '/api/state';
    const response = await fetch(`http://127.0.0.1:8787${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
    if (!response.ok) console.error(await response.text());
  } catch (error) { console.error(`GΞIST server unavailable: ${error.message}`); }
}
