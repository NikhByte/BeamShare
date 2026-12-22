import React from 'react';
import {useCurrentFrame} from 'remotion';
import {Abs, Badge, Beam, Chip, Icon, IconName, Node, ramp, useBox, useSprings} from '../kit';
import {C, MONO, SANS} from '../theme';

/** 6. Direct, then Wi-Fi, then relay: the first one that works carries the file. */
export const RoutesVisual: React.FC = () => {
  const {w, h, v} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const lanes: {name: string; at: number; ok: boolean}[] = [
    {name: 'Direct WebRTC', at: 14, ok: false},
    {name: 'Same Wi-Fi', at: 36, ok: false},
    {name: 'Relay', at: 58, ok: true},
  ];
  const nodeY = v ? 90 : h / 2;
  const laneX = v ? 0 : 250;
  const laneW = v ? w : w - 500;
  const laneH = v ? 215 : 180;
  const top = v ? 230 : (h - laneH * 3) / 2;
  const end = s(80, {damping: 11});
  return (
    <>
      <Abs x={v ? 110 : 100} y={nodeY} center><Node icon="laptop" size={v ? 150 : 180} tone="solid" pop={s(2)} /></Abs>
      <Abs x={w - (v ? 110 : 100)} y={nodeY} center>
        <Node icon={end > 0.3 ? 'check' : 'phone'} size={v ? 150 : 180} tone={end > 0.3 ? 'accent' : 'ring'} pop={s(4) * (1 + 0.1 * Math.sin(Math.min(1, end) * Math.PI))} />
      </Abs>
      {v ? <Abs x={210} y={86}><Beam length={w - 420} thick={8} p={ramp(frame, 62, 80)} packets={frame > 80 ? 3 : 0} /></Abs> : null}
      {lanes.map((l, i) => {
        const p = ramp(frame, l.at, l.at + 14);
        const settled = ramp(frame, l.at + 14, l.at + 19);
        const color = settled > 0 ? (l.ok ? C.ok : C.bad) : C.accent;
        const reach = l.ok ? p : Math.min(p, 0.52);
        return (
          <Abs key={l.name} x={laneX} y={top + i * laneH} w={laneW} h={laneH - 30} style={{opacity: ramp(frame, l.at - 8, l.at) * (settled > 0 && !l.ok ? 0.6 : 1)}}>
            <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 74}}>
              <span style={{fontFamily: SANS, fontWeight: 650, fontSize: 50, color: C.hi}}>
                <span style={{fontFamily: MONO, color: C.muted, marginRight: 26}}>{i + 1}</span>{l.name}
              </span>
              <span style={{display: 'flex', alignItems: 'center', gap: 14, fontFamily: MONO, fontWeight: 500, fontSize: 36, color, scale: String(s(l.at + 14))}}>
                <Icon name={l.ok ? 'check' : 'cross'} size={46} stroke={2.6} />{l.ok ? 'connected' : 'blocked'}
              </span>
            </div>
            <Beam length={laneW} thick={10} p={reach} color={color} packets={l.ok && frame > 78 ? 3 : 0} />
          </Abs>
        );
      })}
    </>
  );
};

