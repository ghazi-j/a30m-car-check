'use strict';
// A30M frame layout and sub-commands follow the public interoperability notes in
// github.com/v0l/vehiclebench docs/sources/xtool-a30m.md. This code is a fresh implementation.
const $ = id => document.getElementById(id);
const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0').toUpperCase()).join(' ');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LOG = [];
function log(s) {
  LOG.push(((performance.now() / 1000).toFixed(2)) + ' ' + s);
  if (LOG.length > 3000) LOG.splice(100, 500);
  if ($('log')) $('log').textContent = LOG.slice(-150).join('\n');
}

// ---------- frames ----------
function encodeFrame(seq, payload, a = 0x55, b = 0xAA) {
  const n = payload.length, inv = n ^ 0xFFFF;
  const f = [a, b, seq >> 8, seq & 255, n >> 8, n & 255, inv >> 8, inv & 255, ...payload];
  f.push(f.reduce((x, y) => x ^ y, 0));
  return f;
}
class Deframer {
  constructor(a = 0xAA, b = 0x55) { this.buf = []; this.a = a; this.b = b; }
  push(bytes) {
    this.buf.push(...bytes);
    const out = [], q = this.buf;
    for (;;) {
      while (q.length && !(q[0] === this.a && (q.length < 2 || q[1] === this.b))) q.shift();
      if (q.length < 9) return out;
      const n = q[4] << 8 | q[5];
      if ((n ^ (q[6] << 8 | q[7])) !== 0xFFFF || n > 6144) { q.shift(); continue; }
      if (q.length < n + 9) return out;
      const f = q.slice(0, n + 9);
      if (f.reduce((x, y) => x ^ y, 0) !== 0) { q.shift(); continue; }
      q.splice(0, n + 9);
      out.push({ seq: f[2] << 8 | f[3], payload: f.slice(8, 8 + n) });
    }
  }
}
const batch = items => [items.length, ...items.flatMap(i => [i.length >> 8, i.length & 255, ...i])];
function unbatch(p) {
  const out = []; let o = 1;
  for (let k = 0; k < p[0]; k++) {
    if (o + 2 > p.length) break;
    const n = p[o] << 8 | p[o + 1]; o += 2;
    if (n === 0xFFFF || o + n > p.length) break;
    out.push(p.slice(o, o + n)); o += n;
  }
  return out;
}

// ---------- safety: the only things this page can ever send ----------
const OBD_READ = new Set([0x01, 0x02, 0x03, 0x07, 0x09, 0x0A]);
function allowed(i) {
  const c = i[0] << 8 | i[1];
  if (c === 0x60C9 || c === 0x6020 || c === 0x60C0) return i.length === 2;
  if (c === 0x6005) return i.length === 4 && i[2] >= 7 && i[2] <= 9 && i[3] <= 1; // the three plain CAN types
  if (c === 0x6001) return i.length === 4 && i[2] === 0 && i[3] === 0x31; // the one pin choice seen in XTOOL's own app
  if (c === 0x6012) return i.length === 10 && hex(i.slice(2)) === '00 07 A1 20 00 07 A1 20';
  if (c === 0x6002) return i.length === 8 && hex(i.slice(2)) === '00 07 A1 20 00 00';
  if (c === 0x600E) return i.length === 3 && i[2] === 0;
  if (c !== 0x6104) return false;
  const n = i[2] << 8 | i[3], f = i.slice(4, 4 + n), ext = f[0] & 0x80;
  if (i.length !== n + 5 || i[4 + n] > 1) return false;
  const id = ext ? f.slice(1, 5).reduce((a, b) => a * 256 + b, 0) : f[1] << 8 | f[2], d = f.slice(ext ? 5 : 3);
  if (d.length !== 8) return false;
  const functional = id === (ext ? 0x18DB33F1 : 0x7DF);
  const physical = ext ? id >= 0x18DA00F1 && id <= 0x18DAFFF1 && (id & 255) === 0xF1 : id >= 0x7E0 && id <= 0x7E7;
  if (d[0] === 0x30) return physical;
  return (functional || (!ext && id === 0x7E0)) && d[0] >= 1 && d[0] <= 7 && OBD_READ.has(d[1]);
}

