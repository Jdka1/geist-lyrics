// Turns newline-delimited JSON emitted by the macOS bridge into local API updates.
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  try {
    const response = await fetch('http://127.0.0.1:8787/api/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
    if (!response.ok) console.error(await response.text());
  } catch (error) { console.error(`GΞIST server unavailable: ${error.message}`); }
}
