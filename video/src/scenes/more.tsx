import React from 'react';
import {useCurrentFrame} from 'remotion';
import {
  Abs, Beam, Browser, Button, Chip, Command, Cursor, Experimental, FileCard, Icon, Line, Logo, Node, QR, Terminal, ramp, typed, useBox, useSprings,
} from '../kit';
import {C, MONO, SANS} from '../theme';

/** 17. Drop a file in the Send tab, get a QR code. */
export const BrowserSendVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const drag = s(10, {damping: 22, stiffness: 60});
  const dropped = frame >= 42;
  const open = s(50, {damping: 14});
  const x = w + 60 + (w / 2 - 190 - (w + 60)) * drag;
  const y = h - 60 + (h * 0.55 - (h - 60)) * drag;
  const qr = Math.min(470, h - 420);
  return (
    <>
      <Browser w={w} h={h}>
        <div style={{display: 'flex', gap: 44, alignItems: 'center', padding: '26px 40px 0', fontSize: 34, fontWeight: 600}}>
          <span style={{color: C.muted}}>Receive File</span>
          <span style={{color: C.accent, borderBottom: `4px solid ${C.accent}`, paddingBottom: 10}}>Send File</span>
          <Experimental />
        </div>
        {!dropped || open < 0.15 ? (
          <div style={{position: 'absolute', left: 40, right: 40, top: 130, bottom: 40, borderRadius: 32, border: `4px dashed ${drag > 0.8 ? C.accent : C.lineHi}`, background: drag > 0.8 ? '#9fe8ff14' : 'transparent', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 26, paddingTop: 70, boxSizing: 'border-box'}}>
            <Icon name="upload" size={110} color={C.accent} />
            <span style={{fontWeight: 650, fontSize: 46, color: C.hi}}>Drag and drop a file here</span>
          </div>
        ) : (
          <div style={{position: 'absolute', left: 40, right: 40, top: 120, bottom: 30, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 26, justifyContent: 'center'}}>
            <div style={{scale: String(0.6 + 0.4 * open), opacity: Math.min(1, open * 1.5)}}><QR size={qr} reveal={ramp(frame, 50, 74)} /></div>
            <span style={{fontWeight: 650, fontSize: 44, color: C.hi, opacity: s(62)}}>Sharing link ready</span>
            <div style={{display: 'flex', width: '100%', gap: 16, opacity: s(66)}}>
              <span style={{flex: 1, fontFamily: MONO, fontSize: 30, color: C.soft, border: `2px solid ${C.lineHi}`, borderRadius: 16, padding: '18px 24px', background: C.surface, whiteSpace: 'nowrap', overflow: 'hidden'}}>https://…/?s=91be#k=…</span>
              <Button size={30} press={ramp(frame, 80, 84) * (1 - ramp(frame, 84, 90))} glow={ramp(frame, 82, 86)}>{frame > 84 ? 'Copied!' : 'Copy'}</Button>
            </div>
          </div>
        )}
      </Browser>
      {!dropped ? (
        <>
          <Abs x={x} y={y} style={{rotate: '-4deg'}}><FileCard name="slides.pdf" meta="8.2 MB" size={38} /></Abs>
          <Cursor x={x + 250} y={y + 80} />
        </>
      ) : null}
    </>
  );
};

const LOGS: [string, 'info' | 'warn' | 'error'][] = [
  ['server listening on :8080', 'info'],
  ['GET /health 200', 'info'],
  ['cache miss, reloading', 'warn'],
  ['GET /users 200', 'info'],
  ['db timeout, retrying', 'error'],
  ['POST /login 200', 'info'],
  ['GET /orders 200', 'info'],
  ['payment failed', 'error'],
  ['queue is 80% full', 'warn'],
  ['GET /health 200', 'info'],
  ['worker 3 restarted', 'warn'],
  ['upload failed', 'error'],
];

