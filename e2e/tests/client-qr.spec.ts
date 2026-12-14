import { test, expect } from '@playwright/test';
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

async function waitForServiceWorkerReady(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => document.documentElement.getAttribute('data-sw-ready') === 'true', null, { timeout: 5000 });
}

test.describe('Client-Side QR Code Rendering & Privacy E2E Tests', () => {
  let relayServer: RelayServerInstance | null = null;
  let testFilePath: string;

  test.beforeAll(() => {
    const buffer = Buffer.from('BeamShare Local QR Test Payload Data', 'utf8');
    testFilePath = createTestFile('qr-test-payload.txt', buffer);
  });

  test.afterAll(() => {
    stopAllProcesses();
    cleanupTempDir();
  });

  test.afterEach(() => {
    stopAllProcesses();
  });

  test('Web Sender generates QR code client-side without third-party requests', async ({ page }, testInfo) => {
    relayServer = await startRelayServer();
    const relayAddr = relayServer.url;

    let thirdPartyQRRequestMade = false;

    // Monitor network requests
    page.on('request', (request) => {
      const url = request.url();
      if (url.includes('qrserver.com') || (request.resourceType() === 'image' && !url.startsWith('http://localhost') && !url.startsWith('http://127.0.0.1') && !url.startsWith('data:'))) {
        thirdPartyQRRequestMade = true;
      }
    });

    // Abort any external third party calls if attempted
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.includes('qrserver.com')) {
        return route.abort();
      }
      return route.continue();
    });

    // Open Gaze web receiver/sender page on relay server
    await page.goto(`${relayAddr}/`);

    // Switch to "Send" tab
    await page.evaluate(() => {
      const tabHeader = document.getElementById('tab-header');
      if (tabHeader) tabHeader.classList.remove('hidden');
      if (typeof (window as any).switchTab === 'function') {
        (window as any).switchTab('send');
      } else {
        const sendBtn = document.getElementById('tab-send');
        sendBtn?.click();
      }
    });

    // Upload test file
    const fileInput = page.locator('#sender-file-input');
    await fileInput.setInputFiles(testFilePath);

    // Wait for "Start P2P Sharing" button to be visible and click it
    await page.waitForSelector('#btn-start-share:not([disabled])');
    await page.click('#btn-start-share');

    // Wait for QR code element to appear
    const qrCanvas = page.locator('#send-qr-canvas');
    const qrImg = page.locator('#send-qr-img');
    await expect(page.locator('#send-qr-canvas, #send-qr-img').filter({ hasText: '' }).locator('visible=true')).toBeVisible();

    // Verify image source is a local data URI
    const src = await qrImg.getAttribute('src');
    expect(src).toBeTruthy();
    expect(src?.startsWith('data:image/')).toBe(true);
    expect(src?.includes('api.qrserver.com')).toBe(false);

    // Confirm no network requests were sent to qrserver.com or third-party image services
    expect(thirdPartyQRRequestMade).toBe(false);

    // Verify share link input contains the #k= encryption key fragment
    const urlInputValue = await page.inputValue('#send-url-input');
    expect(urlInputValue).toContain('#k=');

    // Capture screenshot for visual verification
    const screenshotPath = testInfo.outputPath('client_qr_verification.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });

    // Validate that screenshot exists
    expect(fs.existsSync(screenshotPath)).toBe(true);
  });

  test('Web Sender encrypted relay HTTP fallback transfers when WebRTC is unavailable', async ({ page, browser }) => {
    relayServer = await startRelayServer();
    const expectedHash = computeHash(fs.readFileSync(testFilePath));
    const receiverPage = await browser.newPage();

    try {
      await page.goto(`${relayServer.url}/`);
      await page.evaluate(() => {
        document.getElementById('tab-header')?.classList.remove('hidden');
        document.getElementById('tab-send')?.click();
      });
      await page.locator('#sender-file-input').setInputFiles(testFilePath);
      await page.waitForSelector('#btn-start-share:not([disabled])');
      await page.click('#btn-start-share');
      await expect(page.locator('#send-url-input')).toHaveValue(/enc=all/);

      const shareURL = await page.inputValue('#send-url-input');
      expect(new URL(shareURL).searchParams.get('enc')).toBe('all');

      // Force only the receiver's WebRTC attempt to fail. The receiver must
      // then use the encrypted relay HTTP path exposed by enc=all.
      await receiverPage.addInitScript(() => {
        (window as any).RTCPeerConnection = class {
          constructor() {
            throw new Error('forced WebRTC failure for relay fallback test');
          }
        };
      });
      const downloadPromise = receiverPage.waitForEvent('download', { timeout: 45000 });
      await receiverPage.goto(shareURL);
      await expect(receiverPage.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await waitForServiceWorkerReady(receiverPage);
      await receiverPage.click('#btn-download');
      await expect(receiverPage.locator('#state-done')).toBeVisible({ timeout: 45000 });

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
    } finally {
      await receiverPage.close();
      if (relayServer) await relayServer.stop();
    }
  });
  test('Web Sender in Fast mode sends a plain relay stream the receiver downloads natively', async ({ page, browser }) => {
    relayServer = await startRelayServer();
    const expectedHash = computeHash(fs.readFileSync(testFilePath));
    const receiverPage = await browser.newPage();
    let senderPeerConnections = 0;

    try {
      await page.exposeFunction('countPeerConnection', () => { senderPeerConnections++; });
      await page.addInitScript(() => {
        const Original = (window as any).RTCPeerConnection;
        (window as any).RTCPeerConnection = function (...args: any[]) {
          (window as any).countPeerConnection();
          return new Original(...args);
        };
      });
      await page.goto(`${relayServer.url}/`);
      await page.evaluate(() => {
        document.getElementById('tab-header')?.classList.remove('hidden');
        document.getElementById('tab-send')?.click();
      });
      await page.locator('#sender-file-input').setInputFiles(testFilePath);
      await page.waitForSelector('#btn-start-share:not([disabled])');
      await page.check('#sender-fast-mode');
      await page.click('#btn-start-share');
      await expect(page.locator('#send-url-input')).toHaveValue(/fast=1/);
      await expect(page.locator('#send-fast-warning')).toBeVisible();

      const shareURL = new URL(await page.inputValue('#send-url-input'));
      expect(shareURL.hash).toBe('');
      expect(shareURL.searchParams.get('enc')).toBeNull();
      expect(senderPeerConnections).toBe(0);

      const downloadPromise = receiverPage.waitForEvent('download', { timeout: 45000 });
      await receiverPage.goto(shareURL.toString());
      await expect(receiverPage.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await expect(receiverPage.locator('#fast-warning')).toBeVisible();
      await receiverPage.click('#btn-download');
      await expect(receiverPage.locator('#done-title')).toHaveText('Download started', { timeout: 15000 });

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      expect(computeHash(fs.readFileSync(downloadPath!))).toBe(expectedHash);

      // The sender publishes the digest for a plain session; the receiver can check the file.
      await receiverPage.setInputFiles('#verify-file-input', downloadPath!);
      await expect(receiverPage.locator('#verify-result')).toHaveAttribute('data-result', 'match', { timeout: 15000 });
    } finally {
      await receiverPage.close();
      if (relayServer) await relayServer.stop();
    }
  });
});
