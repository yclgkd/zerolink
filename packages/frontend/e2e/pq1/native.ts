import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, type Page, test } from '@playwright/test';

const {
  PQ1_BROWSER_A: primary,
  PQ1_BROWSER_B: secondary,
  PQ1_BROWSER_LEGACY: legacy,
} = process.env;
const url = 'http://127.0.0.1:4197/e2e/pq1/';

async function run<T>(
  profile: string,
  binary: string | undefined,
  operation: (page: Page) => Promise<T>
) {
  const context = await chromium.launchPersistentContext(
    profile,
    binary ? { executablePath: binary } : {}
  );
  try {
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForFunction(() => !!window.probe);
    const version = context.browser()?.version();
    if (!version) throw new Error('Cannot identify browser build');
    return { version, value: await operation(page) };
  } finally {
    await context.close();
  }
}

test('a browser without X-Wing cannot establish a channel', async () => {
  await run('', legacy, async (page) => {
    // Bundled Chromium may already support X-Wing. A supplied legacy build runs unmodified.
    if (!legacy) {
      await page.evaluate(() =>
        Object.defineProperty(crypto.subtle, 'generateKey', {
          value: () => {
            throw new DOMException('Not supported', 'NotSupportedError');
          },
        })
      );
    }
    expect(await page.evaluate(() => window.probe.supportsNativeXWing())).toBe(false);
    expect(await page.evaluate(() => window.probe.lock())).toEqual({
      code: 'KEM_UNAVAILABLE',
      begins: 0,
      publicKey: '',
    });
  });
});

for (const [name, receiver, sender] of [
  ['A to B', secondary, primary],
  ['B to A', primary, secondary],
] as const) {
  test(`native interop, restart and recovery ${name}`, async () => {
    if (!receiver || !sender)
      throw new Error('Set PQ1_BROWSER_A and PQ1_BROWSER_B to distinct native-capable builds');
    const root = await mkdtemp(join(tmpdir(), 'zerolink-pq1-'));
    const profile = join(root, 'receiver');
    try {
      const first = await run(profile, receiver, async (page) => {
        expect(await page.evaluate(() => window.probe.supportsNativeXWing())).toBe(true);
        await page.evaluate(() => window.probe.fixed());
        await page.evaluate(() => window.probe.mlKemOnly());
        await page.evaluate(() => window.probe.abortReservation());
        const tab = await page.context().newPage();
        await tab.goto(url);
        await tab.waitForFunction(() => !!window.probe);
        const attempts = await Promise.all(
          [page, tab].map((p) => p.evaluate(() => window.probe.lock()))
        );
        const committed = attempts.filter((attempt) => attempt.publicKey);
        expect(committed).toHaveLength(1);
        expect(committed[0]?.code).toBe('LOCK_PENDING');
        return committed[0]?.publicKey ?? '';
      });
      const other = await run(join(root, 'sender'), sender, (page) =>
        page.evaluate((raw) => window.probe.send(raw), first.value)
      );
      expect(other.version).not.toBe(first.version);
      test
        .info()
        .annotations.push({ type: 'builds', description: `${other.version} to ${first.version}` });
      await run(profile, receiver, async (page) => {
        await page.evaluate((raw) => window.probe.confirm(raw), first.value);
        await page.evaluate((packet) => window.probe.receive(packet), other.value);
        await page.evaluate((packet) => window.probe.negative(packet), other.value);
        await page.evaluate(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
        await expect(page.evaluate(() => window.probe.recover())).rejects.toThrow();
        await page.reload();
        await page.waitForFunction(() => !!window.probe);
        await page.evaluate(() =>
          Object.defineProperty(crypto.subtle, 'decapsulateKey', { value: undefined })
        );
        await expect(
          page.evaluate((packet) => window.probe.receive(packet), other.value)
        ).rejects.toThrow();
      });
      await run(profile, receiver, (page) =>
        page.evaluate((packet) => window.probe.receive(packet), other.value)
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
