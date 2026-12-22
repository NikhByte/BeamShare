import React from 'react';
import {useCurrentFrame} from 'remotion';
import {
  Abs, Badge, Beam, Browser, Button, Chip, Command, Icon, Line, Node, Photo, Tap, Terminal, ramp, useBox, useSprings,
} from '../kit';
import {C, MONO, SANS} from '../theme';

/** 12. Chunks go past memory and onto the disk. */
export const DiskVisual: React.FC = () => {
  const {w} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const fill = ramp(frame, 24, 88);
  const laneY = 120;
  return (
    <>
      <Abs x={0} y={0} w={w} h={240} style={{overflow: 'hidden', borderRadius: 30, background: C.surface, border: `2px solid ${C.line}`, boxSizing: 'border-box'}}>
        {Array.from({length: 9}).map((_, i) => {
          const t = ((frame * 0.02 + i / 9) % 1);
          return <Abs key={i} x={-90 + t * (w + 90)} y={laneY} center w={86} h={86} style={{borderRadius: 18, background: C.accent, opacity: 0.35 + 0.65 * t, boxShadow: '0 0 30px rgba(159,232,255,.35)'}} />;
        })}
      </Abs>
      <Abs x={0} y={290} w={w / 2 - 20} h={300}>
        <div style={{height: '100%', boxSizing: 'border-box', borderRadius: 30, background: C.surface2, border: `2px solid ${C.lineHi}`, padding: 34, opacity: s(6), translate: `0 ${(1 - s(6)) * 50}px`}}>
          <div style={{display: 'flex', alignItems: 'center', gap: 20, fontFamily: SANS, fontWeight: 650, fontSize: 46, color: C.hi}}><Icon name="chip" size={66} color={C.muted} />Memory</div>
          <div style={{marginTop: 44, height: 44, borderRadius: 14, background: C.bg, border: `2px solid ${C.line}`, overflow: 'hidden'}}>
            <div style={{height: '100%', width: `${7 + Math.sin(frame / 6) * 2}%`, background: C.muted, borderRadius: 12}} />
          </div>
          <div style={{marginTop: 24, fontFamily: MONO, fontSize: 34, color: C.soft}}>stays low</div>
        </div>
      </Abs>
      <Abs x={w / 2 + 20} y={290} w={w / 2 - 20} h={300}>
        <div style={{height: '100%', boxSizing: 'border-box', borderRadius: 30, background: C.surface2, border: `3px solid ${C.accent2}`, padding: 34, opacity: s(12), translate: `0 ${(1 - s(12)) * 50}px`}}>
          <div style={{display: 'flex', alignItems: 'center', gap: 20, fontFamily: SANS, fontWeight: 650, fontSize: 46, color: C.hi}}><Icon name="drive" size={66} color={C.accent} />Disk</div>
          <div style={{marginTop: 44, height: 44, borderRadius: 14, background: C.bg, border: `2px solid ${C.line}`, overflow: 'hidden'}}>
            <div style={{height: '100%', width: `${fill * 100}%`, background: C.accent, borderRadius: 12}} />
          </div>
          <div style={{marginTop: 24, fontFamily: MONO, fontSize: 34, color: C.accent}}>{(2 * fill).toFixed(1)} GB written</div>
        </div>
      </Abs>
      <Abs x={0} y={640} w={w} style={{display: 'flex', flexWrap: 'wrap', gap: 18}}>
        <Chip size={36} pop={s(40)}>save picker</Chip>
        <Chip size={36} pop={s(45)}>browser storage</Chip>
        <Chip size={36} pop={s(50)}>service worker</Chip>
        <Chip size={36} pop={s(55)}>browser download</Chip>
      </Abs>
    </>
  );
};

