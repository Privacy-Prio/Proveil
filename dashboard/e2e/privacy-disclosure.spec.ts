import { expect, test } from '@playwright/test';
import { openProofModal, VALID_WALLET } from './helpers';

test.describe('privacy disclosure', () => {
  test('states that private inputs are sent to the proof service', async ({ page }) => {
    const dialog = await openProofModal(page);

    await expect(dialog.getByText(/Private evidence is sent over the network to the ProVeil proof service/i)).toBeVisible();
    await expect(dialog.getByText(/service operator is trusted for confidentiality/i)).toBeVisible();
    await expect(dialog.getByText(/private inputs · sent to proof service/i)).toBeVisible();
  });

  test('does not claim private inputs stay local or never leave the device', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByText(/never leaves the user's machine/i)).toHaveCount(0);
    await expect(page.getByText(/proofs are generated locally/i)).toHaveCount(0);
  });

  test('sends private input only to the API and keeps it out of the success receipt', async ({ page }) => {
    const privateBirthdate = '946684800';

    await page.route('**/api/prove', async route => {
      const request = route.request().postDataJSON();
      expect(request.data).toEqual({ birthdate: privateBirthdate });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          proofType: 'age_over_18',
          walletAddress: VALID_WALLET,
          publicSignals: ['1', '1785677453'],
          txHash: '9178fe05666ccfb34a07ecf47ab8361efe32b642d4c80dfc68e77d712018dc7d',
        }),
      });
    });

    const dialog = await openProofModal(page);
    await dialog.getByLabel('Stellar wallet address').fill(VALID_WALLET);
    await dialog.getByLabel('Date of birth').fill('2000-01-01');
    await dialog.getByRole('button', { name: 'Generate proof' }).click();

    await expect(dialog.getByText('Attestation recorded')).toBeVisible();
    await expect(dialog.getByText(privateBirthdate)).toHaveCount(0);
    await expect(dialog.getByText('946684800')).toHaveCount(0);
  });
});
