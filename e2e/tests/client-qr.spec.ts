import { test, expect } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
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
      // The browser sender's relay stream carries the file's SHA-256.
      await expect(receiverPage.locator('#done-integrity')).toHaveAttribute('data-integrity', 'match');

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
  test('Web Sender keeps serving a receiver that reconnects after its connection was cut, and the file matches', async ({ page, browser }) => {
    relayServer = await startRelayServer();
    const big = crypto.randomBytes(14 * 1024 * 1024);
    const bigPath = createTestFile('sender-repoll.bin', big);
    const expectedHash = computeHash(big);
    const receiverPage = await browser.newPage();

    try {
      await page.goto(`${relayServer.url}/`);
      await page.evaluate(() => {
        document.getElementById('tab-header')?.classList.remove('hidden');
        document.getElementById('tab-send')?.click();
      });
      await page.locator('#sender-file-input').setInputFiles(bigPath);
      await page.waitForSelector('#btn-start-share:not([disabled])');
      await page.click('#btn-start-share');
      await expect(page.locator('#send-url-input')).toHaveValue(/enc=all/);
      const shareURL = await page.inputValue('#send-url-input');

      // WebRTC off; the first relay download is cut after ~3 MB, as if the
      // phone lost its connection, so the receiver asks for the rest again.
      await receiverPage.addInitScript(() => {
        (window as any).RTCPeerConnection = class {
          constructor() { throw new Error('forced WebRTC failure'); }
        };
        const realFetch = window.fetch.bind(window);
        let cut = false;
        (window as any).__cutDone = false;
        window.fetch = async (input: any, init?: any) => {
          const res = await realFetch(input, init);
          const u = String(typeof input === 'string' ? input : input.url);
          if (cut || !u.includes('/api/download') || !res.body) return res;
          cut = true;
          const reader = res.body.getReader();
          let seen = 0;
          const body = new ReadableStream({
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) { controller.close(); return; }
              seen += value.length;
              controller.enqueue(value);
              if (seen > 3 * 1024 * 1024) {
                (window as any).__cutDone = true;
                reader.cancel().catch(() => {});
                controller.error(new TypeError('network error (simulated)'));
              }
            },
          });
          return new Response(body, { status: res.status, headers: res.headers });
        };
      });
      const downloadPromise = receiverPage.waitForEvent('download', { timeout: 40000 });
      await receiverPage.goto(shareURL);
      await expect(receiverPage.locator('#state-ready')).toBeVisible({ timeout: 20000 });
      await waitForServiceWorkerReady(receiverPage);
      await receiverPage.click('#btn-download');
      await expect(receiverPage.locator('#state-done')).toBeVisible({ timeout: 40000 });
      expect(await receiverPage.evaluate(() => (window as any).__cutDone)).toBe(true);

      const download = await downloadPromise;
      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      if (downloadPath) {
        expect(computeHash(fs.readFileSync(downloadPath))).toBe(expectedHash);
      }
      await expect(page.locator('#send-status-label')).toHaveText('Transfer Complete!', { timeout: 30000 });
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
  for (const route of ['direct WebRTC', 'the encrypted relay'] as const) {
    test(`Web Sender sends several photos browser to browser over ${route} and every photo hash matches`, async ({ page, browser }) => {
      relayServer = await startRelayServer();
      const receiverPage = await browser.newPage();
      const photos = [
        ['b2b-a.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 260 * 1024],
        ['b2b-b.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 90 * 1024],
        ['b2b-c.webp', Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'), 40 * 1024],
      ].map(([name, head, size], k) => {
        const body = Buffer.alloc(size as number);
        (head as Buffer).copy(body);
        for (let i = (head as Buffer).length; i < body.length; i++) body[i] = (i * (k + 3)) % 249;
        return { name: name as string, path: createTestFile(name as string, body), body };
      });
      try {
        await page.goto(`${relayServer.url}/`);
        await page.evaluate(() => {
          document.getElementById('tab-header')?.classList.remove('hidden');
          document.getElementById('tab-send')?.click();
        });
        await page.locator('#sender-file-input').setInputFiles(photos.map((p) => p.path));
        await expect(page.locator('#sender-file-name')).toHaveText('3 photos');
        await page.click('#btn-start-share');
        await expect(page.locator('#send-url-input')).toHaveValue(/enc=all/);
        const shareURL = await page.inputValue('#send-url-input');

        if (route === 'the encrypted relay') {
          await receiverPage.addInitScript(() => {
            (window as any).RTCPeerConnection = class { constructor() { throw new Error('relay only in this test'); } };
          });
        }
        await receiverPage.goto(shareURL);
        if (route === 'the encrypted relay') {
          await expect(receiverPage.locator('#state-ready')).toBeVisible({ timeout: 20000 });
          await receiverPage.click('#btn-download');
        }
        await expect(receiverPage.locator('#state-done')).toBeVisible({ timeout: 45000 });
        await expect(receiverPage.locator('#photo-grid .photo-item')).toHaveCount(3);

        const saved = new Map<string, string>();
        receiverPage.on('download', async (d) => { saved.set(d.suggestedFilename(), (await d.path()) ?? ''); });
        await receiverPage.click('#btn-photos-download');
        await expect.poll(() => saved.size, { timeout: 20000 }).toBe(3);
        for (const p of photos) {
          const got = saved.get(p.name);
          expect(got, p.name).toBeTruthy();
          await expect.poll(() => fs.existsSync(got!) && computeHash(fs.readFileSync(got!))).toBe(computeHash(p.body));
        }
      } finally {
        await receiverPage.close();
        if (relayServer) await relayServer.stop();
      }
    });
  }
});