// ---------- A30M session ----------
class Vci {
  constructor(link) {
    this.link = link; this.seq = 0; this.df = new Deframer(); this.frames = []; this.wake = null;
    link.ondata = b => {
      log('< ' + hex(b));
      const f = this.df.push(b);
      if (f.length) { this.frames.push(...f); if (this.wake) this.wake(); }
    };
  }
  async next(ms) {
    if (!this.frames.length) await new Promise(r => { const t = setTimeout(r, ms); this.wake = () => { clearTimeout(t); r(); }; });
    this.wake = null;
    return this.frames.shift();
  }
  async send(items) {
    for (const i of items) if (!allowed(i)) throw Error('Blocked: this page only sends read requests');
    const f = encodeFrame(this.seq, batch(items));
    log('> ' + hex(f));
    await this.link.write(Uint8Array.from(f));
  }
  // The dongle answers twice: an acknowledge (payload starts 00), then the data. Setup commands get two acknowledges.
  async run(items, { ms = 2000, setup = false, first = false } = {}) {
    if (!first) this.seq = this.seq + 1 & 0xFFFF;
    this.frames = [];
    await this.send(items);
    const end = performance.now() + ms; let acks = 0;
    while (performance.now() < end) {
      const f = await this.next(Math.max(1, acks && setup ? Math.min(400, end - performance.now()) : end - performance.now()));
      if (!f) { if (setup && acks) return []; continue; }
      if (f.seq !== this.seq) continue;
      if (f.payload[0] === 0) {
        if (f.payload[4]) throw Error(`the A30M does not support this (status ${hex([f.payload[4]])})`);
        if (++acks > 1 && setup) return []; continue;
      }
      const r = unbatch(f.payload);
      if (setup && r.some(x => x[0])) throw Error('The A30M refused the car network setting');
      return r;
    }
    throw Error(acks ? 'The A30M acknowledged but sent no data' : 'No answer from the A30M');
  }
  // A real A30M over iPhone Bluetooth answers the link test with acknowledges only (00 00 02 00 00).
  // The notes say bytes 3 and 4 both zero mean it is alive, so either form counts.
  async hello() {
    let bad = '';
    for (let k = 0; k < 3; k++) {
      this.frames = [];
      await this.send([[0x60, 0xC9]]);
      const end = performance.now() + 1200;
      while (performance.now() < end) {
        const f = await this.next(Math.max(1, end - performance.now()));
        if (!f || f.seq !== this.seq) continue;
        if (f.payload.length >= 5 && f.payload[3] === 0 && f.payload[4] === 0) { await sleep(600); this.frames = []; return; }
        bad = hex(f.payload);
      }
    }
    throw Error(bad ? 'The A30M is not ready: ' + bad : 'No answer from the A30M');
  }
  async volts() { const [r] = await this.run([[0x60, 0x20]]); if (!r || r.length < 2) throw Error('No voltage in the answer'); return (r[0] << 8 | r[1]) / 1000; }
  async firmware() { const [r] = await this.run([[0x60, 0xC0]]); return r && r.length > 3 ? r[2].toString(16) + '.' + r[3].toString(16).padStart(2, '0') : '?'; }
}

