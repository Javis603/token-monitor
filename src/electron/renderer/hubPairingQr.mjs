import qrcode from '../../../node_modules/qrcode-generator/dist/qrcode.mjs';

export function drawHubPairingQr(canvas, payload) {
  const qr = qrcode(0, 'M');
  qr.addData(payload, 'Byte');
  qr.make();

  const modules = qr.getModuleCount();
  const scale = 6;
  const margin = 4;
  canvas.width = canvas.height = (modules + 2 * margin) * scale;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#000';
  for (let row = 0; row < modules; row++) {
    for (let column = 0; column < modules; column++) {
      if (qr.isDark(row, column)) context.fillRect((column + margin) * scale, (row + margin) * scale, scale, scale);
    }
  }
}
