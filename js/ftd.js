// Reads over-the-board events from Flipthedisc (flipthedisc.com), read only.
// Flipthedisc has no public API: its pages get their data over a socket.io connection, and this
// asks the same questions its own event pages ask (event info, standings with every round's
// opponents, colours and results). Nothing about you is sent. If Flipthedisc changes this, the
// In tournament page says it could not read the event.

const SOCKET = 'wss://flipthedisc.com/socket.io/?EIO=4&transport=websocket';

// Send socket.io events and wait until every event in `want` has answered (or time runs out).
function ask(calls, want, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const got = {};
    let ws;
    try { ws = new WebSocket(SOCKET); } catch (e) { reject(e); return; }
    const finish = () => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* closed */ }
      if (want.every((e) => got[e])) resolve(got);
      else reject(new Error(Object.keys(got).length ? 'Flipthedisc answered only in part' : 'no answer from Flipthedisc'));
    };
    const timer = setTimeout(finish, timeout);
    ws.onerror = finish;
    ws.onmessage = (m) => {
      const d = String(m.data);
      if (d === '2') { ws.send('3'); return; } // ping
      if (d.startsWith('0')) ws.send('40'); // open: connect
      else if (d.startsWith('40')) for (const c of calls) ws.send('42' + JSON.stringify(c));
      else if (d.startsWith('42')) {
        let msg;
        try { msg = JSON.parse(d.slice(2)); } catch { return; }
        if (want.includes(msg[0]) && !got[msg[0]]) got[msg[0]] = msg.slice(1);
        if (want.every((e) => got[e])) finish();
      }
    };
  });
}

// "https://flipthedisc.com/live/704", "flipthedisc.com/live/704/56028" or "704" -> 704
export function eventId(text) {
  const t = String(text || '').trim();
  const m = t.match(/\/live\/(\d+)/) || t.match(/^(\d+)$/);
  return m ? Number(m[1]) : null;
}

// Events: status 'live', 'upcoming' or 'finished'; newest first.
export async function listEvents(status, limit = 50) {
  const got = await ask([['get-otb-tournaments', '', 0, limit, false, status]], ['otb-tournaments-list']);
  return got['otb-tournaments-list'][0] || [];
}

// One event: { info, standings }. info: name, pairing_system ('Swiss System', 'Dutch System',
// 'Round Robin', …), rounds, current_round, same_country, … standings: one row per player with
// round_results (see pairing.js).
export async function loadEvent(id) {
  const got = await ask([['get-otb-info', id], ['get-standings-otb', id]], ['otb-info', 'new-standings']);
  const info = got['otb-info'][0];
  const standings = got['new-standings'][0];
  if (!info || !Array.isArray(standings)) throw new Error('Flipthedisc sent something unexpected');
  return { info, standings };
}