// ---------- OBD over CAN ----------
class Obd {
  constructor(vci) { this.v = vci; this.ext = false; this.ctl = 1; this.to = 0x7DF; }
  frame(id, d) {
    d = [...d]; while (d.length < 8) d.push(0);
    const h = this.ext ? [0x88, id >>> 24, id >> 16 & 255, id >> 8 & 255, id & 255] : [8, id >> 8, id & 255];
    const f = [...h, ...d];
    return [0x61, 0x04, 0, f.length, ...f, this.ctl];
  }
  unpack(i) {
    const e = i[0] & 0x80, o = e ? 5 : 3, n = i[0] & 15;
    if (i.length < o + 1 || n < 1 || n > 8) return null;
    const id = e ? i.slice(1, 5).reduce((a, b) => a * 256 + b, 0) : i[1] << 8 | i[2];
    if (this.ext ? !(id >= 0x18DAF100 && id <= 0x18DAF1FF) : !(id >= 0x7E8 && id <= 0x7EF)) return null;
    return { id, d: i.slice(o, o + n) };
  }
  // One request, answers from every control unit that replies: [{id, data}]
  async ask(req, { ms = 1200, all = true, quick = false } = {}) {
    const v = this.v; v.seq = v.seq + 1 & 0xFFFF; v.frames = [];
    await v.send([this.frame(this.ext ? 0x18DB33F1 : this.to, [req.length, ...req])]);
    const parts = new Map(), done = [], sent = new Set([v.seq]);
    let end = performance.now() + ms;
    while (performance.now() < end) {
      const f = await v.next(Math.max(1, end - performance.now()));
      if (!f || !sent.has(f.seq) || f.payload[0] === 0) continue;
      const items = unbatch(f.payload);
      if (quick && !items.length) end = Math.min(end, performance.now() + 120);
      for (const item of items) {
        const c = this.unpack(item); if (!c) { log('# unexpected data from the car side: ' + hex(item)); this.odd = true; if (quick) end = Math.min(end, performance.now() + 250); continue; }
        const { id, d } = c, t = d[0] >> 4; let data = null;
        if (t === 0) data = d.slice(1, 1 + (d[0] & 15));
        else if (t === 1) {
          parts.set(id, { n: (d[0] & 15) << 8 | d[1], b: d.slice(2), s: 1 });
          v.seq = v.seq + 1 & 0xFFFF; sent.add(v.seq);
          const to = this.ext ? (0x18DA00F1 + ((id & 255) << 8)) : id - 8;
          await v.send([this.frame(to, [0x30, 0, 0])]);
          end = performance.now() + ms;
        } else if (t === 2 && parts.has(id)) {
          const p = parts.get(id);
          if ((d[0] & 15) !== p.s) { parts.delete(id); log('! lost part of an answer'); continue; }
          p.s = p.s + 1 & 15; p.b.push(...d.slice(1));
          if (p.b.length >= p.n) { data = p.b.slice(0, p.n); parts.delete(id); }
        }
        if (!data) continue;
        if (data[0] === 0x7F) { if (data[2] === 0x78) end = performance.now() + 5000; continue; }
        if (data[0] !== req[0] + 0x40) continue;
        if (req.length > 1 && data[1] !== req[1]) continue;
        done.push({ id, data });
        if (!all) return done;
        if (!parts.size) end = Math.min(end, performance.now() + 250);
      }
    }
    if (parts.size) throw Error('An answer from the car was cut off');
    return done;
  }
  // Nobody has published settings proven on a car, so try each plausible set until the car answers.
  // Default pins come first because a pin choice stays active in the A30M once sent.
  async open() {
    const set = async (name, item) => { try { await this.v.run([item], { setup: true }); return true; } catch (e) { if (!vci) throw e; log(`! ${name}: ${plain(e)}`); return false; } };
    const fast = [0x60, 0x12, 0, 7, 0xA1, 0x20, 0, 7, 0xA1, 0x20], old = [0x60, 0x02, 0, 7, 0xA1, 0x20, 0, 0], tries = [];
    for (const pins of [0, 1]) for (const flag of [0, 1]) for (const type of [7, 8, 9]) tries.push([type, flag, pins, 'new']);
    for (const type of [7, 8, 9]) tries.push([type, 0, 1, 'old']);
    let any = false, k = 0; this.odd = false;
    for (const [type, flag, pins, speed] of tries) {
      const name = `type ${type} flag ${flag} pins ${pins ? '31' : 'default'} speed ${speed}`;
      status(`Looking for the car, try ${++k} of ${tries.length}…`); log(`# try ${k}: ${name}`);
      if (!await set('network type', [0x60, 5, type, flag])) continue;
      if (pins && !await set('pins', [0x60, 1, 0, 0x31])) continue;
      if (!await set('speed', speed === 'new' ? fast : old)) continue;
      any = true; await set('flow control', [0x60, 0x0E, 0]);
      for (const [ext, to] of [[false, 0x7DF], [false, 0x7E0], ...(flag ? [] : [[true, 0]])]) {
        this.ext = ext; this.to = to;
        const r = await this.ask([1, 0], { ms: 1500, quick: true });
        if (r.length) { log(`# car answered: ${name}, ${ext ? 'long address' : to.toString(16)}, ${r.length} unit(s)`); return; }
      }
    }
    throw Error(!any ? 'The A30M refused the car network settings. Copy the connection log for Claude.' : this.odd ? 'Something answered, but not in the expected form. Copy the connection log for Claude.' : `Tried ${tries.length} settings, but the car did not answer. Copy the connection log for Claude.`);
  }
}
const s8 = a => (a - 128) * 100 / 128;
const PIDS = {
  0x0C: ['Engine speed', 'rpm', d => (d[0] * 256 + d[1]) / 4, 0], 0x05: ['Coolant', '°C', d => d[0] - 40, 0],
  0x42: ['PCM supply', 'V', d => (d[0] * 256 + d[1]) / 1000, 1], 0x04: ['Engine load', '%', d => d[0] / 2.55, 0],
  0x06: ['Short fuel trim, bank 1', '%', d => s8(d[0]), 1], 0x07: ['Long fuel trim, bank 1', '%', d => s8(d[0]), 1],
  0x08: ['Short fuel trim, bank 2', '%', d => s8(d[0]), 1], 0x09: ['Long fuel trim, bank 2', '%', d => s8(d[0]), 1],
  0x0B: ['Intake pressure', 'kPa', d => d[0], 0], 0x0D: ['Speed', 'km/h', d => d[0], 0],
  0x0E: ['Ignition timing', '°', d => d[0] / 2 - 64, 1], 0x0F: ['Intake air', '°C', d => d[0] - 40, 0],
  0x11: ['Throttle', '%', d => d[0] / 2.55, 0], 0x14: ['O2 bank 1 front', 'V', d => d[0] / 200, 2],
  0x15: ['O2 bank 1 rear', 'V', d => d[0] / 200, 2], 0x18: ['O2 bank 2 front', 'V', d => d[0] / 200, 2],
  0x19: ['O2 bank 2 rear', 'V', d => d[0] / 200, 2], 0x21: ['Driven with light on', 'km', d => d[0] * 256 + d[1], 0],
};
const dtc = (a, b) => 'PCBU'[a >> 6] + (a >> 4 & 3) + (a & 15).toString(16).toUpperCase() + b.toString(16).padStart(2, '0').toUpperCase();
const DTC = {
  P0107: 'Intake pressure sensor signal low', P0108: 'Intake pressure sensor signal high', P0112: 'Intake air temperature signal low', P0113: 'Intake air temperature signal high',
  P0116: 'Coolant temperature sensor out of range', P0117: 'Coolant temperature signal low', P0118: 'Coolant temperature signal high', P0121: 'Throttle position sensor A out of range', P0122: 'Throttle position sensor A signal low', P0123: 'Throttle position sensor A signal high',
  P0125: 'Coolant too cold for normal fuel control', P0128: 'Engine warms up too slowly, often the thermostat', P0171: 'Mixture too lean, bank 1', P0172: 'Mixture too rich, bank 1', P0174: 'Mixture too lean, bank 2', P0175: 'Mixture too rich, bank 2',
  P0221: 'Throttle position sensor B out of range', P0222: 'Throttle position sensor B signal low', P0223: 'Throttle position sensor B signal high', P0300: 'Misfire on several cylinders', P0335: 'Crankshaft sensor circuit', P0340: 'Camshaft sensor circuit',
  P0420: 'Catalytic converter weak, bank 1', P0430: 'Catalytic converter weak, bank 2', P0440: 'Fuel vapour system fault', P0441: 'Fuel vapour purge flow wrong', P0442: 'Small fuel vapour leak', P0455: 'Large fuel vapour leak, often the fuel cap', P0456: 'Very small fuel vapour leak',
  P0480: 'Cooling fan 1 circuit', P0481: 'Cooling fan 2 circuit', P0505: 'Idle control fault', P0506: 'Idle too low', P0507: 'Idle too high', P0513: 'Wrong immobiliser key', P0521: 'Oil pressure sensor out of range', P0522: 'Oil pressure signal low', P0523: 'Oil pressure signal high',
  P0562: 'Battery voltage low', P0563: 'Battery voltage high', P0600: 'PCM internal communication', P0601: 'PCM memory checksum error', P0602: 'PCM not programmed', P0604: 'PCM memory (RAM) error', P0605: 'PCM memory (ROM) error', P0606: 'PCM processor fault', P0607: 'PCM performance fault',
  P0622: 'Alternator field control circuit', P0627: 'Fuel pump relay circuit', P0633: 'Key not programmed in the PCM', P0641: 'Sensor 5 volt supply A', P0651: 'Sensor 5 volt supply B', P0688: 'Main engine relay sense circuit', P0700: 'Gearbox computer has stored a fault',
  P2111: 'Electronic throttle stuck open', P2112: 'Electronic throttle stuck closed', P2118: 'Electronic throttle motor current', P2135: 'Throttle sensors disagree', P2138: 'Accelerator pedal sensors disagree', P3400: 'Cylinder shut-off (MDS) system, bank 1',
  U0100: 'Lost contact with the engine computer', U0101: 'Lost contact with the gearbox computer', U0121: 'Lost contact with the ABS computer', U0140: 'Lost contact with the body computer',
};
for (let c = 1; c <= 8; c++) { DTC['P030' + c] = 'Misfire on cylinder ' + c; DTC['P020' + c] = 'Injector circuit, cylinder ' + c; DTC['P035' + c] = 'Ignition coil circuit, cylinder ' + c; }
for (const [k, c] of Object.entries({ P3401: 1, P3425: 4, P3441: 6, P3449: 7 })) DTC[k] = 'Cylinder shut-off (MDS) solenoid circuit, cylinder ' + c;
const PCM = /^(P060[0-7]|P0641|P0651|P0688|U0100)$/;

