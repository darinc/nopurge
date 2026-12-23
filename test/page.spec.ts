import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { writeStl } from '../src/core/mesh.ts';
import { creature } from '../src/core/shapes.ts';

const stl = { name: 'My model.stl', mimeType: 'model/stl', buffer: Buffer.from(writeStl(creature())) };
const ready = (page: Page) => expect(page.locator('#download')).toBeEnabled();

async function download(page: Page) {
  const started = page.waitForEvent('download');
  await page.click('#download');
  const file = await started;
  return { name: file.suggestedFilename(), files: unzipSync(readFileSync((await file.path())!)) };
}

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => { throw e; });
  await page.goto('/');
});

test('opens with a sample on show', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#caption')).toHaveText('Bird');
  await expect(page.locator('#stats')).toContainText('30');
});

test('more linger means fewer changes', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#linger-out')).toHaveText('None');
  await page.locator('#linger').fill('5');
  await expect(page.locator('#linger-out')).toHaveText('+5 layers');
  await expect(page.locator('#stats dd').first()).toHaveText('8');
});

test('an STL becomes a project with the chosen colours and changes', async ({ page }) => {
  await page.setInputFiles('#file', stl);
  await expect(page.locator('#caption')).toHaveText('My model.stl');
  await page.locator('#linger').fill('10');
  await page.click('[aria-label="Remove colour 4"]');
  await page.fill('[aria-label="Hex code of colour 2"]', '00ae42');
  await page.locator('[aria-label="Hex code of colour 2"]').blur();
  const changes = await page.locator('#stats dd').first().innerText();
  expect(Number(changes)).toBeGreaterThan(5);
  const { name, files } = await download(page);
  expect(name).toBe('My model-nopurge.3mf');
  const config = JSON.parse(strFromU8(files['Metadata/project_settings.config']));
  expect(config.filament_colour).toEqual(['#F0684A', '#00AE42', '#F5F1E6']);
  expect(config.enable_prime_tower).toBe('0');
  expect(strFromU8(files['Metadata/custom_gcode_per_layer.xml']).match(/type="2"/g)).toHaveLength(Number(changes));
  await expect(page.locator('#howto')).toHaveAttribute('open', '');

  // The download can be opened again, and keeps its own settings.
  await page.setInputFiles('#file', { name: 'again.3mf', mimeType: '', buffer: Buffer.from(zipSync(files, { level: 0 })) });
  await expect(page.locator('#caption')).toHaveText('again.3mf');
  await expect(page.locator('#height-row')).toBeHidden();
});

test('warns about too few bands, and about colours that touch', async ({ page }) => {
  await ready(page);
  await page.locator('#linger').fill('30');
  await expect(page.locator('#advice')).toContainText('a few bands');
  await page.fill('[aria-label="Hex code of colour 4"]', '#F0684A');
  await page.locator('[aria-label="Hex code of colour 4"]').blur();
  await expect(page.locator('#advice')).toContainText('followed by the first');
  await expect(page.locator('#download')).toBeDisabled();
});

test('every combination uses the ticked blends and no others', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#combinations')).toBeHidden();
  await page.selectOption('#order', 'every');
  const boxes = page.locator('#blends input');
  await expect(boxes).toHaveCount(6); // black is listed twice
  await page.fill('[aria-label="Hex code of colour 4"]', '#00AE42');
  await page.locator('[aria-label="Hex code of colour 4"]').blur();
  await expect(boxes).toHaveCount(12);
  for (const box of await boxes.all()) await expect(box).toBeChecked();

  const blends = async () => {
    const { files } = await download(page);
    const spools: string[] = JSON.parse(strFromU8(files['Metadata/project_settings.config'])).filament_colour;
    const fed = [...strFromU8(files['Metadata/custom_gcode_per_layer.xml']).matchAll(/type="2" extruder="(\d)"/g)].map((m) => spools[Number(m[1]) - 1]);
    return new Set([spools[0], ...fed].slice(0, -1).map((c, i) => `${c} to ${fed[i]}`));
  };
  expect((await blends()).size).toBe(12);

  await page.getByLabel('#F0684A to #141414').uncheck();
  await page.getByLabel('#00AE42 to #F5F1E6').uncheck();
  const left = await blends();
  expect(left.size).toBe(10);
  expect(left).not.toContain('#F0684A to #141414');
  expect(left).not.toContain('#00AE42 to #F5F1E6');

  // Ticks follow their colour when it is moved.
  await page.click('[aria-label="Move down colour 1"]');
  await expect(page.getByLabel('#F0684A to #141414')).not.toBeChecked();

});

test('says when blends do not fit, or cannot repeat', async ({ page }) => {
  await ready(page);
  await page.selectOption('#order', 'every');
  const boxes = page.locator('#blends input');
  await page.locator('#linger').fill('8');
  await expect(page.locator('#advice')).toContainText('of the 6 blends fit');
  for (const box of await boxes.all()) await box.uncheck();
  await expect(page.locator('#advice')).toContainText('lead back');
  await expect(page.locator('#download')).toBeDisabled();
});

test('files it cannot use say why', async ({ page }) => {
  await ready(page);
  const upload = (name: string, body: Uint8Array) => page.setInputFiles('#file', { name, mimeType: '', buffer: Buffer.from(body) });
  await upload('part.step', strToU8('x'));
  await expect(page.locator('#error')).toContainText('.stl and .3mf');
  await upload('broken.stl', strToU8('solid nothing'));
  await expect(page.locator('#error')).toContainText('no readable triangles');
  await upload('a1.3mf', zipSync({ '3D/3dmodel.model': strToU8('<model/>'), 'Metadata/project_settings.config': strToU8('{"printer_model":"Bambu Lab A1","nozzle_diameter":["0.4"]}') }));
  await expect(page.locator('#error')).toContainText('Bambu Lab A1');
  await page.click('[data-sample=dome]');
  await ready(page);
  await expect(page.locator('#error')).toBeHidden();
});