/** 18. Piped output shows up in the live viewer, then gets filtered. */
export const LogsVisual: React.FC = () => {
  const {w, h} = useBox();
  const frame = useCurrentFrame();
  const s = useSprings();
  const count = Math.floor(ramp(frame, 26, 62, 0, LOGS.length));
  const query = typed('error', frame, 66, 0.6);
  const viewH = h - 220;
  const rows = Math.floor((viewH - 230) / 60);
  const shown = LOGS.slice(0, count).map((l, i) => ({text: l[0], level: l[1], i})).filter((l) => query.length < 5 || l.level === 'error').slice(-rows);
  const color = {info: C.ok, warn: C.warn, error: C.bad};
  const act = (at: number) => ramp(frame, at, at + 4) * (1 - ramp(frame, at + 10, at + 16));
  return (
    <>
      <Terminal w={w} h={176} size={40}><Command at={4} text="cat app.log | beam" /></Terminal>
      <Abs x={0} y={210} w={w} h={viewH}>
        <div style={{height: '100%', boxSizing: 'border-box', borderRadius: 26, overflow: 'hidden', background: '#05080b', border: `2px solid ${C.lineHi}`, opacity: s(14), translate: `0 ${(1 - s(14)) * 60}px`}}>
          <div style={{background: C.surface2, borderBottom: `2px solid ${C.line}`, padding: '20px 26px', display: 'flex', alignItems: 'center', gap: 18}}>
            <span style={{width: 20, height: 20, borderRadius: 20, background: C.ok, boxShadow: `0 0 18px ${C.ok}`, opacity: 0.5 + 0.5 * Math.sin(frame / 4)}} />
            <span style={{fontFamily: SANS, fontWeight: 650, fontSize: 34, color: C.hi, flex: 1}}>Live Terminal Stream</span>
            <Experimental size={24} />
          </div>
          <div style={{padding: '18px 26px', display: 'flex', gap: 14, alignItems: 'center', borderBottom: `2px solid ${C.line}`}}>
            <span style={{flex: 1, fontFamily: MONO, fontSize: 31, padding: '10px 20px', borderRadius: 14, background: C.surface, border: `2px solid ${query ? C.accent : C.lineHi}`, color: query ? C.hi : C.muted}}>{query || 'Filter...'}</span>
            {(['Pause', 'Copy', 'Save'] as const).map((b, i) => {
              const a = act(80 + i * 7);
              return <span key={b} style={{fontFamily: MONO, fontSize: 31, padding: '10px 18px', borderRadius: 14, border: `2px solid ${a > 0.3 ? C.accent : C.lineHi}`, color: a > 0.3 ? C.accent : C.text, background: C.surface, scale: String(1 + a * 0.08)}}>{b}</span>;
            })}
          </div>
          <div style={{padding: '16px 26px', fontFamily: MONO, fontSize: 36, lineHeight: '60px', whiteSpace: 'pre'}}>
            {shown.map((l) => (
              <div key={l.i} style={{color: C.text}}><span style={{color: color[l.level], fontWeight: 600}}>{l.level.toUpperCase().padEnd(6)}</span>{l.text}</div>
            ))}
          </div>
        </div>
      </Abs>
    </>
  );
};

/** 19. The beam runs the other way. */
export const BackVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const go = s(34, {damping: 24, stiffness: 50});
  const done = s(70, {damping: 11});
  const y = 170;
  const len = w - 460;
  return (
    <>
      <Abs x={110} y={y} center><Node icon={done > 0.3 ? 'check' : 'laptop'} size={200} tone={done > 0.3 ? 'accent' : 'solid'} pop={s(2) * (1 + 0.1 * Math.sin(Math.min(1, done) * Math.PI))} /></Abs>
      <Abs x={230} y={y - 7}><Beam reverse length={len} thick={14} p={go} packets={frame > 40 && frame < 74 ? 3 : 0} /></Abs>
      <Abs x={w - 110} y={y} center><Node icon="phone" size={200} pop={s(5)} /></Abs>
      <Abs x={w - 330 - go * (len - 270)} y={y} center style={{opacity: s(26) * (1 - ramp(frame, 66, 72))}}><Photo2 /></Abs>
      <Abs x={0} y={330} w={w} style={{display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 24}}>
        <Button size={38} full press={ramp(frame, 20, 24) * (1 - ramp(frame, 24, 30))} glow={ramp(frame, 20, 24) * (1 - ramp(frame, 40, 50))}>Send a file back to the laptop</Button>
        <Experimental size={32} />
      </Abs>
      <Abs x={0} y={h - 310}>
        <Terminal w={w} h={300} size={36}>
          <Line at={38}>Receiving P2P Upload: IMG_2041.jpg</Line>
          <Line at={44} color={C.accent}>{`${(ramp(frame, 40, 68) * 100).toFixed(1)}%  (${(3.4 * ramp(frame, 40, 68)).toFixed(1)} MB/3.4 MB)`}</Line>
          <Line at={72} color={C.ok}>✓ P2P Upload complete!</Line>
        </Terminal>
      </Abs>
    </>
  );
};