// ---------- app state ----------
const fresh = () => ({ demo: false, volts: null, fw: null, codes: null, now: {}, stat: {}, vin: null, mil: null, freeze: null, notes: [], pids: [] });
let S = fresh(), vci = null, obd = null, link = null, liveOn = false, busy = false;

function findings() {
  const o = [], add = (lvl, t, d) => o.push([lvl, t, d]);
  const n = p => S.now[p], rpm = n(0x0C), run = rpm > 400, v = S.volts;
  if (v != null) {
    if (rpm == null) { if (v < 12.2) add('high', `Battery reads ${v.toFixed(1)} V`, 'Low if the engine is off. Charge and test the battery before trusting other codes.'); else if (v > 15.2) add('high', `Voltage is ${v.toFixed(1)} V`, 'Too high. Have the alternator checked.'); }
    else if (run && v < 13.2) add('high', `Charging looks weak: ${v.toFixed(1)} V with the engine running`, 'Check the alternator, belt, battery terminals and grounds. Low voltage can cause many false codes.');
    else if (run && v > 15.2) add('high', `Charging too high: ${v.toFixed(1)} V`, 'Have the alternator and its control checked soon. This can damage electronics.');
    else if (!run && v < 12.2) add('high', `Battery weak: ${v.toFixed(1)} V with the engine off`, 'Charge and load-test it first.');
  }
  if (n(5) > 112) add('high', `Engine very hot: ${n(5)} °C`, 'Stop the engine and let it cool. Do not open the radiator cap while hot.');
  for (const [b, s, l] of [[1, 6, 7], [2, 8, 9]]) if (run && n(5) > 70 && n(l) != null) {
    const t = (n(s) || 0) + n(l);
    if (t > 15) add('mid', `Bank ${b} runs lean (${t.toFixed(0)}% extra fuel)`, 'Look for a vacuum leak, low fuel pressure or an exhaust leak.');
    if (t < -15) add('mid', `Bank ${b} runs rich (${t.toFixed(0)}%)`, 'Look for a leaking injector, high fuel pressure or a bad sensor.');
  }
  const cs = S.codes ? [...new Set(S.codes.map(c => c.code))] : [], pc = cs.filter(c => PCM.test(c)), mis = cs.filter(c => /^P030[0-8]$/.test(c));
  if (mis.length) add('high', 'Misfire recorded', 'If the engine light flashes, stop driving: it can destroy the catalytic converter. Listen for ticking, a sign of HEMI lifter wear.');
  if (pc.length) add('high', `Possible PCM or supply fault (${pc.join(', ')})`, 'Test battery, grounds and the sensor 5 volt supply before replacing the PCM.');
  else if (S.codes) add('good', 'No engine computer (PCM) self-fault codes', 'This does not fully rule out a PCM problem.');
  if (cs.length >= 5) add('mid', `${cs.length} different codes together`, 'Many codes at once often share one cause, such as power or a ground.');
  if (S.codes && !cs.length) add('good', 'No engine codes reported', 'ABS, airbag and body systems are not covered here.');
  return o;
}
function li(cls, a, b) { const e = document.createElement('li'), h = document.createElement('b'), s = document.createElement('span'); e.className = cls; h.textContent = a; s.textContent = b; e.append(h, s); return e; }
function draw() {
  $('result').hidden = !S.on; $('sim').hidden = !S.demo;
  const g = [['Battery at socket', S.volts == null ? '–' : S.volts.toFixed(2) + ' V']];
  for (const p of S.pids) if (S.now[p] != null) g.push([PIDS[p][0], S.now[p].toFixed(PIDS[p][3]) + ' ' + PIDS[p][1]]);
  $('gauges').replaceChildren(...g.map(([k, v]) => { const d = document.createElement('div'), b = document.createElement('b'), s = document.createElement('span'); s.textContent = k; b.textContent = v; d.append(s, b); return d; }));
  const f = findings(); $('finds').replaceChildren(...(f.length ? f.map(x => li(x[0], x[1], x[2])) : [li('', 'Nothing flagged yet', 'Read the car, then start live data with the engine running.')]));
  if (S.codes) $('codes').replaceChildren(...(S.codes.length ? S.codes.map(c => li('', c.code + ' · ' + c.kind, (DTC[c.code] || 'Not in my list. Send the report to Claude.') + ' (' + c.unit + ')')) : [li('good', 'None reported', '')]));
}
function report() {
  const L = [S.demo ? '*** SIMULATED CAR, NOT REAL ***' : 'A30M car check report', new Date().toString().slice(0, 21)];
  L.push('Battery at socket: ' + (S.volts == null ? '?' : S.volts.toFixed(2) + ' V'), 'A30M firmware: ' + (S.fw || '?'), 'VIN (serial removed): ' + (S.vin ? S.vin.slice(0, 11) + '******' : 'not read'), 'Engine light: ' + (S.mil == null ? '?' : S.mil ? 'ON' : 'off'), '', 'Codes:');
  L.push(...(S.codes ? S.codes.length ? S.codes.map(c => `${c.code} ${c.kind} ${c.unit} - ${DTC[c.code] || 'unknown'}`) : ['none reported'] : ['not read']));
  if (S.freeze) L.push('', 'Freeze frame: ' + S.freeze);
  if (S.notes.length) L.push('', 'Not completed:', ...S.notes);
  L.push('', 'Readings (last / min / avg / max / samples):');
  for (const p of S.pids) { const s = S.stat[p], d = PIDS[p]; if (s) L.push(`${d[0]} ${d[1]}: ${S.now[p].toFixed(d[3])} / ${s.lo.toFixed(d[3])} / ${(s.sum / s.n).toFixed(d[3])} / ${s.hi.toFixed(d[3])} / ${s.n}`); }
  L.push('', 'Findings:', ...findings().map(f => '- ' + f[1]));
  return L.join('\n') + '\n\nConnection log, first and last lines:\n' + cleanLog([...LOG.slice(0, 60), '...', ...LOG.slice(Math.max(60, LOG.length - 60))]);
}
// The VIN and dongle addresses travel in raw frames, so those lines are left out of anything copied.
const cleanLog = a => a.filter(l => !l.includes('~')).join('\n');
function status(t, bad) { $('status').textContent = t; $('status').className = bad ? 'bad' : ''; log('# ' + t); }
function buttons() {
  const on = !!vci; $('connect').disabled = $('demo').disabled = on || busy; $('scan').disabled = !on || busy || liveOn;
  $('live').disabled = !obd || (busy && !liveOn); $('live').textContent = liveOn ? 'Stop live data' : 'Start live data'; $('stop').hidden = !on;
}
async function guard(fn) {
  if (busy) return; busy = true; buttons();
  try { await fn(); } catch (e) { status(plain(e), true); } finally { busy = false; buttons(); draw(); }
}
async function privately(fn) { const a = LOG.length; try { return await fn(); } finally { for (let i = Math.min(a, LOG.length); i < LOG.length; i++) if (/ [<>] /.test(LOG[i])) LOG[i] += ' ~'; } }

