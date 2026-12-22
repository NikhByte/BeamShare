import React from 'react';
import {useCurrentFrame} from 'remotion';
import {
  Abs, Badge, Beam, Button, Chip, Command, FileCard, Icon, Line, Node, Phone, QR, Tap, Terminal, ramp, typed, useBox, useSprings,
} from '../kit';
import {C, MONO} from '../theme';

/** 1. A file rides the beam from the laptop to the phone. */
export const HookVisual: React.FC = () => {
  const {w, h, v} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const travel = s(30, {damping: 24, stiffness: 45});
  const arrived = s(66, {damping: 11});
  if (v) {
    const top = 120;
    const len = h - 330;
    return (
      <>
        <Abs x={w / 2} y={top} center><Node icon="laptop" size={190} tone="solid" pop={s(6)} /></Abs>
        <Abs x={w / 2 - 5} y={top + 110}><Beam vertical length={len} thick={10} p={travel} /></Abs>
        <Abs x={w / 2} y={top + 215 + len} center>
          <Node icon={arrived > 0.3 ? 'check' : 'phone'} size={190} tone={arrived > 0.3 ? 'accent' : 'ring'} pop={s(12) * (1 + 0.12 * Math.sin(Math.min(1, arrived) * Math.PI))} />
        </Abs>
        <Abs x={w / 2} y={top + 190 + (len - 170) * travel} center style={{opacity: s(18) * (1 - ramp(frame, 62, 70))}}>
          <FileCard name="report.pdf" meta="24.6 MB" size={46} />
        </Abs>
      </>
    );
  }
  const x0 = 110;
  const len = w - 2 * x0 - 220;
  const y = h * 0.45;
  return (
    <>
      <Abs x={x0} y={y} center><Node icon="laptop" size={190} tone="solid" pop={s(6)} /></Abs>
      <Abs x={x0 + 110} y={y - 5}><Beam length={len} thick={10} p={travel} /></Abs>
      <Abs x={w - x0} y={y} center>
        <Node icon={arrived > 0.3 ? 'check' : 'phone'} size={190} tone={arrived > 0.3 ? 'accent' : 'ring'} pop={s(12) * (1 + 0.12 * Math.sin(Math.min(1, arrived) * Math.PI))} />
      </Abs>
      <Abs x={x0 + 300 + (len - 380) * travel} y={y} center style={{opacity: s(18) * (1 - ramp(frame, 62, 70))}}>
        <FileCard name="report.pdf" meta="24.6 MB" size={42} />
      </Abs>
    </>
  );
};

/** 2. The install script, and where it runs. */
export const InstallVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  return (
    <div style={{width: w, height: h, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 44}}>
      <Terminal w={w} h={430} size={35}>
        <Command wrap at={8} speed={3} text="curl -fsSL https://raw.githubusercontent.com/NikhByte/BeamShare/main/scripts/install.sh | sh" />
        <Line at={48} style={{marginTop: 14}}>Downloading beam (linux/amd64)...</Line>
        <Line at={64} color={C.ok}>Installed beam to ~/.local/bin/beam</Line>
      </Terminal>
      <div style={{display: 'flex', flexWrap: 'wrap', gap: 20}}>
        <Chip size={36} pop={s(54)} tone={C.ok} icon="check">Checksum verified</Chip>
        <Chip size={36} pop={s(60)}>Linux</Chip>
        <Chip size={36} pop={s(64)}>macOS</Chip>
        <Chip size={36} pop={s(68)}>Windows .zip</Chip>
        <Chip size={36} pop={s(72)}>go build</Chip>
      </div>
    </div>
  );
};

