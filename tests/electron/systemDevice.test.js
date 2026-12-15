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