async function start(l, demo) {
  S = fresh(); S.demo = demo; link = l; const v = new Vci(l);
  l.onclose = () => { if (link !== l) return; vci = obd = link = null; liveOn = false; status('The A30M disconnected.', true); buttons(); };
  try { await v.hello(); } catch (e) { link = null; l.close(); throw e; }
  vci = v; await readVolts(2);
  try { S.fw = await v.firmware(); } catch (e) { if (!vci) throw e; log('! firmware: ' + plain(e)); }
  S.on = true;
  status((demo ? 'Simulated A30M' : 'A30M') + (S.volts != null ? ` connected. Battery ${S.volts.toFixed(2)} V.` : ' connected, but it did not give the battery voltage.') + ' Now press "Read the car".');
}
// Voltage is a nice-to-have: if the A30M will not give it, carry on without it.
async function readVolts(tries) {
  if (S.noVolts) return;
  for (let k = 0; k < tries; k++) try { S.volts = await vci.volts(); return; } catch (e) { if (!vci) throw e; log('! voltage: ' + plain(e)); }
  S.volts = null; S.noVolts = true;
}
const unit = id => ({ 0x7E8: 'engine', 0x7E9: 'gearbox', 0x18DAF110: 'engine', 0x18DAF118: 'gearbox' })[id] || 'unit ' + id.toString(16).toUpperCase();
async function step(name, fn) { try { return await fn(); } catch (e) { if (!vci) throw e; S.notes.push(name + ': ' + e.message); log('! ' + name + ': ' + e.message); } }
const engine = r => r.find(x => x.id === 0x7E8 || x.id === 0x18DAF110) || r[0];
async function scan() {
  status('Talking to the car…'); S.notes = [];
  if (!obd) { const o = new Obd(vci); await o.open(); obd = o; }
  const have = new Set();
  for (const base of [0, 0x20, 0x40]) {
    if (base && !have.has(base)) break;
    const r = await step('supported readings', () => obd.ask([1, base])); const e = r && engine(r); if (!e) break;
    for (let i = 0; i < 32; i++) if (e.data[2 + (i >> 3)] & 0x80 >> (i & 7)) have.add(base + i + 1);
  }
  S.pids = Object.keys(PIDS).map(Number).filter(p => have.has(p)).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  const m = await step('engine light', () => obd.ask([1, 1])); if (m && m.length) S.mil = m.some(x => x.data[2] & 0x80);
  status('Reading fault codes…');
  const codes = []; let answered = false;
  for (const [mode, kind] of [[3, 'stored'], [7, 'pending'], [0x0A, 'permanent']]) {
    const r = await step(kind + ' codes', () => obd.ask([mode])); if (!r) continue;
    if (!r.length) { S.notes.push(kind + ' codes: no answer' + (mode === 10 ? ' (normal on a 2006 car)' : '')); continue; }
    if (mode === 3) answered = true;
    for (const { id, data } of r) for (let i = 2; i + 1 < data.length; i += 2) if (data[i] || data[i + 1]) codes.push({ code: dtc(data[i], data[i + 1]), kind, unit: unit(id) });
  }
  if (answered || codes.length) S.codes = codes;
  const fz = await step('freeze frame', async () => {
    const r = engine(await obd.ask([2, 2, 0])); if (!r || !(r.data[3] || r.data[4])) return null;
    const t = [dtc(r.data[3], r.data[4])];
    for (const p of [0x0C, 0x05, 0x04, 0x0D]) { const x = engine(await obd.ask([2, p, 0])); if (x && x.data.length > 3) t.push(PIDS[p][0] + ' ' + PIDS[p][2](x.data.slice(3)).toFixed(0) + ' ' + PIDS[p][1]); }
    return t.join(', ');
  }); S.freeze = fz || null;
  await step('VIN', () => privately(async () => { const r = engine(await obd.ask([9, 2], { ms: 2000 })); if (r) S.vin = String.fromCharCode(...r.data.slice(3)).replace(/[^A-Z0-9]/g, ''); }));
  await sample();
  status(S.codes ? `Finished: ${S.codes.length} code entries. ${S.notes.length ? 'Some items could not be read; see the report.' : ''}` : 'The car answered, but fault codes could not be read. Copy the report for Claude.', !S.codes);
}
const ORDER = [0x0C, 0x05, 0x42, 0x04, 6, 7, 8, 9, 0x0B, 0x11, 0x0E, 0x0F, 0x14, 0x15, 0x18, 0x19, 0x0D, 0x21];
let misses = 0;
async function sample() {
  await readVolts(2); let got = 0;
  for (const p of S.pids) {
    if (!obd) return;
    const r = await obd.ask([1, p], { ms: 500, all: false }); if (!r.length) continue;
    const x = PIDS[p][2](r[0].data.slice(2)); if (!isFinite(x)) continue; got++;
    S.now[p] = x; const s = S.stat[p] ||= { lo: x, hi: x, sum: 0, n: 0 };
    s.lo = Math.min(s.lo, x); s.hi = Math.max(s.hi, x); s.sum += x; s.n++;
  }
  misses = got || !S.pids.length ? 0 : misses + 1; draw();
}