/** 7. The WebRTC handshake, with the step names the receiver page shows. */
export const DirectVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const steps = ['SDP offer received', 'Answer sent to sender', 'ICE candidates exchanged', 'Data channel open'];
  const open = s(66, {damping: 20});
  return (
    <>
      <Abs x={0} y={h * 0.04} w={w} style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
        <Node icon="laptop" size={170} tone="solid" pop={s(2)} />
        <div style={{position: 'relative'}}>
          <Beam length={w - 400} thick={12} p={open} color={C.ok} packets={frame > 74 ? 3 : 0} />
          <Abs x={(w - 400) / 2} y={6} center style={{scale: String(s(72, {damping: 11}))}}>
            <div style={{width: 104, height: 104, borderRadius: 99, background: C.bg, border: `4px solid ${C.ok}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.ok}}>
              <Icon name="lock" size={56} />
            </div>
          </Abs>
        </div>
        <Node icon="phone" size={170} tone={open > 0.6 ? 'accent' : 'ring'} pop={s(5)} />
      </Abs>
      <Abs x={0} y={h * 0.04 + 240} w={w} style={{display: 'flex', flexDirection: 'column', gap: 20}}>
        {steps.map((t, i) => {
          const on = s(16 + i * 14, {damping: 13});
          return (
            <div key={t} style={{display: 'flex', alignItems: 'center', gap: 28, height: 92, padding: '0 32px', borderRadius: 22, background: on > 0.2 ? C.surface2 : C.surface, border: `2px solid ${on > 0.2 ? C.lineHi : C.line}`, translate: `${(1 - s(4 + i * 3)) * 60}px 0`, opacity: s(4 + i * 3)}}>
              <div style={{width: 46, height: 46, borderRadius: 46, background: on > 0.2 ? C.ok : C.line, color: C.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', scale: String(0.7 + 0.3 * on)}}>
                {on > 0.2 ? <Icon name="check" size={32} stroke={3} /> : null}
              </div>
              <span style={{fontFamily: SANS, fontWeight: 600, fontSize: 42, color: on > 0.2 ? C.hi : C.muted}}>{t}</span>
            </div>
          );
        })}
      </Abs>
      <Abs x={w / 2} y={h - 50} center><Badge color={C.ok} size={40} pop={s(74)}>Direct · encrypted</Badge></Abs>
    </>
  );
};

/** 8. Over the same Wi-Fi: open traffic, but only the link's token gets a file. */
export const WifiVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const row = h * 0.3;
  const len = w / 2 - 260;
  const bounce = ramp(frame, 58, 70);
  const back = ramp(frame, 70, 84);
  return (
    <>
      {[0, 1, 2].map((i) => {
        const t = ((frame + i * 14) % 42) / 42;
        return <Abs key={i} x={w / 2} y={row} center w={220 + t * 620} h={220 + t * 620} style={{borderRadius: 999, border: `4px solid ${C.accent2}`, opacity: (1 - t) * 0.35 * s(6)}} />;
      })}
      <Abs x={90} y={row} center><Node icon="laptop" size={170} tone="solid" pop={s(2)} /></Abs>
      <Abs x={190} y={row - 6}><Beam length={len} thick={12} p={s(16, {damping: 22})} packets={frame > 26 ? 2 : 0} speed={1.4} /></Abs>
      <Abs x={w / 2} y={row} center><Node icon="router" size={200} pop={s(6)} /></Abs>
      <Abs x={w / 2 + 70} y={row - 6}><Beam length={len} thick={12} p={s(26, {damping: 22})} packets={frame > 34 ? 2 : 0} speed={1.4} /></Abs>
      <Abs x={w - 90} y={row} center><Node icon={frame > 50 ? 'check' : 'phone'} size={170} tone={frame > 50 ? 'accent' : 'ring'} pop={s(8)} /></Abs>
      <Abs x={0} y={h * 0.56} w={w} style={{display: 'flex', flexDirection: 'column', gap: 24}}>
        <div style={{display: 'flex', alignItems: 'center', gap: 26, height: 108, padding: '0 34px', borderRadius: 24, background: C.surface2, border: `2px solid ${C.ok}66`, opacity: s(38), translate: `${(1 - s(38)) * -70}px 0`}}>
          <Icon name="key" size={58} color={C.ok} />
          <span style={{fontFamily: MONO, fontSize: 36, color: C.hi, flex: 1}}>your link, ?token=…</span>
          <span style={{fontFamily: MONO, fontWeight: 600, fontSize: 38, color: C.ok}}>200 OK</span>
        </div>
        <div style={{display: 'flex', alignItems: 'center', gap: 26, height: 108, padding: '0 34px', borderRadius: 24, background: C.surface2, border: `2px solid ${C.bad}66`, opacity: s(56), translate: `${bounce < 1 ? (1 - bounce) * 90 : Math.sin(back * Math.PI * 3) * 14 * (1 - back)}px 0`}}>
          <Icon name="cross" size={58} color={C.bad} />
          <span style={{fontFamily: MONO, fontSize: 36, color: C.hi, flex: 1}}>no token</span>
          <span style={{fontFamily: MONO, fontWeight: 600, fontSize: 38, color: C.bad}}>401</span>
        </div>
      </Abs>
      <Abs x={w / 2} y={h - 50} center><Badge color={C.warn} size={38} pop={s(70)}>Same Wi-Fi · not encrypted</Badge></Abs>
    </>
  );
};

const HEX = '9f3ac17e5b08d2e64ab7';

/** 9. The relay passes along frames it cannot read. */
export const RelayVisual: React.FC = () => {
  const {w, h, v} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const L = v ? h : w;
  const relayAt = L / 2;
  const cross = v ? w / 2 : h * 0.4;
  const pt = (d: number): {x: number; y: number} => (v ? {x: cross, y: d} : {x: d, y: cross});
  const words = ['Q3', 'plan', 'cost', 'notes', 'draft', 'team', 'dates', 'v2', 'sales'];
  const end = 95;
  const box = v ? {w: 330, h: 230} : {w: 330, h: 300};
  return (
    <>
      <Abs x={v ? cross - 5 : end} y={v ? end : cross - 5}><Beam vertical={v} length={L - end * 2} thick={10} p={s(8, {damping: 26})} color={C.accent2} /></Abs>
      {words.map((word, i) => {
        const t = ramp(frame, 16 + i * 11, 58 + i * 11);
        if (t <= 0 || t >= 1) return null;
        const d = end + 120 + t * (L - end * 2 - 240);
        const locked = d > L * 0.29 && d < L * 0.71;
        const {x, y} = pt(d);
        return (
          <Abs key={word} x={x} y={y} center style={{opacity: ramp(t, 0, 0.06) * (1 - ramp(t, 0.94, 1)), zIndex: Math.abs(d - relayAt) < (v ? 150 : 190) ? 0 : 1}}>
            <div style={{fontFamily: MONO, fontWeight: 600, fontSize: 40, padding: '14px 22px', borderRadius: 16, whiteSpace: 'nowrap', background: locked ? '#0d2530' : '#fff', color: locked ? C.accent : C.bg, border: `3px solid ${locked ? C.accent2 : '#fff'}`}}>
              {locked ? HEX.slice((i * 3 + Math.floor(frame / 3)) % 14, ((i * 3 + Math.floor(frame / 3)) % 14) + 5) : word}
            </div>
          </Abs>
        );
      })}
      {[{d: end, icon: 'laptop' as IconName, tone: 'solid' as const, at: 2}, {d: L - end, icon: 'phone' as IconName, tone: 'accent' as const, at: 6}].map((n) => {
        const {x, y} = pt(n.d);
        return (
          <React.Fragment key={n.icon}>
            <Abs x={x} y={y} center style={{zIndex: 3}}><Node icon={n.icon} size={180} tone={n.tone} pop={s(n.at)} /></Abs>
            <Abs x={v ? x + 260 : x + (n.d < relayAt ? 30 : -30)} y={v ? y : y + 160} center style={{zIndex: 3}}><Chip icon="key" tone={C.ok} size={36} pop={s(n.at + 10)}>#k=…</Chip></Abs>
          </React.Fragment>
        );
      })}
      <Abs x={pt(relayAt).x} y={pt(relayAt).y} center w={box.w} h={box.h} style={{zIndex: 2}}>
        <div style={{width: '100%', height: '100%', boxSizing: 'border-box', borderRadius: 32, background: C.surface, border: `3px solid ${C.lineHi}`, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, scale: String(s(4)), boxShadow: '0 30px 90px rgba(0,0,0,.6)'}}>
          <Icon name="server" size={v ? 80 : 110} color={C.soft} />
          <span style={{fontFamily: SANS, fontWeight: 650, fontSize: 40, color: C.hi}}>Relay</span>
          <span style={{fontFamily: MONO, fontSize: 30, color: C.muted}}>can't read it</span>
        </div>
      </Abs>
      {v ? null : <Abs x={w / 2} y={h - 60} center><Badge size={40} pop={s(66)}>Via relay · end-to-end encrypted</Badge></Abs>}
    </>
  );
};

const HASH = ['7d1f a03c 94be 6e52', 'c8b0 2f77 51da e943', '0b6e d4f8 3a19 8c25', 'f260 97cb 1ed4 5ba8'];

/** 10. Two hashes meet, then an altered frame is turned away. */
export const VerifyVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const match = s(52, {damping: 12});
  const hit = ramp(frame, 66, 76);
  const off = s(76, {damping: 14, stiffness: 80});
  const card = (who: string, icon: IconName, y: number, from: number, at: number) => (
    <Abs x={0} y={y} w={w} h={270}>
      <div style={{height: '100%', boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 34, padding: '0 34px', borderRadius: 28, background: C.surface2, border: `3px solid ${match > 0.4 ? C.ok : C.lineHi}`, translate: `${(1 - s(at)) * from}px 0`, opacity: s(at)}}>
        <div style={{width: 160, textAlign: 'center', color: C.accent, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10}}>
          <Icon name={icon} size={90} />
          <span style={{fontFamily: SANS, fontWeight: 600, fontSize: 32, color: C.soft}}>{who}</span>
        </div>
        <div style={{fontFamily: MONO, fontWeight: 500, fontSize: 44, lineHeight: 1.32, whiteSpace: 'pre'}}>
          {HASH.map((row, r) => (
            <div key={r}>
              {row.split('').map((c, i) => {
                const n = r * row.length + i;
                const on = ramp(frame, 24, 50, 0, HASH.length * row.length) > n;
                return <span key={i} style={{color: on ? C.ok : C.muted}}>{c}</span>;
              })}
            </div>
          ))}
        </div>
      </div>
    </Abs>
  );
  return (
    <>
      {card('Sent', 'laptop', 0, -120, 2)}
      {card('Received', 'phone', 300, 120, 6)}
      <Abs x={w / 2} y={285} center w={96} h={96} style={{borderRadius: 99, background: C.ok, color: C.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', scale: String(match)}}>
        <Icon name="check" size={62} stroke={3} />
      </Abs>
      <Abs x={0} y={620} w={w} h={h - 620}>
        <Abs x={w - 12} y={20} w={10} h={150} style={{borderRadius: 10, background: C.bad, opacity: s(60), boxShadow: `0 0 ${40 * Math.sin(off * Math.PI)}px ${C.bad}`}} />
        <Abs x={hit < 1 ? 40 + hit * (w - 440) : w - 400 - off * 150} y={50} style={{opacity: s(60), rotate: `${off * -7}deg`}}>
          <Chip size={42} tone={C.bad} icon="cross">altered frame</Chip>
        </Abs>
        <Abs x={0} y={64} style={{fontFamily: SANS, fontWeight: 700, fontSize: 50, color: C.bad, opacity: off}}>Refused</Abs>
      </Abs>
    </>
  );
};

/** 11. The direct link breaks mid-file and the relay carries on from there. */
export const ResumeVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const broken = frame >= 36 && frame < 58;
  const p = frame < 36 ? ramp(frame, 6, 34, 0.2, 0.62) : ramp(frame, 60, 92, 0.62, 1);
  const done = frame >= 92;
  const shake = broken ? Math.sin(frame * 2.1) * 12 * (1 - ramp(frame, 36, 48)) : 0;
  const color = broken ? C.bad : done ? C.ok : C.accent;
  const midY = h * 0.62;
  const len = w - 330;
  return (
    <>
      <Abs x={0} y={0} w={w} style={{textAlign: 'center', translate: `${shake}px 0`}}>
        <div style={{fontFamily: SANS, fontWeight: 700, fontSize: 300, lineHeight: 1, letterSpacing: '-0.05em', color: broken ? C.bad : C.hi, fontVariantNumeric: 'tabular-nums'}}>{Math.round(p * 100)}%</div>
        <div style={{fontFamily: MONO, fontSize: 40, marginTop: 24, color}}>
          {broken ? 'Direct connection lost' : done ? 'Transfer complete' : frame < 36 ? 'Direct' : 'Continuing through the relay'}
        </div>
      </Abs>
      <Abs x={85} y={midY} center><Node icon="laptop" size={150} tone="solid" pop={s(2)} /></Abs>
      <Abs x={165} y={midY - 6}>
        <Beam length={len} thick={12} p={p} color={color} packets={broken || done ? 0 : 3} />
        {broken ? (
          <Abs x={len * 0.62} y={6} center style={{display: 'flex', gap: 4, color: C.bad, background: C.bg, padding: '0 12px', scale: String(s(36, {damping: 9}))}}>
            <Icon name="cross" size={70} stroke={3} /><Icon name="cross" size={70} stroke={3} />
          </Abs>
        ) : null}
        {frame >= 58 ? (
          <Abs x={len * 0.62} y={6} center style={{scale: String(s(58, {damping: 11}))}}>
            <div style={{width: 110, height: 110, borderRadius: 99, background: C.surface, border: `4px solid ${color}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color}}><Icon name="server" size={60} /></div>
          </Abs>
        ) : null}
      </Abs>
      <Abs x={w - 85} y={midY} center><Node icon={done ? 'check' : 'phone'} size={150} tone={done ? 'accent' : 'ring'} pop={s(4)} /></Abs>
      <Abs x={0} y={h - 170} w={w} style={{display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 18}}>
        <Chip size={34} pop={s(62)}>auto retry</Chip>
        <Chip size={34} pop={s(66)}>screen stays on</Chip>
        <Chip size={34} pop={s(70)}>new link if relay restarts</Chip>
      </Abs>
    </>
  );
};