/** 13. A folder of photos joins one beam. */
export const FolderVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const y = 440;
  const n = 7;
  return (
    <>
      <Terminal w={w} h={176} size={40}><Command at={6} speed={1.6} text="beam send ~/Pictures/trip/" /></Terminal>
      {Array.from({length: n}).map((_, i) => {
        const inn = s(22 + i * 2, {damping: 14});
        const go = ramp(frame, 54 + i * 6, 72 + i * 6);
        const g = go * go;
        const x0 = 180 + i * ((w - 360) / (n - 1));
        const mid = (n - 1) / 2;
        const x = x0 + (w - 110 - x0) * g;
        return (
          <Abs key={i} x={x} y={y - 26 * (1 - Math.abs(i - mid) / mid) * (1 - g) + (1 - inn) * 200} center style={{zIndex: i, opacity: inn * (1 - ramp(go, 0.85, 1)), rotate: `${(i - mid) * 5 * (1 - g)}deg`, scale: String(1 - 0.72 * g)}}>
            <Photo i={i} w={230} h={270} style={{border: '8px solid #fff', borderRadius: 20, boxShadow: '0 24px 50px rgba(0,0,0,.5)'}} />
          </Abs>
        );
      })}
      <Abs x={0} y={h - 210} w={w} style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
        <div style={{fontFamily: SANS, fontWeight: 700, fontSize: 120, letterSpacing: '-0.04em', color: C.hi, lineHeight: 1, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums'}}>
          {Math.round(ramp(frame, 56, 106) * 200)}<span style={{fontSize: 50, color: C.soft, letterSpacing: 0, marginLeft: 22}}>photos</span>
        </div>
        <Node icon={frame > 106 ? 'check' : 'phone'} size={170} tone="accent" pop={s(20)} />
      </Abs>
      <Abs x={0} y={h - 58} w={w} style={{fontFamily: MONO, fontSize: 33, color: C.muted, whiteSpace: 'nowrap', opacity: s(40)}}>jpg jpeg png heic heif webp gif</Abs>
    </>
  );
};

/** 14. The photo grid and its three ways to save. */
export const GridVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const cols = 3;
  const gap = 16;
  const pad = 34;
  const cw = (w - pad * 2 - gap * (cols - 1)) / cols;
  const ch = (h - 540) / 3 + 20;
  const lit = (at: number) => ramp(frame, at, at + 5) * (1 - ramp(frame, at + 13, at + 20));
  return (
    <>
      <Browser w={w} h={h}>
        <div style={{padding: `24px ${pad}px`}}>
          <div style={{fontFamily: SANS, fontWeight: 600, fontSize: 40, color: C.hi, marginBottom: 22}}>9 photos received</div>
          <div style={{display: 'grid', gridTemplateColumns: `repeat(${cols}, ${cw}px)`, gap}}>
            {Array.from({length: 9}).map((_, i) => {
              const k = s(8 + i * 3, {damping: 13});
              return <div key={i} style={{scale: String(k), opacity: Math.min(1, k * 2)}}><Photo i={i} w={cw} h={ch} /></div>;
            })}
          </div>
          <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 26}}>
            <div style={{gridColumn: '1 / 3'}}><Button primary full size={36} glow={lit(46)} press={lit(46)}>Save all to Photos</Button></div>
            <Button full size={34} glow={lit(62)} press={lit(62)}>Save all to a folder</Button>
            <Button full size={34} glow={lit(78)} press={lit(78)}>Download all</Button>
          </div>
        </div>
      </Browser>
      <Tap x={w / 2} y={h - 180} at={48} />
      <Tap x={w * 0.27} y={h - 72} at={64} />
      <Tap x={w * 0.73} y={h - 72} at={80} />
    </>
  );
};