/** 3. beam send prints a link and draws the QR code. */
export const SendVisual: React.FC = () => {
  const {w, h} = useBox();
  const frame = useCurrentFrame();
  return (
    <Terminal w={w} h={h} size={33}>
      <Line at={2} color={C.muted}># short form: beam report.pdf</Line>
      <Command at={8} text="beam send report.pdf" />
      <Line at={30} style={{marginTop: 14}}><b style={{color: C.hi}}>File : </b><span style={{color: C.ok}}>report.pdf</span></Line>
      <Line at={33}><b style={{color: C.hi}}>Size : </b><span style={{color: C.warn}}>24.6 MB</span></Line>
      <Line at={38} color={C.accent} style={{marginTop: 14, fontWeight: 600}}>http://192.168.1.25:39573/?token=…</Line>
      <Line at={42} color={C.ok}>http://laptop.local:39573/?token=…</Line>
      <div style={{marginTop: 26, display: 'flex', alignItems: 'center', gap: 40}}>
        <QR size={h > 900 ? 440 : 350} reveal={ramp(frame, 44, 80)} />
        <div>
          <Line at={76} color={C.muted} style={{whiteSpace: 'pre-wrap'}}>{'Waiting for\nreceiver…'}</Line>
        </div>
      </div>
    </Terminal>
  );
};

/** 4. Point the phone at the QR code, or paste the link. */
export const ScanVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const lock = s(36, {damping: 13});
  const pw = Math.min(560, w);
  const inner = pw - 32;
  const view = inner - 48;
  const drift = (1 - lock) * 26;
  const pad = 40 - 22 * lock;
  const corner = (r: number): React.CSSProperties => ({
    position: 'absolute', width: 86, height: 86, borderColor: lock > 0.5 ? C.ok : '#fff', borderStyle: 'solid', borderWidth: '9px 0 0 9px', borderRadius: '22px 0 0 0', rotate: `${r}deg`,
  });
  return (
    <>
      <Abs x={(w - pw) / 2} y={0}>
        <Phone w={pw} h={h}>
          <div style={{position: 'absolute', left: 24, top: 74, width: view, height: view, borderRadius: 36, overflow: 'hidden', background: '#1b2733'}}>
            <div style={{position: 'absolute', left: 84 + drift, top: 84 - drift, rotate: `${-6 * (1 - lock)}deg`, scale: String(0.92 + 0.08 * lock)}}>
              <QR size={view - 168} />
            </div>
            <div style={{position: 'absolute', inset: pad}}>
              <div style={{...corner(0), left: 0, top: 0}} />
              <div style={{...corner(90), right: 0, top: 0}} />
              <div style={{...corner(180), right: 0, bottom: 0}} />
              <div style={{...corner(270), left: 0, bottom: 0}} />
            </div>
            {lock < 0.4 ? (
              <div style={{position: 'absolute', left: 60, right: 60, top: 80 + ((frame * 7) % (view - 160)), height: 6, borderRadius: 6, background: C.accent, boxShadow: `0 0 30px ${C.accent}`}} />
            ) : null}
          </div>
          <div style={{position: 'absolute', left: 24, right: 24, top: view + 108, display: 'flex', flexDirection: 'column', gap: 22, alignItems: 'stretch'}}>
            <div style={{fontFamily: MONO, fontSize: 28, color: C.muted, textAlign: 'center'}}>or paste the link</div>
            <div style={{display: 'flex', border: `2px solid ${frame > 58 ? C.accent2 : C.lineHi}`, borderRadius: 20, overflow: 'hidden', background: C.surface}}>
              <span style={{flex: 1, minWidth: 0, padding: '22px 22px', fontFamily: MONO, fontSize: 30, color: frame > 58 ? C.hi : C.muted, whiteSpace: 'nowrap', overflow: 'hidden'}}>
                {frame > 58 ? typed('http://192.168.1.25:39573', frame, 58, 2) : 'Paste link or code'}
              </span>
              <span style={{padding: '22px 26px', fontWeight: 600, fontSize: 30, color: C.hi, background: C.surface2}}>Join</span>
            </div>
          </div>
        </Phone>
      </Abs>
      <Abs x={w / 2} y={view + 50} center><Badge color={C.ok} pop={lock} size={34}>Sender found</Badge></Abs>
    </>
  );
};

