'use strict';
// A small parser for server-sent events, the format in which the DevPilot dashboard pushes its overview.

/** Returns a function that takes text chunks and calls onData with the data of each complete event. Events over `max` characters are dropped. */
function sseParser(onData, { max = 8 * 1024 * 1024 } = {}) {
  let buf = ''; let data = []; let size = 0; let skip = false;
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') { if (data.length && !skip) onData(data.join('\n')); data = []; size = 0; skip = false; continue; }
      if (line.startsWith(':')) continue;
      if (line.startsWith('data:')) { const v = line.slice(line[5] === ' ' ? 6 : 5); size += v.length; if (size > max) { skip = true; data = []; } else if (!skip) data.push(v); }
    }
    if (buf.length > max) { buf = ''; skip = true; }
  };
}

module.exports = { sseParser };
