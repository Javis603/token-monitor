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
  const {sensorValues} = require('../../src/electron/systemMonitor/appleSensors.mts');
  const values = sensorValues(new Float64Array([4,6,8,60,NaN,0,1.4]));
  assert.deepEqual(values, {fast:4, efficient:6, gpuCores:8, fastGHz:null, efficientGHz:null, cpuTemp:60,
    gpuTemp:null, cpuPower:null, gpuPower:1.4});
});

test('Windows device details use one asynchronous registry query for the release and full build', async t => {
  const { systemRelease } = require('../../src/electron/systemMonitor/device.mts');
  const host = t.mock.method(require('../../src/shared/osVersion'), 'hostOsInfo', () => ({}));
  const output = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
    '    ProductName    REG_SZ    Windows 10 Pro',
    '    CurrentBuildNumber    REG_SZ    26300',
    '    UBR    REG_DWORD    0x1c76',
    '    DisplayVersion    REG_SZ    26H2'
  ].join('\r\n');
  const run = t.mock.fn(async () => ({stdout: output}));
  assert.deepEqual(await systemRelease('win32', run), {system:'Windows 11 Pro 26H2', build:'26300.7286', retry:false});
  assert.equal(run.mock.callCount(), 1);
  assert.equal(host.mock.callCount(), 0);
});

test('Windows device details keep Server editions and fall back to the OS build on query failure', async t => {
  const { systemRelease } = require('../../src/electron/systemMonitor/device.mts');
  t.mock.method(require('node:os'), 'release', () => '10.0.26100');
  const stdout = [
    '    ProductName    REG_SZ    Windows Server 2022 Datacenter',
    '    DisplayVersion    REG_SZ    21H2',
    '    CurrentBuildNumber    REG_SZ    20348'
  ].join('\r\n');
  assert.deepEqual(await systemRelease('win32', async () => ({stdout})),
    {system:'Windows Server 2022 Datacenter 21H2', build:'20348', retry:false});
  const generic = '    ProductName    REG_SZ    Windows\r\n    DisplayVersion    REG_SZ    24H2';
  assert.equal((await systemRelease('win32', async () => ({stdout: generic}))).system, 'Windows 24H2');
  const unavailable = t.mock.fn(async () => { throw Error('registry unavailable'); });
  assert.deepEqual(await systemRelease('win32', unavailable), {system:'Windows build 26100', build:undefined, retry:true});
  assert.equal(unavailable.mock.callCount(), 1);
});

test('Linux device details read the distribution asynchronously with the vendor fallback', async t => {
  const { systemRelease } = require('../../src/electron/systemMonitor/device.mts');
  const files = t.mock.method(require('node:fs/promises'), 'readFile', async (/** @type {string} */ file) => {
    if (file === '/etc/os-release') throw Error('missing');
    return 'NAME="Test Linux"\nPRETTY_NAME="Test Linux 42"';
  });
  const info = await systemRelease('linux');
  assert.equal(info.system, 'Test Linux 42');
  assert.deepEqual(files.mock.calls.map(call => call.arguments[0]), ['/etc/os-release', '/usr/lib/os-release']);
});

test('a transient release failure retries on demand without rediscovering hardware or waking the GPU', async t => {
  const { deviceReader, systemRelease } = require('../../src/electron/systemMonitor/device.mts');
  const getGPUInfo = t.mock.fn(async () => ({}));
  const hardware = t.mock.fn(async () => ({
    cpu: 'Test', threads: 4, memory: 1024, arch: 'x64', gpus: undefined
  }));
  let unavailable = true;
  const query = t.mock.fn(async () => {
    if (unavailable) throw Error('registry unavailable');
    return {stdout: ' ProductName REG_SZ Windows 11 Pro\n DisplayVersion REG_SZ 24H2'};
  });
  const read = deviceReader({getGPUInfo}, {hardware, release: () => systemRelease('win32', query)});
  const fallback = await read();
  assert.match(fallback.system, /^Windows\b/);
  assert.equal('retry' in fallback, false);
  assert.equal(query.mock.callCount(), 1);
  unavailable = false;
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first.system, 'Windows 11 Pro 24H2');
  assert.equal(second.system, first.system);
  assert.equal((await read()).system, first.system);
  assert.equal(query.mock.callCount(), 2);
  assert.equal(hardware.mock.callCount(), 1);
  assert.equal(getGPUInfo.mock.callCount(), 1);
});

test('Linux retries missing release files but accepts a kernel version on a rolling distro', async t => {
  const { systemRelease } = require('../../src/electron/systemMonitor/device.mts');
  let missing = true;
  t.mock.method(require('node:fs/promises'), 'readFile', async () => {
    if (missing) throw Error('unavailable');
    return 'NAME="Arch Linux"';
  });
  assert.equal((await systemRelease('linux')).retry, true);
  missing = false;
  const info = await systemRelease('linux');
  assert.equal(info.retry, false);
  assert.match(info.system, /^Arch Linux kernel /);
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
  assert.equal(pciName('1af4', '1050', '1af4  Red Hat, Inc.\n# Virtio devices\n\t1050  Virtio 1.0 GPU').name, 'Red Hat Virtio 1.0 GPU');
  assert.deepEqual(pciName('8086', '0001', database), { vendor: undefined });
});

test('Linux sensors read package temperature, clocks and awake GPUs only', (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { linuxSensors } = require('../../src/electron/systemMonitor/hostSensors.mts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sysfs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  /** @param {string} file @param {string} value */
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), value + '\n');
  };
  write('class/hwmon/hwmon0/name', 'coretemp');
  write('class/hwmon/hwmon0/temp1_label', 'Package id 0');
  write('class/hwmon/hwmon0/temp1_input', '61000');
  write('class/hwmon/hwmon0/temp2_label', 'Core 0');
  write('class/hwmon/hwmon0/temp2_input', '90000');
  write('class/hwmon/hwmon1/name', 'nvme');
  write('class/hwmon/hwmon1/temp1_input', '40000');
  write('devices/system/cpu/cpu0/cpufreq/scaling_cur_freq', '2000000');
  write('devices/system/cpu/cpu1/cpufreq/scaling_cur_freq', '3000000');
  write('class/drm/card0/device/power/runtime_status', 'active');
  write('class/drm/card0/device/hwmon/hwmon5/temp1_input', '55000');
  write('class/drm/card0/device/hwmon/hwmon5/power1_average', '23500000');
  write('class/drm/card0/device/hwmon/hwmon5/fan1_input', '0');
  write('class/drm/card1/device/power/runtime_status', 'suspended');
  write('class/drm/card1/device/hwmon/hwmon6/temp1_input', '33000');
  const sensors = linuxSensors(root);
  assert.equal(sensors.cpuTemp, 61);
  assert.equal(sensors.cpuGHz, 2.5);
  assert.equal(sensors.cpuPower, null);
  assert.deepEqual(sensors.gpus, [
    { id: 'device', temp: 55, power: 23.5, fan: undefined, mhz: undefined },
    { id: 'device', asleep: true }
  ]);
  assert.equal(sensors.gpuTemp, 55);
});
