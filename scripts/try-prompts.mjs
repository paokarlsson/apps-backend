// Tries the Countess's prompt against the real Claude API with generated
// driving situations, and optionally speaks the lines with ElevenLabs.
//
//   ANTHROPIC_API_KEY=sk-ant-... npm run try-prompts            # 12 lines, text only
//   ANTHROPIC_API_KEY=... npm run try-prompts -- 30              # 30 lines
//   ANTHROPIC_API_KEY=... ELEVENLABS_API_KEY=... VOICE_ID=... npm run try-prompts -- 8 --speak
//                                                                # also saves MP3s in ./out
// Uses the same prompt code as the Worker, so what you hear here is what drivers hear.
import fs from 'node:fs';
import { LIVE_KINDS, buildRequest, cleanLine, factSheet } from '../src/countess.js';

const n = Number(process.argv.find(a => /^\d+$/.test(a)) || 12);
const speak = process.argv.includes('--speak');
const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
const tts = process.env.TTS_MODEL || 'eleven_v4';
if (!process.env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY first.'); process.exit(1); }
if (speak && !(process.env.ELEVENLABS_API_KEY && process.env.VOICE_ID)) { console.error('--speak needs ELEVENLABS_API_KEY and VOICE_ID.'); process.exit(1); }

const pick = a => a[Math.floor(Math.random() * a.length)];
const round = (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d;

/** A believable situation for each kind. */
function situation(kind) {
  const minutes = round(2 + Math.random() * 50, 1);
  const rough = Math.random() < 0.5;
  const trip = {
    movingMin: minutes,
    stoppedMin: round(Math.random() * 6, 1),
    distanceKm: round(minutes * (0.4 + Math.random() * 0.8), 1),
    maxKmh: Math.round(50 + Math.random() * 70),
    avgKmh: Math.round(25 + Math.random() * 50),
    maxBrakeG: round(rough ? 0.3 + Math.random() * 0.25 : 0.1 + Math.random() * 0.12, 2),
    maxAccelG: round(rough ? 0.25 + Math.random() * 0.2 : 0.08 + Math.random() * 0.1, 2),
    maxSideG: round(rough ? 0.35 + Math.random() * 0.2 : 0.1 + Math.random() * 0.15, 2),
    counts: rough ? { hardBrake: 1 + Math.floor(Math.random() * 5), hardAccel: Math.floor(Math.random() * 4), hardCorner: Math.floor(Math.random() * 4) }
      : { hardBrake: 0, hardAccel: 0, hardCorner: 0 },
    styleChanges: pick([[], [], ['wilder'], ['calmer'], ['wilder', 'calmer']]),
  };
  const ev = { hardBrake: [0.3, 0.6], hardAccel: [0.25, 0.45], hardCorner: [0.35, 0.6] }[kind];
  if (ev) trip.counts[kind] = Math.max(1, trip.counts[kind]);
  return {
    kind,
    trip,
    event: ev ? { type: kind, g: round(ev[0] + Math.random() * (ev[1] - ev[0]), 2), kmh: Math.round(20 + Math.random() * 80) } : undefined,
    driverName: pick(['Pär', 'Anna', 'Mikael', 'Sara', undefined]),
    localTime: `${String(Math.floor(Math.random() * 24)).padStart(2, '0')}:${String(Math.floor(Math.random() * 60)).padStart(2, '0')}`,
    tripsBefore: Math.floor(Math.random() * 15),
    tripSeed: Math.floor(Math.random() * 1e6),
  };
}

const kinds = Array.from({ length: n }, (_, i) => LIVE_KINDS[i % LIVE_KINDS.length]);
if (speak) fs.mkdirSync('out', { recursive: true });

for (const [i, kind] of kinds.entries()) {
  const input = situation(kind);
  const f = factSheet(kind, input);
  const t0 = Date.now();
  const res = await fetch(`${process.env.ANTHROPIC_URL || 'https://api.anthropic.com'}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(buildRequest(kind, input, { model })),
  });
  if (!res.ok) { console.error(`${kind}: Claude ${res.status} ${await res.text()}`); continue; }
  const data = await res.json();
  const raw = data.content.filter(b => b.type === 'text').map(b => b.text).join(' ');
  const line = cleanLine(raw, kind);
  const ms = Date.now() - t0;
  const ctx = [
    f.event && `${f.event.gForce} g at ${f.event.speedKmh} km/h`,
    `${f.trip.minutesDriven} min`,
    `brakes ${f.trip.hardBrakes}`,
    f.driversRealName && `name ${f.driversRealName}`,
    f.localTime,
  ].filter(Boolean).join(', ');
  console.log(`\n${String(i + 1).padStart(2)}. ${kind}  (${ctx})  ${ms} ms`);
  console.log(`    ${line ?? '(unusable) ' + raw}`);
  if (speak && line) {
    const a = await fetch(`${process.env.ELEVENLABS_URL || 'https://api.elevenlabs.io'}/v1/text-to-speech/${process.env.VOICE_ID}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: line, model_id: tts }),
    });
    if (a.ok) {
      const file = `out/${String(i + 1).padStart(2, '0')}-${kind}.mp3`;
      fs.writeFileSync(file, Buffer.from(await a.arrayBuffer()));
      console.log(`    → ${file}`);
    } else console.error(`    ElevenLabs ${a.status} ${await a.text()}`);
  }
}