/** 5. The receiver page from the file card to the finished screen. */
export const ReceiveVisual: React.FC = () => {
  const {w, h} = useBox();
  const s = useSprings();
  const frame = useCurrentFrame();
  const pw = Math.min(600, w);
  const press = 34;
  const p = ramp(frame, 40, 84);
  const eased = p * p * (3 - 2 * p);
  const stage = frame < 40 ? 0 : frame < 87 ? 1 : 2;
  const head: React.CSSProperties = {fontWeight: 700, letterSpacing: '-0.035em', color: C.hi, lineHeight: 1.02};
  return (
    <>
      <Abs x={(w - pw) / 2} y={0}>
        <Phone w={pw} h={h}>
          <div style={{position: 'absolute', left: 36, right: 36, top: 84}}>
            <Badge size={26} color={stage === 0 ? C.accent : C.ok}>Direct · encrypted</Badge>
          </div>
          <div style={{position: 'absolute', left: 36, right: 36, top: 200}}>
            {stage === 0 ? (
              <>
                <div style={{fontFamily: MONO, fontSize: 30, color: C.muted}}>Incoming file</div>
                <div style={{...head, fontSize: 88, marginTop: 14}}>report.pdf</div>
                <div style={{display: 'flex', alignItems: 'center', gap: 20, margin: '30px 0 44px', fontFamily: MONO, fontSize: 34, color: C.soft}}>
                  <Icon name="file" size={54} color={C.accent} />24.6 MB<Chip size={26}>PDF</Chip>
                </div>
                <Button primary full size={40} press={ramp(frame, press - 4, press) * (1 - ramp(frame, press, press + 5))}>Download file</Button>
              </>
            ) : null}
            {stage === 1 ? (
              <>
                <div style={{fontFamily: MONO, fontSize: 30, color: C.muted}}>Downloading…</div>
                <div style={{...head, fontSize: 210, marginTop: 10, fontVariantNumeric: 'tabular-nums'}}>{Math.round(eased * 100)}%</div>
                <div style={{fontFamily: MONO, fontSize: 36, color: C.soft, marginTop: 20}}>{(24.6 * eased).toFixed(1)} / 24.6 MB</div>
                <div style={{fontFamily: MONO, fontSize: 32, color: C.muted, marginTop: 8}}>{(8.1 + Math.sin(frame / 5) * 0.4).toFixed(1)} MB/s</div>
              </>
            ) : null}
            {stage === 2 ? (
              <div style={{translate: `0 ${(1 - s(87)) * 24}px`}}>
                <div style={{fontFamily: MONO, fontSize: 30, color: C.muted}}>Finished</div>
                <div style={{...head, fontSize: 96, marginTop: 14}}>Transfer complete</div>
                <div style={{fontSize: 34, color: C.soft, marginTop: 26}}>report.pdf · 24.6 MB</div>
                <div style={{fontFamily: MONO, fontSize: 27, color: C.ok, marginTop: 16}}>SHA-256 matches</div>
              </div>
            ) : null}
          </div>
          <div style={{position: 'absolute', left: 36, right: 36, bottom: 80, display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
            <Node icon="laptop" size={84} tone="solid" />
            <Beam length={pw - 32 - 72 - 168 - 28} thick={8} p={stage === 0 ? 0 : stage === 1 ? eased : 1} packets={stage === 1 ? 2 : 0} />
            <Node icon={stage === 2 ? 'check' : 'download'} size={84} tone={stage === 2 ? 'accent' : 'ring'} pop={stage === 2 ? 0.8 + 0.2 * s(87, {damping: 9}) : 1} />
          </div>
        </Phone>
      </Abs>
      <Tap x={w / 2} y={556} at={press} />
    </>
  );
};

