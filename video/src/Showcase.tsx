import React from 'react';
import {AbsoluteFill, useVideoConfig} from 'remotion';
import {springTiming, TransitionSeries} from '@remotion/transitions';
import {drift} from './drift';
import {Scene} from './Scene';
import {HookVisual, InstallVisual, ReceiveVisual, ScanVisual, SendVisual} from './scenes/start';
import {DirectVisual, RelayVisual, ResumeVisual, RoutesVisual, VerifyVisual, WifiVisual} from './scenes/routes';
import {DiskVisual, FastVisual, FolderVisual, GridVisual, TerminalsVisual} from './scenes/saving';
import {BackVisual, BrowserSendVisual, ConfigVisual, LogsVisual, OutroVisual} from './scenes/more';
import {C} from './theme';

/** Sum of the scene durations below, minus 16 for each of the 20 transitions. */
export const SHOWCASE_DURATION = 2097;

export const Showcase: React.FC = () => {
  const {width, height} = useVideoConfig();
  const presentation = drift(height > width ? 'y' : 'x');
  const timing = springTiming({config: {damping: 200}, durationInFrames: 16});
  return (
    <AbsoluteFill style={{background: `radial-gradient(95% 75% at 50% 62%, #10202c 0%, ${C.bg} 70%)`}}>
      <TransitionSeries>
        <TransitionSeries.Sequence name="01 Hook" durationInFrames={105}>
          <Scene headline="Send files from your terminal" subtext="The receiver only needs a browser." layout="top" brand>
            <HookVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="02 Install" durationInFrames={112}>
          <Scene headline="Install in one line" subtext="Linux and macOS script. Windows zip download." layout="left">
            <InstallVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="03 Send" durationInFrames={116}>
          <Scene headline="Run beam&nbsp;send" subtext="Your link and QR appear in the terminal." layout="left">
            <SendVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="04 Scan" durationInFrames={106}>
          <Scene headline="Scan it or paste it" subtext="Nothing to install on the phone." layout="right">
            <ScanVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="05 Receive" durationInFrames={122}>
          <Scene headline="Tap download. Watch&nbsp;it&nbsp;beam." subtext="Live progress, speed and file details." layout="left">
            <ReceiveVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="06 Routes" durationInFrames={116}>
          <Scene headline="Three routes, picked automatically" subtext="Direct first, then Wi-Fi, then relay." layout="top">
            <RoutesVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="07 Direct" durationInFrames={112}>
          <Scene headline="Direct, device to&nbsp;device" subtext="WebRTC, encrypted in transit." layout="left">
            <DirectVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="08 Wi-Fi" durationInFrames={116}>
          <Scene headline="Same Wi-Fi? Stay&nbsp;local" subtext="Plain HTTP, not encrypted, labelled clearly." layout="right">
            <WifiVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="09 Relay" durationInFrames={122}>
          <Scene headline="Different network? Use&nbsp;the&nbsp;relay" subtext="End-to-end encrypted. The key stays in your link." layout="top">
            <RelayVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="10 Verify" durationInFrames={116}>
          <Scene headline="SHA-256 checks the file" subtext="A mismatch is refused, not saved." layout="left">
            <VerifyVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="11 Resume" durationInFrames={122}>
          <Scene headline="Connection drops? It&nbsp;resumes." subtext="Continues from the bytes already saved." layout="right">
            <ResumeVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="12 Disk" durationInFrames={110}>
          <Scene headline="Straight to disk" subtext="Large files skip memory where browsers allow it." layout="left">
            <DiskVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="13 Photo folder" durationInFrames={118}>
          <Scene headline="Send a whole photo folder" subtext="Up to 200 photos in one go." layout="right">
            <FolderVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="14 Save photos" durationInFrames={116}>
          <Scene headline="Save photos your way" subtext="Share sheet, folder or individual downloads." layout="left">
            <GridVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="15 Fast mode" durationInFrames={116}>
          <Scene headline="Fast&nbsp;mode, not&nbsp;private" subtext="Unencrypted relay, for files you'd post publicly." layout="right">
            <FastVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="16 beam receive" durationInFrames={116}>
          <Scene headline="Terminal to terminal too" subtext="beam receive downloads, decrypts and checks." layout="top">
            <TerminalsVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="17 Browser send" durationInFrames={116}>
          <Scene headline="Send from a browser" subtext="Experimental: drop a file, share the QR." layout="left">
            <BrowserSendVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="18 Live logs" durationInFrames={120}>
          <Scene headline="Stream logs live" subtext="Experimental: filter, pause, copy or save." layout="right">
            <LogsVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="19 Send back" durationInFrames={108}>
          <Scene headline="Send one back" subtext="Experimental: from the phone to your laptop." layout="left">
            <BackVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="20 Configure" durationInFrames={112}>
          <Scene headline="Make it yours" subtext="Own relay, receiver page, STUN, TURN. Or no relay." layout="right">
            <ConfigVisual />
          </Scene>
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition presentation={presentation} timing={timing} />
        <TransitionSeries.Sequence name="21 Outro" durationInFrames={120}>
          <Scene headline="Try beam send" subtext="Open source, MIT. github.com/NikhByte/BeamShare" layout="top">
            <OutroVisual />
          </Scene>
        </TransitionSeries.Sequence>
      </TransitionSeries>
    </AbsoluteFill>
  );
};