// ---------- Bluetooth ----------
// Bluefy on iPhone rejects short numeric IDs with a bare "2" and mishandles name filters, so: full IDs, no filters.
const full = x => x.length > 4 ? x : '0000' + x + '-0000-1000-8000-00805f9b34fb';
const same = (uuid, x) => { const u = String(uuid).toLowerCase(); return u === x || u === full(x); };
// Exact data channels only: service -> [send, receive]. ffff is what a real A30M showed on iPhone; fee7 is from the notes.
// Never write to anything else: other channels can hold the Bluetooth chip's own settings.
const LAYOUT = { ffff: ['fff2', 'fff1'], fee7: ['36f5', '36f6'], fff0: ['fff2', 'fff1'], ff00: ['ff02', 'ff01'], '18f0': ['2af1', '2af0'] };
const SERVICES = Object.keys(LAYOUT);
const plain = e => e && e.message ? e.message : String(e);
class Ble {
  async open() {
    if (!navigator.bluetooth) throw Error('This browser cannot use Bluetooth. On iPhone, open this page in the free Bluefy app.');
    const t = performance.now(); let dev;
    try { dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES.map(full) }); }
    catch (e) {
      log(`! device list closed after ${Math.round(performance.now() - t)} ms: ${e && e.name || typeof e} ${plain(e)}`);
      if (performance.now() - t > 400) throw Error('No device chosen. Tap Connect again and pick the one starting with A30M.');
      try { dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true }); }
      catch (e2) { log(`! second try: ${e2 && e2.name || typeof e2} ${plain(e2)}`); throw Error('No device list or no device chosen. In iPhone Settings, allow Bluetooth for Bluefy, then try again.'); }
    }
    log('# device type ' + (dev.name || 'no name').split('-')[0]); this.dev = dev;
    dev.addEventListener('gattserverdisconnected', () => this.onclose && this.onclose());
    try {
      const found = await this.discover(await dev.gatt.connect());
      if (!found.length) throw Error('Connected to the A30M, but iPhone did not show its services. Copy the connection log for Claude.');
      if (!/^(A30|ZJD|ZB)/i.test(dev.name || '')) throw Error('That device is not an A30M. Tap Connect again and pick the one starting with A30M.');
      const pairs = this.pairs(found);
      if (!pairs.length) throw Error('Connected to the A30M, but no usable data channel. Copy the connection log for Claude.');
      for (const p of pairs) {
        log(`# trying channel ${p.name}`);
        try { await this.use(p); await new Vci(this).hello(); log('# channel works'); return this; }
        catch (e) { log(`! channel ${p.name}: ${plain(e)}`); }
      }
      throw Error('Connected to the A30M, but it did not reply. Copy the connection log for Claude.');
    } catch (e) { this.close(); throw e; }
  }
  // Bluefy's service lookups are unreliable, so ask in several ways and keep whatever comes back.
  async discover(gatt) {
    const seen = new Map(), keep = async (sv, how, asked) => {
      const u = String(sv.uuid || asked).toLowerCase(); if (seen.has(u)) return;
      try {
        const cs = Array.from(await sv.getCharacteristics()); seen.set(u, { u, cs });
        log(`# service ${u} (${how})`);
        for (const c of cs) log(`#   ${String(c.uuid).toLowerCase()} ${['read', 'notify', 'indicate', 'write', 'writeWithoutResponse'].filter(k => c.properties && c.properties[k]).join(' ')}`);
      } catch (e) { log(`! service ${u} characteristics: ${plain(e)}`); }
    };
    for (const wait of [300, 1500]) {
      await sleep(wait); log(`# looking for services, connected: ${gatt.connected}`);
      try { const all = Array.from(await gatt.getPrimaryServices()); log(`# full list: ${all.length} service(s)`); for (const sv of all) await keep(sv, 'list'); } catch (e) { log(`# full list: ${plain(e)}`); }
      if (!this.pairs([...seen.values()]).length) for (const x of SERVICES) try { await keep(await gatt.getPrimaryService(full(x)), 'direct', x); } catch { }
      if (this.pairs([...seen.values()]).length) break;
    }
    return [...seen.values()];
  }
  pairs(found) {
    const out = [];
    for (const [x, [ws, ns]] of Object.entries(LAYOUT)) for (const { u, cs } of found) if (same(u, x)) {
      const w = cs.find(c => same(c.uuid, ws)), n = cs.find(c => same(c.uuid, ns)); if (!w || !n) continue;
      const p = w.properties || {}, modes = [p.write && 'ack', p.writeWithoutResponse && 'fast'].filter(Boolean);
      for (const mode of modes.length ? modes : ['ack']) out.push({ name: `${x} ${ws}/${ns} ${mode}`, w, n, mode });
    }
    return out;
  }
  async use({ w, n, mode }) {
    this.w = w; this.mode = mode;
    if (this.n === n) return;
    this.n = n;
    n.addEventListener('characteristicvaluechanged', e => { if (this.n !== n) return; const v = e.target.value; this.ondata && this.ondata(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength))); });
    await n.startNotifications();
  }
  async write(b) {
    const ack = this.mode !== 'fast';
    for (let i = 0; i < b.length; i += 20) {
      const c = b.slice(i, i + 20);
      if (ack) await (this.w.writeValueWithResponse ? this.w.writeValueWithResponse(c) : this.w.writeValue(c));
      else { await (this.w.writeValueWithoutResponse ? this.w.writeValueWithoutResponse(c) : this.w.writeValue(c)); await sleep(8); }
    }
  }
  close() { try { this.dev && this.dev.gatt.disconnect(); } catch { } }
}

