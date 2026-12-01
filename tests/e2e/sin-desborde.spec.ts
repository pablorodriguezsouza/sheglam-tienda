import { expect, test } from '@playwright/test';

// Ninguna página puede tener scroll horizontal (en mobile además rompe las barras fijas).
for (const ruta of ['/', '/categoria/calzas', '/producto/calza-scrunch', '/buscar?q=calza', '/promo', '/coleccion/drop-verano', '/preguntas-frecuentes', '/privacidad', '/no-existe']) {
  test(`sin desborde horizontal en ${ruta}`, async ({ page }) => {
    await page.goto(ruta);
    const { ancho, scroll } = await page.evaluate(() => ({
      ancho: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    expect(scroll).toBeLessThanOrEqual(ancho);
  });
}
