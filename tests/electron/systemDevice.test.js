// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { graphicsDetails } = require('../../src/electron/systemMonitor/device.mts');

test('device summary selects the active GPU without driver or OS details', () => {
  const machine = graphicsDetails({
    machineModelName: 'Mac', machineModelVersion: '17.3',
    gpuDevice: [{ active: false, deviceString: 'Inactive' },
      { active: true, deviceString: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M5, Version 27.2.1 (Build 26B131))' }]
  });
  assert.deepEqual(machine, { model: 'Mac17,3', gpu: 'Apple M5' });
  assert.equal(graphicsDetails({gpuDevice: [{active:true,
    deviceString:'ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 Direct3D11 vs_5_0 ps_5_0, D3D11)'}]}).gpu, 'NVIDIA GeForce RTX 5080');
  assert.equal(graphicsDetails({}).gpu, undefined);
});

test('missing sensor channels and disabled CPU energy do not become zero watts', () => {
  const {sensorValues} = require('../../src/electron/systemMonitor/sensors.mts');
  const values = sensorValues(new Float64Array([4,6,8,60,NaN,0,1.4]));
  assert.deepEqual(values, {fast:4, efficient:6, gpuCores:8, fastGHz:null, efficientGHz:null, cpuTemp:60,
    gpuTemp:null, cpuPower:null, gpuPower:1.4});
});

test('Windows release adds the edition and full build that reg.exe reports', () => {
  const { windowsRelease, windowsBuild } = require('../../src/electron/systemMonitor/device.mts');
  const output = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
    '    ProductName    REG_SZ    Windows 10 Pro',
    '    CurrentBuildNumber    REG_SZ    26300',
    '    UBR    REG_DWORD    0x1c76',
    '    DisplayVersion    REG_SZ    26H2'
  ].join('\r\n');
  assert.deepEqual(windowsRelease(output, 'Windows 11'), ['Pro']);
  assert.equal(windowsBuild(output), '26300.7286');
  assert.deepEqual(windowsRelease('    ProductName    REG_SZ    Windows Server 2022 Datacenter', 'Windows Server 2022'), ['Datacenter']);
  assert.deepEqual(windowsRelease('', 'Windows 11'), []);
  assert.equal(windowsBuild('    CurrentBuildNumber    REG_SZ    22631'), '22631');
});

test('Linux GPUs are named from the PCI ID database', () => {
  const { pciName } = require('../../src/electron/systemMonitor/gpuAdapters.mts');
  const database = [
    '# comment', '1002  Advanced Micro Devices, Inc. [AMD/ATI]', '\t744c  Navi 31 [Radeon RX 7900 XT/7900 XTX]',
    '\t\t1002 0e3b  Subsystem', '10de  NVIDIA Corporation', '\t2882  AD107 [GeForce RTX 4060]'
  ].join('\n');
  assert.equal(pciName('1002', '744c', database).name, 'AMD Radeon RX 7900 XT/7900 XTX');
  assert.equal(pciName('10de', '2882', database).name, 'NVIDIA GeForce RTX 4060');
  assert.deepEqual(pciName('10de', 'ffff', database), { vendor: 'NVIDIA' });
  assert.equal(pciName('1af4', '1050', '1af4  Red Hat, Inc.\n\t1050  Virtio 1.0 GPU').name, 'Red Hat Virtio 1.0 GPU');
  assert.deepEqual(pciName('8086', '0001', database), { vendor: undefined });
});