// ---------- simulated A30M and car ----------
class Sim {
  constructor() { this.df = new Deframer(0x55, 0xAA); this.t0 = performance.now(); this.rest = {}; }
  async write(b) { for (const f of this.df.push(b)) this.handle(f); }
  close() { this.dead = true; }
  out(seq, payload, ms) { setTimeout(() => { if (this.dead) return; const f = encodeFrame(seq, payload, 0xAA, 0x55); for (let i = 0; i < f.length; i += 20) this.ondata(Uint8Array.from(f.slice(i, i + 20))); }, ms); }
  handle({ seq, payload }) {
    const items = unbatch(payload), c = items[0][0] << 8 | items[0][1], ack = [0, 0, 2, 0, 0];
    this.out(seq, ack, 3);
    if (c === 0x60C9) return this.out(seq, batch([[0, 0]]), 8);
    if (c === 0x6020) { const v = 12850 + Math.round(60 * Math.sin(performance.now() / 900)); return this.out(seq, batch([[v >> 8, v & 255]]), 8); }
    if (c === 0x60C0) return this.out(seq, batch([[0x77, 0x10, 0x27, 0x80]]), 8);
    if ([0x6005, 0x6001, 0x6012, 0x6002, 0x600E].includes(c)) return this.out(seq, ack, 8);
    if (c !== 0x6104) return;
    const f = items[0].slice(4, -1), id = f[1] << 8 | f[2], d = f.slice(3), can = (i, x) => { x = [...x]; while (x.length < 8) x.push(0); return [8, i >> 8, i & 255, ...x]; };
    if (f[0] & 0x80) return;
    if (d[0] === 0x30) { const r = this.rest[id + 8]; delete this.rest[id + 8]; if (r) r.forEach((x, k) => this.out(seq, batch([can(id + 8, x)]), 10 + k * 6)); return; }
    const res = [];
    for (const [i, r] of this.car(d.slice(1, 1 + d[0]))) {
      if (r.length < 8) { res.push(can(i, [r.length, ...r])); continue; }
      res.push(can(i, [0x10 | r.length >> 8, r.length & 255, ...r.slice(0, 6)])); const q = []; let s = 1;
      for (let o = 6; o < r.length; o += 7) q.push([0x20 | s++ & 15, ...r.slice(o, o + 7)]);
      this.rest[i] = q;
    }
    if (res.length) this.out(seq, batch(res), 14);
  }
  car(q) {
    const t = (performance.now() - this.t0) / 1000, w = Math.sin(t * 2.1), rpm = Math.round((690 + 55 * w + 30 * Math.sin(t * 7)) * 4);
    const P = { 0: [0xBF, 0xBE, 0xB9, 0x93], 0x20: [0x80, 0, 0, 1], 0x40: [0x40, 0, 0, 0], 1: [0x86, 7, 0xE5, 0], 4: [66], 5: [Math.min(132, 118 + t / 3) | 0], 6: [138 + 3 * w | 0], 7: [146], 8: [130], 9: [133], 0xB: [44], 0xC: [rpm >> 8, rpm & 255], 0xD: [0], 0xE: [150 + 4 * w | 0], 0xF: [84], 0x11: [40], 0x14: [90 + 70 * w | 0, 128], 0x15: [130, 255], 0x18: [90 - 70 * w | 0, 128], 0x19: [126, 255], 0x21: [1, 0x40], 0x42: [0x31, 0xCE] };
    const [m, p] = q;
    if (m === 1) return P[p] ? p ? [[0x7E8, [0x41, p, ...P[p]]]] : [[0x7E8, [0x41, 0, ...P[0]]], [0x7E9, [0x41, 0, 0x80, 0, 0, 0]]] : [];
    if (m === 2) return p === 2 ? [[0x7E8, [0x42, 2, 0, 3, 7]]] : P[p] ? [[0x7E8, [0x42, p, 0, ...P[p]]]] : [];
    if (m === 3) return [[0x7E8, [0x43, 5, 3, 0, 3, 7, 1, 0x71, 5, 0x62, 6, 0x22]], [0x7E9, [0x43, 0]]];
    if (m === 7) return [[0x7E8, [0x47, 1, 0x34, 0x49]]];
    if (m === 9 && p === 2) return [[0x7E8, [0x49, 2, 1, ...[...'SIMULATEDCAR00000'].map(x => x.charCodeAt(0))]]];
    return [[0x7E8, [0x7F, m, 0x11]]];
  }
}

