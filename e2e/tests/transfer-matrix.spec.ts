import { test, expect, Page } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as http from 'http';
import * as nodeCrypto from 'crypto';
import {
  startBeamSender,
  startRelayServer,
  BeamSenderInstance,
  RelayServerInstance,
  stopAllProcesses,
} from '../harness/cli-runner';
import {
  createTestFile,
  computeHash,
  cleanupTempDir,
} from '../harness/test-helpers';

async function waitForServiceWorkerReady(page: Page) {
  const hasSW = await page.evaluate(() => 'serviceWorker' in navigator);
  if (hasSW) {
    try {
      await page.evaluate(async () => {
        if ('serviceWorker' in navigator) {
          if (!navigator.serviceWorker.controller) {
            await new Promise((resolve) => {
              navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
              setTimeout(resolve, 1000);
            });
          }
          await navigator.serviceWorker.ready;
        }
      });
      await expect(page.locator('html')).toHaveAttribute('data-sw-ready', 'true', { timeout: 5000 });
    } catch (e) {
      // Service worker disabled or restricted on non-secure test origin
    }
  }
}

test.describe('BeamShare Full Network Matrix File Transfer E2E', () => {
  let testFilePath: string;
  let testFileContent: Buffer;
  let expectedHash: string;

  test.beforeAll(() => {
    // Generate a reproducible test file payload (64KB payload with deterministic data)
    const buffer = Buffer.alloc(64 * 1024);
    for (let i = 0; i < buffer.length; i++) {
      buffer[i] = (i % 256);
    }
    testFileContent = buffer;
    testFilePath = createTestFile('test-transfer-payload.bin', buffer);
    expectedHash = computeHash(buffer);
  });

  test.beforeEach(() => {
    if (!fs.existsSync(testFilePath)) {
      createTestFile('test-transfer-payload.bin', testFileContent);
    }
  });

  test.afterAll(() => {
    stopAllProcesses();
    cleanupTempDir();
  });

  test.afterEach(async ({ page, context }) => {
    try {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    } catch (e) {}
    try {
      await context.clearCookies();
    } catch (e) {}
    try {
      if (!page.isClosed()) {
        await page.evaluate(async () => {
          if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations();
            for (const reg of regs) {
              await reg.unregister();
            }
          }
        }).catch(() => {});
      }
    } catch (e) {}
    stopAllProcesses();
  });

  test('Mode 1: Direct WebRTC P2P Transfer', async ({ page }, testInfo) => {
    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      expect(parsed.webrtcURL).toBeTruthy();
      const url = new URL(parsed.webrtcURL);
      url.searchParams.set('no_stun', '1');
      const webrtcURL = url.toString();

      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });

      await page.goto(webrtcURL);

      // Assert DOM lifecycle states
      // WebRTC mode starts at loading/webrtc -> downloading -> done
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await expect(page.locator('#done-title')).toHaveText(/Transfer complete|File Shared/i);
      await page.screenshot({ path: testInfo.outputPath('webrtc_transfer_done.png') });

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();

      if (downloadPath) {
        const receivedContent = fs.readFileSync(downloadPath);
        const receivedHash = computeHash(receivedContent);
        expect(receivedHash).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) {
        await beamInstance.stop();
      }
    }
  });

  test('Mode 1b: Relay-enabled QR still uses plaintext direct WebRTC correctly', async ({ page }) => {
    const relayInstance = await startRelayServer();
    const beamInstance = startBeamSender({ filePath: testFilePath, relayURL: relayInstance.url });
    try {
      const parsed = await beamInstance.parsedPromise;
      const url = new URL(parsed.webrtcURL);
      expect(url.searchParams.get('enc')).toBe('relay');
      expect(url.searchParams.get('mode')).toBe('webrtc');
      url.searchParams.set('no_stun', '1');

      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.goto(url.toString());
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      await beamInstance.stop();
      await relayInstance.stop();
    }
  });

  test('Mode 2: Direct LAN HTTP Streaming Fallback', async ({ page }, testInfo) => {
    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      expect(parsed.localURL).toBeTruthy();

      await page.goto(parsed.localURL);
      await waitForServiceWorkerReady(page);

      // Should enter ready state displaying file metadata and Download button
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#file-name')).toHaveText(path.basename(testFilePath));
      await waitForServiceWorkerReady(page);

      await page.screenshot({ path: testInfo.outputPath('transfer-matrix-sw-ready.png') });

      const downloadPromise = page.waitForEvent('download', { timeout: 30000 });

      // Click Download File button
      await page.click('#btn-download');

      // State transition: downloading -> done
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await expect(page.locator('#done-title')).toHaveText(/Transfer complete|File Shared/i);

      await page.screenshot({ path: testInfo.outputPath('transfer-matrix-done.png') });

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();

      if (downloadPath) {
        const receivedContent = fs.readFileSync(downloadPath);
        const receivedHash = computeHash(receivedContent);
        expect(receivedHash).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) {
        await beamInstance.stop();
      }
    }
  });

  test('Plain-HTTP LAN page (not a secure context) lets the browser download the file to disk', async ({ page }) => {
    // Serve the page from a real LAN address instead of localhost, which
    // browsers treat as secure. This is what a phone on the same Wi-Fi sees.
    const lanIP = Object.values(os.networkInterfaces())
      .flat()
      .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    test.skip(!lanIP, 'no non-loopback IPv4 address on this machine');

    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath, env: { BEAM_HOST: lanIP! } });
      const parsed = await beamInstance.parsedPromise;

      // The QR link (with mode=webrtc), on the LAN address.
      const lanURL = new URL(parsed.webrtcURL);
      lanURL.hostname = lanIP!;
      const errors: string[] = [];
      page.on('pageerror', err => errors.push(err.message));
      let sawDialog = false;
      page.on('dialog', dialog => { sawDialog = true; dialog.dismiss(); });

      await page.goto(lanURL.toString());
      expect(await page.evaluate(() => window.isSecureContext)).toBe(false);

      // WebRTC is skipped here: the HTTP link is already direct and only a
      // native browser download can stream to disk on this page.
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await expect(page.locator('#mode-label')).toHaveText('Same Wi-Fi · not encrypted');

      const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
      await page.click('#btn-download');
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(path.basename(testFilePath));
      expect(download.url()).toContain('/api/download');

      await expect(page.locator('#state-done')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#done-title')).toHaveText('Download started');

      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }

      // The sender reports which path the transfer used.
      await expect.poll(() => beamInstance!.getOutput(), { timeout: 10000 })
        .toContain('Transfer complete via LAN HTTP');
      expect(sawDialog).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('The LAN link and QR code appear at once when STUN is unreachable, and an early receiver still gets the file', async ({ page }) => {
    // A STUN server that never answers makes ICE gathering wait for the
    // whole discovery timeout (5 s here). The LAN link must not wait for it.
    const started = Date.now();
    const beamInstance = startBeamSender({
      filePath: testFilePath,
      extraArgs: ['--discovery-timeout=5', '--stun-server', 'stun:10.255.255.1:3478'],
    });
    try {
      const parsed = await beamInstance.parsedPromise;
      expect(Date.now() - started).toBeLessThan(3000);
      expect(beamInstance.getOutput()).not.toContain('Waiting for receiver');

      // Open the QR link before the offer exists: the signaling request
      // waits for it, and the transfer then runs over direct WebRTC.
      const url = new URL(parsed.webrtcURL);
      url.searchParams.set('no_stun', '1');
      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.goto(url.toString());
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      const download = await downloadPromise;
      expect(computeHash(fs.readFileSync((await download.path())!))).toBe(expectedHash);
      await expect.poll(() => beamInstance.getOutput(), { timeout: 10000 }).toContain('Waiting for receiver');
    } finally {
      await beamInstance.stop();
    }
  });

  test('A slow relay does not hold back the LAN QR code; the relay QR follows and works', async ({ page }) => {
    const relayInstance = await startRelayServer();
    // A proxy that holds relay registration for 4 s, like a sleeping relay.
    const target = new URL(relayInstance.url);
    const proxy = http.createServer((req, res) => {
      const forward = () => {
        const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        });
        up.on('error', () => { res.statusCode = 502; res.end(); });
        req.pipe(up);
      };
      if (req.url && req.url.startsWith('/relay/register')) setTimeout(forward, 4000); else forward();
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    const proxyURL = `http://127.0.0.1:${(proxy.address() as any).port}`;
    const started = Date.now();
    const beamInstance = startBeamSender({ filePath: testFilePath, relayURL: proxyURL });
    try {
      await expect.poll(() => beamInstance.getOutput(), { timeout: 3500 }).toContain('Same Wi-Fi? Scan this now');
      expect(Date.now() - started).toBeLessThan(3500);
      expect(beamInstance.getOutput()).not.toContain('(global relay)');

      const parsed = await beamInstance.parsedPromise;
      expect(Date.now() - started).toBeGreaterThan(3500);
      const qrCount = () => (beamInstance.getOutput().match(/\(qr url\)/g) || []).length;
      await expect.poll(qrCount, { timeout: 5000 }).toBe(2);
      expect(parsed.relayDisplayURL).toBeTruthy();
      const out = beamInstance.getOutput().replace(/\x1b\[[0-9;]*m/g, '');
      expect(out.indexOf('Same Wi-Fi? Scan this now')).toBeLessThan(out.indexOf('(global relay)'));
      expect(out).toContain('Any network (tries the same Wi-Fi first)');
      const qrURLs = [...out.matchAll(/(http:\/\/[^\s]+)\s+\(qr url\)/g)].map((m) => m[1]);
      expect(qrURLs.length).toBe(2);
      expect(new URL(qrURLs[1]).searchParams.get('s')).toBeTruthy();

      // The relay QR works, and the WebRTC offer that was made after the
      // relay registered reached the relay: the page goes direct.
      await page.goto(qrURLs[1]);
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
    } finally {
      await beamInstance.stop();
      proxy.close();
      await relayInstance.stop();
    }
  });

  test('Mode 2b: Relay share link prefers plaintext LAN HTTP without decrypting it', async ({ page }) => {
    const relayInstance = await startRelayServer();
    const beamInstance = startBeamSender({ filePath: testFilePath, relayURL: relayInstance.url });
    try {
      const parsed = await beamInstance.parsedPromise;
      const relayURL = new URL(parsed.relayDisplayURL!);
      expect(relayURL.searchParams.get('enc')).toBe('relay');
      // Short link: the LAN address and its token stay with the relay session.
      expect(relayURL.searchParams.get('local')).toBeNull();
      expect(relayURL.searchParams.get('token')).toBeNull();
      expect(parsed.relayDisplayURL!.length).toBeLessThan(130);

      // Neither the relay nor the page host may see the LAN token or address.
      const lanToken = new URL(parsed.localURL).searchParams.get('token')!;
      expect(lanToken).toBeTruthy();
      const relayRequests: string[] = [];
      page.on('request', req => {
        if (req.url().startsWith(relayInstance.url)) relayRequests.push(req.url() + ' ' + JSON.stringify(req.headers()));
      });

      await page.goto(relayURL.toString());
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-meta')).toContainText('LAN HTTP');
      expect(relayRequests.length).toBeGreaterThan(0);
      for (const r of relayRequests) expect(r).not.toContain(lanToken);
      expect(page.url()).not.toContain(lanToken);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      await beamInstance.stop();
      await relayInstance.stop();
    }
  });

  test('TURN credentials and the LAN token stay out of links, the QR code and the relay', async ({ page }) => {
    const relayInstance = await startRelayServer();
    const beamInstance = startBeamSender({
      filePath: testFilePath,
      relayURL: relayInstance.url,
      extraArgs: ['--turn-server', 'turn:127.0.0.1:3478', '--turn-username', 'alice-user', '--turn-credential', 's3cret-pass'],
    });
    try {
      const parsed = await beamInstance.parsedPromise;
      const lanToken = new URL(parsed.localURL).searchParams.get('token')!;
      const relayURL = new URL(parsed.relayDisplayURL!);
      const qrLine = parsed.fullOutput.replace(/\x1b\[[0-9;]*m/g, '').match(/(http:\/\/[^\s]+)\s+\(qr url\)/);
      expect(qrLine).toBeTruthy();
      for (const link of [relayURL.toString(), qrLine![1]]) {
        expect(link).not.toContain('s3cret-pass');
        expect(link).not.toContain('alice-user');
        expect(link).not.toContain('turn_');
        expect(link).not.toContain(lanToken);
      }

      const s = relayURL.searchParams.get('s')!;
      // The sealed ICE list arrives with the WebRTC offer, which can follow
      // the first relay update.
      await expect.poll(async () => JSON.parse(await (await fetch(`${relayInstance.url}/api/meta?s=${s}`)).text()).ice_sealed, { timeout: 10000 }).toBeTruthy();
      const meta = await (await fetch(`${relayInstance.url}/api/meta?s=${s}`)).text();
      const offer = await (await fetch(`${relayInstance.url}/api/signal/offer?s=${s}`)).text();
      for (const body of [meta, offer]) {
        expect(body).not.toContain('s3cret-pass');
        expect(body).not.toContain('alice-user');
        expect(body).not.toContain(lanToken);
      }
      const metaJSON = JSON.parse(meta);
      expect(metaJSON.local).toBeUndefined();
      expect(typeof metaJSON.local_sealed).toBe('string');
      expect(typeof metaJSON.ice_sealed).toBe('string');

      // The page opens the sealed values with the key from the fragment.
      await page.goto(relayURL.toString());
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      const opened = await page.evaluate(async (m) => {
        const w = window as any;
        return {
          local: await w.openSealedSecret(m.local_sealed, 'local'),
          ice: await w.openSealedSecret(m.ice_sealed, 'ice'),
        };
      }, metaJSON);
      expect(opened.local).toContain(lanToken);
      expect(JSON.parse(opened.ice).some((s: any) => s.credential === 's3cret-pass')).toBe(true);
    } finally {
      await beamInstance.stop();
      await relayInstance.stop();
    }
  });

  test('Mode 3: Global HTTP Relay Tunneling Fallback', async ({ page }) => {
    let relayInstance: RelayServerInstance | null = null;
    let beamInstance: BeamSenderInstance | null = null;

    try {
      relayInstance = await startRelayServer();
      beamInstance = startBeamSender({
        filePath: testFilePath,
        relayURL: relayInstance.url,
      });

      const parsed = await beamInstance.parsedPromise;
      expect(parsed.relayDisplayURL).toBeTruthy();

      // Modify local parameter to point to an unreachable port (simulate restricted firewalled LAN)
      const relayURL = new URL(parsed.relayDisplayURL!);
      const localVal = relayURL.searchParams.get('local');
      if (localVal) {
        try {
          const localObj = new URL(localVal);
          const token = localObj.searchParams.get('token');
          if (token) {
            relayURL.searchParams.set('local', `http://127.0.0.1:0/?token=${token}`);
          } else {
            relayURL.searchParams.set('local', 'http://127.0.0.1:0');
          }
        } catch (e) {
          relayURL.searchParams.set('local', 'http://127.0.0.1:0');
        }
      } else {
        relayURL.searchParams.set('local', 'http://127.0.0.1:0');
      }

      await page.goto(relayURL.toString());
      await waitForServiceWorkerReady(page);

      // Should connect via relay and reach state-ready
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await expect(page.locator('#file-name')).toHaveText(path.basename(testFilePath));
      await waitForServiceWorkerReady(page);

      const downloadPromise = page.waitForEvent('download', { timeout: 30000 });

      // Click Download button
      await page.click('#btn-download');

      // State transition to downloading -> done via relay stream
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await expect(page.locator('#done-title')).toHaveText(/Transfer complete|File Shared/i);

      const download = await downloadPromise;

      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();

      if (downloadPath) {
        const receivedContent = fs.readFileSync(downloadPath);
        const receivedHash = computeHash(receivedContent);
        expect(receivedHash).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
      if (relayInstance) await relayInstance.stop();
    }
  });

  test('Mode 3b: a relay download cut mid-file resumes from the received bytes and preserves the exact source hash', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Response truncation through route.fulfill is covered in Chromium.');
    let relayInstance: RelayServerInstance | null = null;
    let beamInstance: BeamSenderInstance | null = null;
    const rangeHeaders: Array<string | undefined> = [];
    // Several 64 KiB encrypted frames, so the cut lands after whole frames.
    const bigContent = Buffer.alloc(640 * 1024);
    for (let i = 0; i < bigContent.length; i++) bigContent[i] = (i * 31) % 251;
    const bigPath = createTestFile('test-relay-resume.bin', bigContent);
    try {
      relayInstance = await startRelayServer();
      beamInstance = startBeamSender({ filePath: bigPath, relayURL: relayInstance.url });
      const parsed = await beamInstance.parsedPromise;
      const relayURL = new URL(parsed.relayDisplayURL!);
      relayURL.searchParams.set('local', 'http://127.0.0.1:0');

      await page.route('**/api/download**', async route => {
        rangeHeaders.push(route.request().headers()['range']);
        if (rangeHeaders.length === 1) {
          // Deliver part of the encrypted stream, cutting a frame in two.
          const response = await route.fetch();
          const body = await response.body();
          const part = body.subarray(0, Math.floor(body.length * 0.6));
          await route.fulfill({
            status: 200,
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(part.length) },
            body: part,
          });
          // Let the resumed request reach the relay untouched.
          await page.unroute('**/api/download**');
          return;
        }
        await route.continue();
      });
      page.on('request', req => {
        if (req.url().includes('/api/download') && rangeHeaders.length >= 1 && req.headers()['range']) {
          rangeHeaders.push(req.headers()['range']);
        }
      });

      await page.goto(relayURL.toString());
      await waitForServiceWorkerReady(page);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');

      expect(rangeHeaders.length).toBe(2);
      expect(rangeHeaders[0]).toBeUndefined();
      const resumedFrom = Number(/^bytes=(\d+)-$/.exec(rangeHeaders[1] ?? '')?.[1]);
      expect(resumedFrom).toBeGreaterThan(0);
      expect(resumedFrom % (64 * 1024)).toBe(0);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(computeHash(bigContent));
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
      if (relayInstance) await relayInstance.stop();
    }
  });

  test('Resumed LAN HTTP transfer preserves the exact source hash', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'The seeded OPFS resume fixture is covered in Chromium; WebKit does not expose the same OPFS API in CI.');
    let beamInstance: BeamSenderInstance | null = null;
    const resumeOffset = 16 * 1024;
    const opfsFileName = 'beam_test_resume_prefix';
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      // Hold bootstrap while a real OPFS partial file and resume record are
      // prepared. The next reload exercises the production resume path.
      await page.addInitScript(() => {
        if (!sessionStorage.getItem('__beam_resume_prepared')) {
          (window as any).__BEAM_TEST_ENV__ = true;
        }
      });
      await page.goto(parsed.localURL);
      await page.evaluate(async ({ fileName, offset, prefix }) => {
        const root = await (navigator.storage as any).getDirectory();
        const handle = await root.getFileHandle(fileName, { create: true });
        const writable = await handle.createWritable();
        await writable.write(new Uint8Array(prefix));
        await writable.close();
        localStorage.setItem('beam_resume', JSON.stringify({
          name: 'test-transfer-payload.bin',
          size: 64 * 1024,
          offset,
          opfsFileName: fileName,
        }));
        sessionStorage.setItem('__beam_resume_prepared', '1');
        delete (window as any).__BEAM_TEST_ENV__;
      }, {
        fileName: opfsFileName,
        offset: resumeOffset,
        prefix: Array.from(testFileContent.subarray(0, resumeOffset)),
      });

      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.reload();
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('A dropped download request is retried automatically and preserves the exact source hash', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'The intercepted fetch abort is covered in Chromium; WebKit does not surface it consistently.');
    let beamInstance: BeamSenderInstance | null = null;
    let requests = 0;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      await page.route('**/api/download**', async route => {
        requests++;
        if (requests === 1) {
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      expect(requests).toBe(2);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('A connection cut mid-file resumes from the received bytes and preserves the exact source hash', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Response truncation through route.fulfill is covered in Chromium.');
    let beamInstance: BeamSenderInstance | null = null;
    const rangeHeaders: Array<string | undefined> = [];
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      await page.route('**/api/download**', async route => {
        rangeHeaders.push(route.request().headers()['range']);
        if (rangeHeaders.length === 1) {
          // Deliver only the first half, then end the response.
          const response = await route.fetch();
          const body = await response.body();
          const half = body.subarray(0, Math.floor(body.length / 2));
          await route.fulfill({
            status: 200,
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(half.length) },
            body: half,
          });
          return;
        }
        await route.continue();
      });

      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');

      expect(rangeHeaders.length).toBe(2);
      expect(rangeHeaders[0]).toBeUndefined();
      expect(rangeHeaders[1]).toBe(`bytes=${Math.floor(testFileContent.length / 2)}-`);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('A download refused by the sender reports failure, leaves nothing behind, and Retry preserves the exact source hash', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'The OPFS cleanup assertion is covered in Chromium.');
    let beamInstance: BeamSenderInstance | null = null;
    let refused = false;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      await page.route('**/api/download**', async route => {
        if (!refused) {
          refused = true;
          await route.fulfill({ status: 403, body: 'forbidden' });
          return;
        }
        await route.continue();
      });

      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-error')).toBeVisible({ timeout: 30000 });
      await expect(page.locator('#error-msg')).toContainText(/Download failed/i);

      // A refused transfer must not leave resumable metadata or an OPFS temp
      // file that a later retry could append to accidentally.
      await expect.poll(async () => page.evaluate(async () => {
        const root = await (navigator.storage as any).getDirectory();
        const tempNames: string[] = [];
        for await (const [name] of root.entries()) {
          if (name.startsWith('beam_temp')) tempNames.push(name);
        }
        return {
          resume: localStorage.getItem('beam_resume'),
          tempNames,
        };
      }), { timeout: 10000 }).toEqual({ resume: null, tempNames: [] });

      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-retry');
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  // Picker cancellation is exercised against the real browser storage stack:
  // the CLI sender, LAN HTTP stream, OPFS, Service Worker, and download are
  // all real. Only the native save dialog is replaced, because automation
  // cannot click "Cancel" on it; the stub rejects with the same AbortError a
  // browser raises when the user dismisses the picker. Playwright also sets
  // navigator.webdriver, which production uses to skip the picker entirely,
  // so the page-level getter is overridden to reach the picker branch.
  async function installCancelledSavePicker(page: Page, opts: { disableOPFS?: boolean } = {}) {
    await page.addInitScript(({ disableOPFS }) => {
      Object.defineProperty(Navigator.prototype, 'webdriver', {
        configurable: true,
        get: () => false,
      });
      const calls: Array<{ suggestedName?: string }> = [];
      (window as any).__pickerCalls = calls;
      (window as any).showSaveFilePicker = async (options?: { suggestedName?: string }) => {
        calls.push({ suggestedName: options?.suggestedName });
        throw new DOMException('The user aborted a request.', 'AbortError');
      };
      if (disableOPFS && typeof StorageManager !== 'undefined') {
        // Remove only the OPFS entry point so the next existing fallback runs.
        delete (StorageManager.prototype as any).getDirectory;
      }
    }, { disableOPFS: !!opts.disableOPFS });
  }

  test('Cancelled save picker falls back to OPFS and preserves the exact source hash', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'showSaveFilePicker is a Chromium-only API; Firefox and WebKit never reach the picker branch.');
    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      await installCancelledSavePicker(page);
      const errors: string[] = [];
      page.on('pageerror', err => errors.push(err.message));

      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      expect(await page.evaluate(() => navigator.webdriver)).toBe(false);

      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-download');

      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await expect(page.locator('#state-error')).toBeHidden();
      await expect(page.locator('#done-title')).toHaveText(/Transfer complete/i);
      await expect(page.locator('#done-meta')).toContainText('LAN HTTP (OPFS)');

      // The cancelled picker was really reached, exactly once, for this file.
      expect(await page.evaluate(() => (window as any).__pickerCalls)).toEqual([
        { suggestedName: path.basename(testFilePath) },
      ]);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }

      // A completed fallback transfer leaves no resumable metadata behind.
      expect(await page.evaluate(() => localStorage.getItem('beam_resume'))).toBeNull();

      // ...and no beam_temp_* file in origin-private storage once the browser
      // has saved the download (#326).
      await expect.poll(async () => page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const names: string[] = [];
        for await (const [name] of (root as any).entries()) {
          if (name.startsWith('beam_temp')) names.push(name);
        }
        return names;
      }), { timeout: 20000 }).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('Cancelled save picker without OPFS falls back to the Service Worker pipe', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'showSaveFilePicker is a Chromium-only API; Firefox and WebKit never reach the picker branch.');
    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      await installCancelledSavePicker(page, { disableOPFS: true });
      const errors: string[] = [];
      page.on('pageerror', err => errors.push(err.message));

      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await waitForServiceWorkerReady(page);
      expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
      expect(await page.evaluate(() => typeof (navigator.storage as any).getDirectory)).toBe('undefined');

      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-download');

      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await expect(page.locator('#state-error')).toBeHidden();
      await expect(page.locator('#done-title')).toHaveText(/Transfer complete/i);
      await expect(page.locator('#done-meta')).toContainText('LAN HTTP (SW Pipe)');

      expect(await page.evaluate(() => (window as any).__pickerCalls)).toEqual([
        { suggestedName: path.basename(testFilePath) },
      ]);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }

      expect(await page.evaluate(() => localStorage.getItem('beam_resume'))).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  // These tests rewrite the relay's response with page.route. WebKit does not
  // route requests that a service worker handles, so the page's own service
  // worker is blocked for them; the download then takes the same relay path
  // without it.
  test.describe('tampered relay streams', () => {
    test.use({ serviceWorkers: 'block' });

    test('A relay stream altered in transit is refused and nothing is saved', async ({ page }) => {
      let relayInstance: RelayServerInstance | null = null;
      let beamInstance: BeamSenderInstance | null = null;
      let downloads = 0;
      try {
        relayInstance = await startRelayServer();
        beamInstance = startBeamSender({ filePath: testFilePath, relayURL: relayInstance.url });
        const parsed = await beamInstance.parsedPromise;
        const relayURL = new URL(parsed.relayDisplayURL!);
        relayURL.searchParams.set('local', 'http://127.0.0.1:0');

        await page.route('**/api/download**', async route => {
          const response = await route.fetch();
          const body = Buffer.from(await response.body());
          body[100] ^= 0x01; // one bit inside the first encrypted frame
          await route.fulfill({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body });
        });
        page.on('download', () => { downloads++; });

        await page.goto(relayURL.toString());
        await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
        await page.click('#btn-download');
        await expect(page.locator('#state-error')).toBeVisible({ timeout: 30000 });
        await expect(page.locator('#error-msg')).toContainText(/Download failed/i);
        expect(downloads).toBe(0);
      } finally {
        if (beamInstance) await beamInstance.stop();
        if (relayInstance) await relayInstance.stop();
      }
    });

    test('A relay stream missing its closing frame is refused', async ({ page }) => {
      let relayInstance: RelayServerInstance | null = null;
      let beamInstance: BeamSenderInstance | null = null;
      let downloads = 0;
      try {
        relayInstance = await startRelayServer();
        beamInstance = startBeamSender({ filePath: testFilePath, relayURL: relayInstance.url });
        const parsed = await beamInstance.parsedPromise;
        const relayURL = new URL(parsed.relayDisplayURL!);
        relayURL.searchParams.set('local', 'http://127.0.0.1:0');

        await page.route('**/api/download**', async route => {
          const response = await route.fetch();
          const body = Buffer.from(await response.body());
          // The closing frame is 4 + 12 + 32 + 16 = 64 bytes: every data byte
          // arrives, only the proof that the stream is complete is missing.
          await route.fulfill({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: body.subarray(0, body.length - 64) });
        });
        page.on('download', () => { downloads++; });

        await page.goto(relayURL.toString());
        await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
        await page.click('#btn-download');
        await expect(page.locator('#state-error')).toBeVisible({ timeout: 30000 });
        await expect(page.locator('#error-msg')).toContainText(/closing frame/i);
        expect(downloads).toBe(0);
      } finally {
        if (beamInstance) await beamInstance.stop();
        if (relayInstance) await relayInstance.stop();
      }
    });
  });

  test('A LAN download whose SHA-256 differs from the sender\'s is reported as damaged', async ({ page }) => {
    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      await page.route('**/api/meta**', async route => {
        const response = await route.fetch();
        const meta = await response.json();
        meta.sha256 = '0'.repeat(64);
        await route.fulfill({ response, json: meta });
      });

      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-error')).toBeVisible({ timeout: 30000 });
      await expect(page.locator('#error-msg')).toContainText(/arrived damaged/i);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('Fast mode: a plain relay link goes straight to the browser download and the file can be checked', async ({ page }) => {
    let relayInstance: RelayServerInstance | null = null;
    let beamInstance: BeamSenderInstance | null = null;
    const bigContent = Buffer.alloc(900 * 1024);
    for (let i = 0; i < bigContent.length; i++) bigContent[i] = (i * 13) % 253;
    const bigPath = createTestFile('test-fast-mode.bin', bigContent);
    let offerRequests = 0;
    try {
      relayInstance = await startRelayServer();
      beamInstance = startBeamSender({ filePath: bigPath, relayURL: relayInstance.url, extraArgs: ['--fast'] });
      const parsed = await beamInstance.parsedPromise;
      const relayURL = new URL(parsed.relayDisplayURL!);
      expect(relayURL.searchParams.get('fast')).toBe('1');
      expect(relayURL.searchParams.get('enc')).toBeNull();
      // No key; the LAN address rides in the fragment, never in the query.
      expect(relayURL.hash.startsWith('#l=')).toBe(true);
      expect(relayURL.hash).not.toContain('k=');
      expect(relayURL.search).not.toContain('token');
      relayURL.searchParams.set('local', 'http://127.0.0.1:0');

      page.on('request', req => {
        if (req.url().includes('/api/offer')) offerRequests++;
      });

      await page.goto(relayURL.toString());
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await expect(page.locator('#fast-warning')).toBeVisible();
      const downloadPromise = page.waitForEvent('download', { timeout: 45000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#done-title')).toHaveText('Download started');

      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('test-fast-mode.bin');
      expect(new URL(download.url()).searchParams.get('dl')).toBe('1');
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      expect(computeHash(fs.readFileSync(downloadPath!))).toBe(computeHash(bigContent));
      expect(offerRequests).toBe(0);

      // The page cannot read a browser-managed download, so the user picks it.
      await expect(page.locator('#verify-box')).toBeVisible();
      await page.setInputFiles('#verify-file-input', downloadPath!);
      await expect(page.locator('#verify-result')).toHaveAttribute('data-result', 'match', { timeout: 15000 });

      await page.setInputFiles('#verify-file-input', testFilePath);
      await expect(page.locator('#verify-result')).toHaveAttribute('data-result', 'mismatch', { timeout: 15000 });
    } finally {
      if (beamInstance) await beamInstance.stop();
      if (relayInstance) await relayInstance.stop();
    }
  });

  function makePhotos(prefix: string): Array<{ name: string; path: string; body: Buffer }> {
    const specs: Array<[string, Buffer, number]> = [
      [`${prefix}-a.jpg`, Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 300 * 1024],
      [`${prefix}-b.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 70 * 1024],
      [`${prefix}-c.jpg`, Buffer.from([0xff, 0xd8, 0xff, 0xe1]), 150 * 1024],
    ];
    return specs.map(([name, head, size], k) => {
      const body = Buffer.alloc(size);
      head.copy(body);
      for (let i = head.length; i < size; i++) body[i] = (i * (k + 7)) % 251;
      return { name, path: createTestFile(name, body), body };
    });
  }

  async function saveAllPhotos(page: Page, photos: Array<{ name: string; body: Buffer }>) {
    await expect(page.locator('#photo-results')).toBeVisible();
    await expect(page.locator('#photo-grid .photo-item')).toHaveCount(photos.length);
    const saved = new Map<string, string>();
    const listener = async (d: any) => { saved.set(d.suggestedFilename(), (await d.path()) ?? ''); };
    page.on('download', listener);
    await page.click('#btn-photos-download');
    await expect.poll(() => saved.size, { timeout: 20000 }).toBe(photos.length);
    page.off('download', listener);
    for (const p of photos) {
      const got = saved.get(p.name);
      expect(got, p.name).toBeTruthy();
      await expect.poll(() => fs.existsSync(got!) && computeHash(fs.readFileSync(got!))).toBe(computeHash(p.body));
    }
  }

  test('Several photos from beam send arrive over the LAN as separate photos with matching hashes', async ({ page }) => {
    let beamInstance: BeamSenderInstance | null = null;
    const photos = makePhotos('lan');
    try {
      beamInstance = startBeamSender({ filePath: photos[0].path, extraArgs: [photos[1].path, photos[2].path] });
      const parsed = await beamInstance.parsedPromise;
      await page.goto(parsed.localURL);
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await expect(page.locator('#file-name')).toHaveText('3 photos');
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await saveAllPhotos(page, photos);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('Several photos from beam send arrive over direct WebRTC with matching hashes', async ({ page }) => {
    let beamInstance: BeamSenderInstance | null = null;
    const photos = makePhotos('webrtc');
    try {
      beamInstance = startBeamSender({ filePath: photos[0].path, extraArgs: [photos[1].path, photos[2].path] });
      const parsed = await beamInstance.parsedPromise;
      const url = new URL(parsed.webrtcURL);
      url.searchParams.set('no_stun', '1');
      await page.goto(url.toString());
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-meta')).toContainText('Direct WebRTC');
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await saveAllPhotos(page, photos);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('Several photos from beam send arrive over the relay, names hidden from the relay', async ({ page }) => {
    let relayInstance: RelayServerInstance | null = null;
    let beamInstance: BeamSenderInstance | null = null;
    const photos = makePhotos('relay');
    try {
      relayInstance = await startRelayServer();
      beamInstance = startBeamSender({ filePath: photos[0].path, relayURL: relayInstance.url, extraArgs: [photos[1].path, photos[2].path] });
      const parsed = await beamInstance.parsedPromise;
      const relayURL = new URL(parsed.relayDisplayURL!);
      relayURL.searchParams.set('local', 'http://127.0.0.1:0');
      await page.addInitScript(() => {
        (window as any).RTCPeerConnection = class { constructor() { throw new Error('relay only in this test'); } };
      });

      const metaBodies: string[] = [];
      page.on('response', async (res) => {
        if (res.url().includes('/api/meta')) metaBodies.push(await res.text().catch(() => ''));
      });
      await page.goto(relayURL.toString());
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await page.click('#btn-download');
      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });
      await expect(page.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');
      await saveAllPhotos(page, photos);
      // The relay metadata names only the count, never a photo.
      expect(metaBodies.length).toBeGreaterThan(0);
      for (const body of metaBodies) {
        for (const p of photos) expect(body).not.toContain(p.name);
      }
    } finally {
      if (beamInstance) await beamInstance.stop();
      if (relayInstance) await relayInstance.stop();
    }
  });

  test('A direct WebRTC channel that dies mid-transfer continues over HTTP and the file matches', async ({ page }) => {
    let beamInstance: BeamSenderInstance | null = null;
    try {
      const big = nodeCrypto.randomBytes(24 * 1024 * 1024);
      const bigPath = createTestFile('test-webrtc-failover.bin', big);
      const bigHash = computeHash(big);
      beamInstance = startBeamSender({ filePath: bigPath });
      const parsed = await beamInstance.parsedPromise;

      // Close the channel after a few hundred KB have arrived.
      await page.addInitScript(() => {
        const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
        if (!desc || !desc.set) return;
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          configurable: true,
          get: desc.get,
          set(fn) {
            let n = 0;
            const channel = this;
            desc.set!.call(this, function (this: unknown, e: MessageEvent) {
              if (typeof e.data !== 'string' && ++n === 12) {
                setTimeout(() => channel.close(), 0);
              }
              return fn && fn.call(this, e);
            });
          },
        });
      });

      const logs: string[] = [];
      page.on('console', (m) => { logs.push(m.text()); });
      const url = new URL(parsed.webrtcURL);
      url.searchParams.set('no_stun', '1');
      const downloadPromise = page.waitForEvent('download', { timeout: 60000 });
      await page.goto(url.toString());

      await expect(page.locator('#state-done')).toBeVisible({ timeout: 60000 });
      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(bigHash);
      }
      // The channel really was cut, and the page switched transports.
      expect(logs.some(l => l.includes('WebRTC failed, falling back to HTTP'))).toBe(true);
    } finally {
      if (beamInstance) await beamInstance.stop();
    }
  });

  test('Mode 4: Seamless Automatic Fallback on WebRTC Failure', async ({ page }) => {
    let beamInstance: BeamSenderInstance | null = null;
    try {
      beamInstance = startBeamSender({ filePath: testFilePath });
      const parsed = await beamInstance.parsedPromise;

      // Abort WebRTC signaling API requests to simulate WebRTC connection failure
      await page.route('**/api/signal/**', (route) => route.abort());

      const url = new URL(parsed.localURL);
      url.searchParams.set('mode', 'webrtc');
      const fallbackURL = url.toString();

      await page.goto(fallbackURL);
      await waitForServiceWorkerReady(page);

      // WebRTC attempt will fail due to aborted signaling, and app should seamlessly transition to HTTP ready state
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#file-name')).toHaveText(path.basename(testFilePath));
      await waitForServiceWorkerReady(page);

      // Unregister route interceptor after WebRTC failure fallback completes
      await page.unroute('**/api/signal/**');

      await waitForServiceWorkerReady(page);

      const downloadPromise = page.waitForEvent('download', { timeout: 30000 });

      await page.click('#btn-download');

      await expect(page.locator('#state-done')).toBeVisible({ timeout: 45000 });

      const download = await downloadPromise;

      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();

      if (downloadPath) {
        const receivedContent = fs.readFileSync(downloadPath);
        const receivedHash = computeHash(receivedContent);
        expect(receivedHash).toBe(expectedHash);
      }
    } finally {
      if (beamInstance) {
        await beamInstance.stop();
      }
    }
  });
});