/** 15. Fast mode says plainly what it gives up, and can still be checked. */
export const FastVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const drop = s(28, {damping: 11, stiffness: 160});
  const ok = s(78, {damping: 12});
  return (
    <>
      <Terminal w={w} h={176} size={40}><Command at={6} speed={1.4} text="beam send --fast meme.gif" /></Terminal>
      <Abs x={w / 2} y={278} center w={w - 40} style={{scale: String(0.7 + 0.3 * drop), rotate: `${-2.5 + (1 - drop) * -8}deg`, opacity: Math.min(1, drop * 2), textAlign: 'center', padding: '26px 0', borderRadius: 24, background: C.bad, color: '#2a0510', fontFamily: SANS, fontWeight: 750, fontSize: 60}}>
        Fast · not private
      </Abs>
      <Abs x={0} y={410} w={w} style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
        <Node icon="laptop" size={140} tone="solid" pop={s(34)} />
        <Beam length={(w - 480) / 2} thick={10} p={s(42, {damping: 24})} color={C.bad} packets={frame > 48 ? 2 : 0} speed={2} />
        <Node icon="eye" size={140} tone="bad" pop={s(38)} />
        <Beam length={(w - 480) / 2} thick={10} p={s(50, {damping: 24})} color={C.bad} packets={frame > 56 ? 2 : 0} speed={2} />
        <Node icon="phone" size={140} pop={s(42)} />
      </Abs>
      <Abs x={0} y={572} w={w} style={{textAlign: 'center', fontFamily: SANS, fontWeight: 500, fontSize: 38, color: C.soft, opacity: s(46)}}>The relay service can see this file</Abs>
      <Abs x={0} y={h - 190} w={w}>
        <div style={{opacity: s(62), translate: `0 ${(1 - s(62)) * 40}px`, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 18}}>
          <Button size={36} full glow={ok}>Check the downloaded file</Button>
          <span style={{display: 'flex', gap: 14, alignItems: 'center', fontFamily: MONO, fontSize: 36, color: C.ok, scale: String(ok)}}><Icon name="check" size={44} stroke={2.6} />SHA-256 matches</span>
        </div>
      </Abs>
    </>
  );
};

/** 16. beam receive: no browser at either end. */
export const TerminalsVisual: React.FC = () => {
  const {w, h, v} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const p = ramp(frame, 44, 76);
  const tw = v ? w : (w - 90) / 2;
  const th = v ? (h - 100) / 2 : h - 110;
  const size = 36;
  return (
    <>
      <Abs x={0} y={0} style={{opacity: s(0), translate: `${(1 - s(0)) * -90}px 0`}}>
        <Terminal w={tw} h={th} size={size} title="laptop">
          <Command at={4} text="beam send photos.zip" speed={1.8} />
          <Line at={18} color={C.accent} style={{marginTop: 14}}>https://…/?s=4f1c&enc=relay#k=…</Line>
          <Line at={22} color={C.muted}>Waiting for receiver…</Line>
          <Line at={44} style={{marginTop: 14}}>[Relay] Bridge active!</Line>
          <Line at={78} color={C.ok}>✓ Transfer complete via relay</Line>
        </Terminal>
      </Abs>
      <Abs x={v ? 0 : tw + 90} y={v ? th + 100 : 0} style={{opacity: s(6), translate: `${(1 - s(6)) * 90}px 0`}}>
        <Terminal w={tw} h={th} size={size} title="server">
          <Command at={24} text={'beam receive "https://…#k=…"'} speed={2} />
          <Line at={40} color={C.ok} style={{marginTop: 14}}>End-to-End Encryption Enabled</Line>
          <Line at={44}>{`${(p * 100).toFixed(1)}%  ${(57.2 * p).toFixed(1)} MB / 57.2 MB`}</Line>
          <div style={{margin: '12px 0', opacity: ramp(frame, 44, 48)}}><Beam length={tw - 68} thick={12} p={p} /></div>
          <Line at={78} color={C.ok}>✓ Saved to received_photos.zip</Line>
          <Line at={84} color={C.ok}>SHA-256 matches the sender's file</Line>
        </Terminal>
      </Abs>
      <Abs x={v ? w / 2 : tw + 45} y={v ? th + 50 : th / 2} center><Badge size={v ? 34 : 30} pop={v ? s(44) : 0}>end-to-end encrypted</Badge></Abs>
    </>
  );
};