// ---------- buttons ----------
async function copy(text) { $('report').value = text; try { await navigator.clipboard.writeText(text); status('Copied. Paste it into the chat with Claude.'); } catch { $('result').hidden = false; $('report').hidden = false; $('report').select(); status('Select all the text in the box and copy it.'); } }
const connect = () => guard(async () => { status('Choose the device starting with A30M…'); const b = new Ble(); await b.open(); status('Connected by Bluetooth. Checking the A30M…'); await start(b, false); });
$('connect').onclick = connect;
$('demo').onclick = () => guard(() => start(new Sim(), true));
$('scan').onclick = () => guard(scan);
$('live').onclick = () => {
  if (liveOn) { liveOn = false; return; }
  guard(async () => { liveOn = true; misses = 0; buttons(); status('Live. Keep this page open, stay parked.'); try { while (liveOn && obd) { await sample(); if (misses >= 3) throw Error('The car stopped answering. Check the ignition is on.'); } if (vci) status('Live data stopped. Copy the report for Claude.'); } finally { liveOn = false; } });
};
$('stop').onclick = async () => { liveOn = false; const l = link; link = vci = obd = null; if (l) l.close(); await sleep(50); status('Disconnected.'); buttons(); };
$('copy').onclick = () => copy(report());
$('copylog').onclick = () => copy(cleanLog(LOG));
log('# app version 7');
buttons();