const Photo2: React.FC = () => <FileCard name="IMG_2041.jpg" size={34} />;

/** 20. Options click into place around the command. */
export const ConfigVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const rows: {k: string; note: string}[] = [
    {k: '--relay <url>', note: 'your relay'},
    {k: '--no-relay', note: 'LAN and direct'},
    {k: '--receiver <url>', note: 'your page'},
    {k: '--stun-server <url>', note: 'your STUN'},
    {k: '--turn-server <url>', note: 'your TURN'},
    {k: 'BEAM_HOST=<ip>', note: 'pick the network'},
  ];
  const top = 220;
  const rh = (h - top - 130) / rows.length;
  return (
    <>
      <Terminal w={w} h={176} size={40} title="your server"><Command at={4} text="PORT=8080 ./bin/relay" speed={1.6} /></Terminal>
      {rows.map((r, i) => {
        const k = s(20 + i * 8, {damping: 12, stiffness: 150});
        return (
          <Abs key={r.k} x={0} y={top + i * rh} w={w} h={rh - 14}>
            <div style={{height: '100%', boxSizing: 'border-box', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 30px', borderRadius: 20, background: C.surface2, border: `2px solid ${k > 0.9 ? C.accent2 : C.lineHi}`, opacity: Math.min(1, k * 1.6), translate: `${(1 - k) * (i % 2 ? 220 : -220)}px 0`, rotate: `${(1 - k) * (i % 2 ? 5 : -5)}deg`}}>
              <span style={{fontFamily: MONO, fontWeight: 600, fontSize: 38, color: C.accent}}>{r.k}</span>
              <span style={{fontFamily: SANS, fontWeight: 500, fontSize: 36, color: C.soft}}>{r.note}</span>
            </div>
          </Abs>
        );
      })}
      <Abs x={0} y={h - 100} w={w} style={{display: 'flex', gap: 18}}>
        <Chip size={34} pop={s(72)}>BEAM_RELAY_URL</Chip>
        <Chip size={34} pop={s(76)}>NO_COLOR=1</Chip>
        <Chip size={34} pop={s(80)}>beam help</Chip>
      </Abs>
    </>
  );
};

/** 21. Closing card. */
export const OutroVisual: React.FC = () => {
  const {w, h, v} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const qr = v ? 380 : 330;
  return (
    <div style={{width: w, height: h, display: 'flex', flexDirection: v ? 'column' : 'row', alignItems: 'center', justifyContent: v ? 'flex-start' : 'space-between', gap: v ? 70 : 60}}>
      <div style={{display: 'flex', flexDirection: 'column', gap: 50, alignItems: v ? 'center' : 'flex-start'}}>
        <Logo size={v ? 104 : 140} draw={ramp(frame, 4, 34)} />
        <div style={{opacity: s(30), translate: `0 ${(1 - s(30)) * 40}px`}}>
          <div style={{fontFamily: MONO, fontWeight: 600, fontSize: v ? 58 : 66, color: C.bg, background: '#fff', borderRadius: 26, padding: '26px 44px', whiteSpace: 'pre'}}>
            <span style={{color: '#2b8fb3'}}>$ </span>{typed('beam send your-file', frame, 34, 0.9)}<span style={{background: C.bg, opacity: Math.floor(frame / 12) % 2 ? 0 : 1}}> </span>
          </div>
        </div>
      </div>
      <div style={{scale: String(s(44, {damping: 13}))}}><QR size={qr} reveal={ramp(frame, 46, 72)} /></div>
    </div>
  );
};
