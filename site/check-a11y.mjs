import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'astro';

function contrastRatio(rgbA, rgbB) {
  const lum = (rgb) => {
    const [r, g, b] = rgb.match(/\d+/g).map((v) => {
      const c = Number(v) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = lum(rgbA);
  const l2 = lum(rgbB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

const server = await preview({ server: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, colorScheme: 'light' });
  const base = 'http://127.0.0.1:' + server.port + '/repo-knowledge/';
  let checkedTableWraps = 0;

  for (const path of [
    '',
    'handbook/audit-framework/',
    'handbook/beginners/',
    'handbook/getting-started/',
    'handbook/',
    'handbook/mcp-server/',
    'handbook/operations/',
    'handbook/reference/',
    'handbook/security/',
    'handbook/usage/',
  ]) {
    assert.equal((await page.goto(base + path)).status(), 200);
    assert.equal(await page.locator('h1').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, path);
    if (path) {
      const ratio = await page.evaluate(() => {
        const root = document.documentElement;
        const probe = document.createElement('a');
        root.append(probe);
        const luminance = (name) => {
          probe.style.color = 'var(--sl-color-' + name + ')';
          const [r, g, b] = getComputedStyle(probe).color.match(/\d+/g).map((v) => {
            const c = v / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const out = (luminance('bg') + 0.05) / (luminance('text-accent') + 0.05);
        probe.remove();
        return out;
      });
      assert.ok(ratio >= 4.5, path + ' contrast ' + ratio);

      // bb1a9516: every handbook table must be inside a keyboard-focusable .st-table-wrap
      const tableAudit = await page.evaluate(() => {
        const tables = [...document.querySelectorAll('.sl-markdown-content table')];
        return tables.map((t) => {
          const wrap = t.closest('.st-table-wrap');
          const theadThs = [...t.querySelectorAll('thead th')];
          return {
            wrapped: !!wrap,
            tabindex: wrap?.getAttribute('tabindex'),
            role: wrap?.getAttribute('role'),
            ariaLabel: wrap?.getAttribute('aria-label'),
            overflowX: wrap ? getComputedStyle(wrap).overflowX : null,
            tableDisplay: getComputedStyle(t).display,
            missingScope: theadThs.filter((th) => th.getAttribute('scope') !== 'col').length,
          };
        });
      });
      for (const t of tableAudit) {
        checkedTableWraps += 1;
        assert.equal(t.wrapped, true, `${path} table missing .st-table-wrap`);
        assert.equal(t.tabindex, '0', `${path} .st-table-wrap missing tabindex=0`);
        assert.equal(t.role, 'group', `${path} .st-table-wrap missing role=group`);
        assert.ok(t.ariaLabel && t.ariaLabel.length > 0, `${path} .st-table-wrap missing aria-label`);
        assert.equal(t.overflowX, 'auto', `${path} .st-table-wrap overflow-x must be auto`);
        assert.equal(t.tableDisplay, 'table', `${path} inner table display must be table`);
        assert.equal(t.missingScope, 0, `${path} thead th missing scope=col`);
      }

      console.log(path, ratio.toFixed(2), `tables=${tableAudit.length}`);
      continue;
    }

    for (const selector of ['[data-copy-card] pre']) {
      const regions = page.locator(selector);
      assert.ok(await regions.count());
      for (const region of await regions.all()) {
        assert.equal(await region.getAttribute('tabindex'), '0');
        assert.ok(await region.getAttribute('aria-label'));
        assert.equal(await region.evaluate((el) => getComputedStyle(el).overflowX), 'auto');
      }
    }
    await page.keyboard.press('Tab');
    const footer = page.locator('footer a').first();
    await footer.focus({ timeout: 3000 });
    assert.equal(await footer.evaluate((el) => getComputedStyle(el).outlineColor), 'rgb(167, 243, 208)');
    assert.equal(await page.locator('button[data-site-theme-copy]').first().evaluate((el) => getComputedStyle(el).borderColor), 'rgb(113, 113, 122)');
  }
  assert.ok(checkedTableWraps >= 10, `expected >= 10 handbook tables checked, got ${checkedTableWraps}`);

  // 3a9657c9: Desktop light-mode Starlight Search button (WCAG 2.5.3 Label in Name + 1.4.11 border contrast)
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  assert.equal((await desktop.goto(base + 'handbook/')).status(), 200);
  await desktop.waitForSelector('button[data-open-modal]:not([disabled])');

  const btnInfo = await desktop.evaluate(() => {
    const btn = document.querySelector('button[data-open-modal]');
    const style = getComputedStyle(btn);
    return {
      ariaLabel: btn.getAttribute('aria-label'),
      text: btn.textContent.replace(/\s+/g, ' ').trim(),
      borderColor: style.borderTopColor,
      bgColor: style.backgroundColor,
    };
  });
  // No mismatched aria-label overriding visible label + shortcut text
  assert.equal(btnInfo.ariaLabel, null, 'button[data-open-modal] must not override accessible name with aria-label');
  assert.ok(btnInfo.text.toLowerCase().includes('search'), `visible text should include Search, got ${btnInfo.text}`);
  const btnBorderRatio = contrastRatio(btnInfo.borderColor, btnInfo.bgColor);
  assert.ok(btnBorderRatio >= 3.0, `button[data-open-modal] border contrast ${btnBorderRatio.toFixed(2)} < 3.0`);

  // Open search modal and verify unfocused Pagefind input border contrast >= 3.0:1
  await desktop.click('button[data-open-modal]');
  const searchInput = desktop.locator('#starlight__search .pagefind-ui__search-input');
  await searchInput.waitFor({ state: 'visible', timeout: 5000 });
  await searchInput.evaluate((el) => el.blur());
  const inputColors = await searchInput.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      borderColor: style.borderTopColor,
      bgColor: style.backgroundColor,
    };
  });
  const inputBorderRatio = contrastRatio(inputColors.borderColor, inputColors.bgColor);
  assert.ok(inputBorderRatio >= 3.0, `pagefind input border contrast ${inputBorderRatio.toFixed(2)} < 3.0`);
  console.log(`desktop-search btnBorder=${btnBorderRatio.toFixed(2)} inputBorder=${inputBorderRatio.toFixed(2)} tablesChecked=${checkedTableWraps}`);
  await desktop.close();
} finally {
  await browser?.close();
  await server.stop();
}
