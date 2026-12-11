import { test, expect, Page } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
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

  test('Mode 2b: Relay share link prefers plaintext LAN HTTP without decrypting it', async ({ page }) => {
    const relayInstance = await startRelayServer();
    const beamInstance = startBeamSender({ filePath: testFilePath, relayURL: relayInstance.url });
    try {
      const parsed = await beamInstance.parsedPromise;
      const relayURL = new URL(parsed.relayDisplayURL!);
      expect(relayURL.searchParams.get('enc')).toBe('relay');

      await page.goto(relayURL.toString());
      await expect(page.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
      await page.click('#btn-download');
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
