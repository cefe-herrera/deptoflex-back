import { checkWebhookUrl, isPrivateAddress } from './webhook-url-guard';

describe('webhook-url-guard', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    'no-es-una-ip',
  ])('%s es privada', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])(
    '%s es pública',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );

  it('rechaza una URL con IP interna sin consultar DNS', async () => {
    await expect(
      checkWebhookUrl('https://169.254.169.254/latest/meta-data'),
    ).resolves.toMatchObject({ ok: false, transient: false });
    await expect(checkWebhookUrl('https://[::1]/hook')).resolves.toMatchObject({
      ok: false,
      transient: false,
    });
  });

  it('acepta una URL con IP pública', async () => {
    await expect(checkWebhookUrl('https://8.8.8.8/hook')).resolves.toEqual({
      ok: true,
    });
  });
});
